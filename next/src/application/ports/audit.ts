import type { IdentityId } from "../../domain/ids.js";

/**
 * 审计出口。
 *
 * 为什么是 port 而不是直接写表：旧版把 `store.audit(...)` 写在业务函数里
 * （`roles.ts` 的合并、导出），审计写失败会和业务失败混在一起，无法区分
 * "合并失败" 与 "合并成功但没留下证据"。这里把审计作为显式依赖注入，
 * 调用方必须决定"审计失败是否让业务失败"。
 *
 * 本骨架的策略：**授权类与导出类操作，审计失败即业务失败**（fail closed）；
 * 读操作允许写不进去但必须 warn。这两档在 use case 里显式写出来。
 */
export type AuditAction =
	| "turn.record"
	| "memory.read"
	| "memory.erase"
	| "identity.merge"
	| "session.export"
	| "trace.recall";

export type AuditOutcome = "ok" | "denied" | "failed";

export interface AuditEntry {
	readonly at: number;
	/** 真实主体（不是请求里声称的主体）。 */
	readonly actor: IdentityId;
	readonly action: AuditAction;
	/** 被操作的对象标识（身份、会话、引用）。 */
	readonly target: string;
	readonly outcome: AuditOutcome;
	readonly detail?: Readonly<Record<string, unknown>>;
}

export interface AuditSink {
	/** 同步写入。抛错即视为"没留下证据"，由调用方决定后果。 */
	record(entry: AuditEntry): void;
}
