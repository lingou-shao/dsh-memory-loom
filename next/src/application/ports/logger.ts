/**
 * 结构化日志。
 *
 * 约束（§11.7）：诊断信息不得泄露原文、他人身份标识或密钥。
 * 因此方法的第一个参数是**事件名**（`"queue.task.failed"`），第二参数是可枚举
 * 的字段对象；两者都不接受自由文本拼接。
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
	debug(event: string, fields?: LogFields): void;
	info(event: string, fields?: LogFields): void;
	warn(event: string, fields?: LogFields): void;
	error(event: string, fields?: LogFields): void;
}

/** 静默 logger：仅用于测试与"明确选择不要日志"的装配。 */
export const silentLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
};
