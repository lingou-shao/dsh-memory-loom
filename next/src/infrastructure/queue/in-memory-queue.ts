import { Aborted } from "../../domain/errors.js";
import type { BackgroundTask, QueueStats, TaskQueue } from "../../application/ports/task-queue.js";

interface Waiting {
	readonly task: BackgroundTask;
	readonly resolve: () => void;
	readonly reject: (error: unknown) => void;
}

export interface InMemoryQueueOptions {
	/** 并发上限。默认 1：后台维护任务之间通常有写冲突，串行是安全默认。 */
	readonly concurrency?: number;
	/** 任务失败时的回调。没有它，失败只体现在 `stats().failed` 上——那太安静了。 */
	readonly onError?: (task: BackgroundTask, error: unknown) => void;
}

/** 关闭时等待在跑任务的上限。超过即视为"任务不响应取消"，强行走完关闭流程。 */
const CLOSE_DRAIN_TIMEOUT_MS = 5000;

/**
 * 进程内任务队列。
 *
 * 这是**真实实现**，不是占位：并发上限、FIFO、取消、空转等待、幂等关闭都在。
 * 它是"任务队列可替换"这条验收标准的默认一侧——另一侧（持久化队列）留给后续批次，
 * 那时只换掉这个类，`Runtime` 与用例都不用动。
 *
 * 几个容易写错的点，这里固定下来：
 *   - `submit()` 在关闭后必须 **reject**，不能静默丢弃（丢弃会让调用方以为排上了）。
 *   - `drain()` 在已空转时立即返回 true，不设定时器（那会引入一次多余的定时器等待）。
 *   - `drain(Infinity)` 是合法入参，此时**不设定时器**——`setTimeout(Infinity)`
 *     会在 Node 里溢出成 1ms 并打印警告，把"无限等"变成"立刻超时"。
 *   - `close()` 先 abort 正在跑的，再 reject 排队的；两者都带 `Aborted`，避免
 *     上层把"关停"误判成"任务本身失败"。
 *   - 关闭后仍在跑的任务结束时，必须**照样通知空转等待者**，否则 `close()` 会挂住。
 */
export class InMemoryTaskQueue implements TaskQueue {
	readonly #concurrency: number;
	readonly #onError: ((task: BackgroundTask, error: unknown) => void) | undefined;
	readonly #waiting: Waiting[] = [];
	readonly #abort = new AbortController();
	readonly #idleWaiters: (() => void)[] = [];
	#running = 0;
	#completed = 0;
	#failed = 0;
	#started = false;
	#closed = false;

	constructor(options: InMemoryQueueOptions = {}) {
		this.#concurrency = Math.max(1, Math.trunc(options.concurrency ?? 1));
		this.#onError = options.onError;
	}

	start(): void {
		if (this.#started || this.#closed) return;
		this.#started = true;
		this.#pump();
	}

	submit(task: BackgroundTask): Promise<void> {
		if (this.#closed) {
			return Promise.reject(new Aborted("队列已关闭，任务未入队", { task: task.name }));
		}
		return new Promise<void>((resolve, reject) => {
			this.#waiting.push({ task, resolve, reject });
			this.#pump();
		});
	}

	stats(): QueueStats {
		return {
			queued: this.#waiting.length,
			running: this.#running,
			completed: this.#completed,
			failed: this.#failed
		};
	}

	async drain(timeoutMs: number): Promise<boolean> {
		if (this.#idle()) return true;
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (value: boolean): void => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				const index = this.#idleWaiters.indexOf(waiter);
				if (index >= 0) this.#idleWaiters.splice(index, 1);
				resolve(value);
			};
			const waiter = (): void => finish(true);
			if (Number.isFinite(timeoutMs)) {
				timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
			}
			this.#idleWaiters.push(waiter);
			if (this.#idle()) finish(true);
		});
	}

	async close(): Promise<void> {
		if (this.#closed) {
			await this.drain(0);
			return;
		}
		this.#closed = true;
		this.#abort.abort(new Aborted("队列正在关闭", {}));
		for (const entry of this.#waiting.splice(0)) {
			entry.reject(new Aborted("队列已关闭，任务被取消", { task: entry.task.name }));
		}
		/* 在跑的任务收到 abort 后应当尽快返回；不响应的任务不能拖住关停。 */
		await this.drain(CLOSE_DRAIN_TIMEOUT_MS);
	}

	#idle(): boolean {
		return this.#waiting.length === 0 && this.#running === 0;
	}

	#notifyIdle(): void {
		for (const waiter of [...this.#idleWaiters]) waiter();
	}

	#pump(): void {
		if (!this.#started || this.#closed) return;
		while (this.#running < this.#concurrency && this.#waiting.length > 0) {
			const next = this.#waiting.shift();
			if (next === undefined) break;
			this.#running += 1;
			void this.#run(next);
		}
		if (this.#idle()) this.#notifyIdle();
	}

	async #run(entry: Waiting): Promise<void> {
		try {
			await entry.task.run(this.#abort.signal);
			this.#completed += 1;
			entry.resolve();
		} catch (error) {
			this.#failed += 1;
			this.#onError?.(entry.task, error);
			entry.reject(error);
		} finally {
			this.#running -= 1;
			/* 关闭后 `#pump()` 会直接返回，所以这里的空转通知必须独立于 pump。 */
			if (this.#idle()) this.#notifyIdle();
			else this.#pump();
		}
	}
}
