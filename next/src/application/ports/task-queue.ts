/**
 * 后台任务队列端口。
 *
 * 任务书要求："后台任务必须具备独立生命周期和可控关闭机制"。因此契约里
 * 显式区分三件事：`start()`（开始消费）、`drain(timeout)`（等当前工作收尾）、
 * `close()`（拒绝新任务、取消在跑的、释放资源）。旧版没有这层：维护任务
 * 挂在宿主 turn 钩子上，宿主一关，任务就凭空消失，没人知道它做到一半。
 *
 * 所有任务都必须接受 `AbortSignal`：关停时不能"等它自己结束"。
 */
export interface BackgroundTask {
	/** 稳定名字，进日志与统计。 */
	readonly name: string;
	run(signal: AbortSignal): Promise<void>;
}

export interface QueueStats {
	readonly queued: number;
	readonly running: number;
	readonly completed: number;
	readonly failed: number;
}

export interface TaskQueue {
	/** 开始消费。幂等。 */
	start(): void;
	/** 入队。返回的 promise 在任务成功时 resolve，失败时 reject（与任务本身的错误同因）。 */
	submit(task: BackgroundTask): Promise<void>;
	/** 等到空转或超时。返回 true 表示已空转。 */
	drain(timeoutMs: number): Promise<boolean>;
	/** 关闭：拒绝新任务、取消在跑的、等待收尾。幂等。 */
	close(): Promise<void>;
	stats(): QueueStats;
}
