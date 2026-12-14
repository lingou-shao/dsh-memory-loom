/**
 * 新骨架的错误分类（§11.4 的类型契约要求"错误类型明确，避免静默吞错"）。
 *
 * 旧版全仓只有 1 个自定义错误类、32 处空 `catch {}`，调用方无法区分
 * "没有数据" 与 "数据库坏了"。这一层把错误分成有限几族，让上层能按族决策：
 * 拒绝 / 降级 / 重试 / 上报。
 *
 * 约定：**任何"本批尚未实现"的路径一律抛 `NotImplementedYet`，不返回空值。**
 * 空数组会被上层当成"查过了，确实没有"，这是最危险的一种伪装。
 */

export type LoomErrorCode =
	| "invalid-identity"
	| "unauthorized"
	| "not-found"
	| "data-corruption"
	| "unavailable"
	| "conflict"
	| "aborted"
	| "not-implemented";

export class LoomError extends Error {
	readonly code: LoomErrorCode;
	readonly details: Readonly<Record<string, unknown>>;

	constructor(code: LoomErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
		super(message);
		this.name = "LoomError";
		this.code = code;
		this.details = details;
	}
}

/** 身份标识为空或形状非法。空字符串必须在拼 SQL 之前就被拒绝。 */
export class InvalidIdentityId extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("invalid-identity", message, details);
		this.name = "InvalidIdentityId";
	}
}

/** 越权读写。属于安全事件，调用方必须记审计，不得静默返回空。 */
export class Unauthorized extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("unauthorized", message, details);
		this.name = "Unauthorized";
	}
}

/** 目标不存在（会话、引用、身份）。与 `Unauthorized` 分开：前者不该泄露存在性。 */
export class NotFound extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("not-found", message, details);
		this.name = "NotFound";
	}
}

/** 库里的数据不满足契约（缺列、版本不符、行形状错误）。 */
export class DataCorruption extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("data-corruption", message, details);
		this.name = "DataCorruption";
	}
}

/** 外部能力不可用（模型、向量服务、扩展未加载）。**必须 fail closed，不得降级为"空结果"。** */
export class Unavailable extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("unavailable", message, details);
		this.name = "Unavailable";
	}
}

/** 唯一键冲突或并发写冲突。 */
export class Conflict extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("conflict", message, details);
		this.name = "Conflict";
	}
}

/** 被取消（关停、超时、显式 abort）。 */
export class Aborted extends LoomError {
	constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
		super("aborted", message, details);
		this.name = "Aborted";
	}
}

/**
 * 尚未实现。`todo` 是该能力落地前必须补齐的步骤清单，随错误一起抛出，
 * 让 `memory_doctor` 或日志能说出"缺什么"，而不是一句 "not implemented"。
 */
export class NotImplementedYet extends LoomError {
	readonly feature: string;
	readonly todo: readonly string[];

	constructor(feature: string, todo: readonly string[]) {
		super("not-implemented", `${feature} 尚未实现（本批只交付骨架）`, { feature, todo });
		this.name = "NotImplementedYet";
		this.feature = feature;
		this.todo = todo;
	}
}
