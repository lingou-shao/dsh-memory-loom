import type { Context } from "@deepseek-ai/cordis";
import type { Logger, LogFields } from "../../application/ports/logger.js";

/**
 * 宿主 logger → 应用 logger 的适配。
 *
 * 这是 Host Adapter 存在的理由之一：cordis 的 `LoggerMethod` 是
 * `(format: any, ...param: any[]) => void`（printf 风格），应用层要的是
 * `(event, fields)`。适配放在这里，业务代码就永远不需要知道 printf 占位符。
 */
export function hostLogger(ctx: Context, name: string): Logger {
	const base = ctx.logger(name);
	const emit = (level: "debug" | "info" | "warn" | "error", event: string, fields?: LogFields): void => {
		try {
			if (fields === undefined) base[level](event);
			else base[level](`${event} %o`, fields);
		} catch {
			/* 日志自身失败不得影响业务；宿主 logger 在关停阶段可能已经失效。 */
		}
	};
	return {
		debug: (event, fields) => emit("debug", event, fields),
		info: (event, fields) => emit("info", event, fields),
		warn: (event, fields) => emit("warn", event, fields),
		error: (event, fields) => emit("error", event, fields)
	};
}
