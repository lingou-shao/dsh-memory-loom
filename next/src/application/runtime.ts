import type { LoomServices } from "./services.js";

/**
 * 运行时生命周期。
 *
 * 状态机只有三态，**转移单向**：created → running → stopped。
 *    - `start()` 只启动后台队列（本批没有其它常驻资源）。
 *    - `stop()` 先等队列收尾（可超时），再关闭；**幂等**，重复调用返回同一结果。
 *    - `dispose()` 是 `stop()` 的别名，给宿主 `ctx.effect` 的 disposer 用。
 *
 * 为什么 stop 不抛错：宿主关停时，抛出的错误无处可去，只会掩盖真正的原因。
 * 因此把错误收集进 `StopReport` 由调用方上报，日志里逐条写清楚。这与旧版
 * `runTeardown` 的取舍一致（"最早的那个错误抛出去"），但这里连"抛出去"
 * 的接收者都没有，所以只报告。
 */
export type RuntimeState = "created" | "running" | "stopped";

export interface StopReport {
	/** true = 队列在超时前空转；false = 还有任务被取消。 */
	readonly drained: boolean;
	/** 收尾阶段收集到的错误。为空表示干净关闭。 */
	readonly errors: readonly unknown[];
}

export interface RuntimeOptions {
	/** 关停时等待后台任务的上限。 */
	readonly drainTimeoutMs: number;
}

export class LoomRuntime {
	readonly services: LoomServices;
	readonly #options: RuntimeOptions;
	#state: RuntimeState = "created";
	#stopReport: StopReport | null = null;

	constructor(services: LoomServices, options: RuntimeOptions) {
		this.services = services;
		this.#options = options;
	}

	get state(): RuntimeState {
		return this.#state;
	}

	/** 启动。重复调用无副作用；已停止后再启动抛错（单向状态机）。 */
	start(): void {
		if (this.#state === "running") return;
		if (this.#state === "stopped") {
			throw new Error("运行时已停止，不能重新启动；请新建实例");
		}
		this.services.queue.start();
		this.#state = "running";
		this.services.logger.info("runtime.started", { drainTimeoutMs: this.#options.drainTimeoutMs });
	}

	/** 停止。幂等。 */
	async stop(reason = "explicit"): Promise<StopReport> {
		if (this.#stopReport !== null) return this.#stopReport;
		if (this.#state === "created") {
			this.#state = "stopped";
			this.#stopReport = { drained: true, errors: [] };
			return this.#stopReport;
		}

		const errors: unknown[] = [];
		let drained = false;
		try {
			drained = await this.services.queue.drain(this.#options.drainTimeoutMs);
		} catch (error) {
			errors.push(error);
		}
		try {
			await this.services.queue.close();
		} catch (error) {
			errors.push(error);
		}

		this.#state = "stopped";
		this.#stopReport = { drained, errors };
		if (errors.length > 0) {
			this.services.logger.error("runtime.stop.failed", { reason, errorCount: errors.length });
		} else {
			this.services.logger.info("runtime.stopped", { reason, drained });
		}
		return this.#stopReport;
	}

	/** 宿主 disposer 用。永不抛错。 */
	async dispose(): Promise<void> {
		await this.stop("dispose");
	}
}
