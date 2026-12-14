import type { Logger, LogFields } from "../../application/ports/logger.js";

/**
 * 控制台 logger：一行一个 JSON 对象，写 stderr。
 *
 * 为什么不用 `console.log` 拼字符串：诊断字段（通道数、耗时、错误码）必须能被
 * 机器读。旧版 `memory_doctor` 的输出是人读的文本，出问题时只能靠 grep。
 *
 * 脱敏：`fields` 由调用方给，但这里再挡一层——键名命中 `text` / `body` / `query`
 * 的值一律替换成 `[redacted:length]`。这一层不是万能的（嵌套对象里的同名键挡不住），
 * 所以真正的规则是"调用方不要传原文"，这里只是最后一道便宜的保险。
 */
const SENSITIVE_KEYS = new Set(["text", "body", "query", "prompt", "content", "secret", "token", "key"]);

function scrub(fields: LogFields | undefined): LogFields | undefined {
	if (fields === undefined) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(fields)) {
		out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) && typeof value === "string" ? `[redacted:${value.length}]` : value;
	}
	return out;
}

export class ConsoleLogger implements Logger {
	readonly #level: number;
	readonly #name: string;

	constructor(name: string, level: "debug" | "info" | "warn" | "error" = "info") {
		this.#name = name;
		this.#level = { debug: 10, info: 20, warn: 30, error: 40 }[level];
	}

	debug(event: string, fields?: LogFields): void {
		this.#write("debug", event, fields);
	}
	info(event: string, fields?: LogFields): void {
		this.#write("info", event, fields);
	}
	warn(event: string, fields?: LogFields): void {
		this.#write("warn", event, fields);
	}
	error(event: string, fields?: LogFields): void {
		this.#write("error", event, fields);
	}

	#write(level: "debug" | "info" | "warn" | "error", event: string, fields?: LogFields): void {
		if ({ debug: 10, info: 20, warn: 30, error: 40 }[level] < this.#level) return;
		const line = JSON.stringify({ at: new Date().toISOString(), level, name: this.#name, event, fields: scrub(fields) });
		process.stderr.write(`${line}\n`);
	}
}
