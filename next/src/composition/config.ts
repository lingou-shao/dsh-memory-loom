import z from "@deepseek-ai/schemastery";

/**
 * 新版最小配置。
 *
 * 与旧版 `Config` 的关系：**两个独立 schema，互不影响**。旧版有 100+ 个键
 * （其中 `retrieval` 独占 42 个），本批不复制它们——复制就意味着在骨架里
 * 提前锁定尚未决定的产品取舍。等对应能力落地时再逐组迁入，并保留键名语义。
 *
 * 键的取舍原则：只放"装配"需要的（路径、并发、开关），不放"策略"（权重、阈值）。
 * 策略键在没有实现之前加进来，只会变成没人知道该填什么的旋钮。
 */
export const LoomConfig = z.object({
	storage: z.object({
		/** `none` = 不碰数据库（默认）；`sqlite-readonly` = 打开旧库做只读诊断。 */
		mode: z.union(["none", "sqlite-readonly"]).default("none"),
		/** 旧库路径。`mode` 非 none 时必填。 */
		path: z.string().default("")
	}),
	queue: z.object({
		/** 后台任务并发。默认 1（维护任务之间有写冲突，串行是安全默认）。 */
		concurrency: z.natural().default(1),
		/** 关停时等待后台任务的上限（毫秒）。 */
		drainTimeoutMs: z.natural().default(5000)
	}),
	embedding: z.object({
		/** 本批只有 `off`。加 `local` / `remote` 属于能力落地，不是配置先行。 */
		mode: z.union(["off"]).default("off")
	}),
	logLevel: z.union(["debug", "info", "warn", "error"]).default("info"),
	locale: z.union(["zh", "en"]).default("zh")
});

export type LoomConfigType = Schemastery.TypeT<typeof LoomConfig>;

/** schema 的默认值实例。测试用它断言"默认配置是安全的"。 */
export function defaultLoomConfig(): LoomConfigType {
	return LoomConfig({});
}
