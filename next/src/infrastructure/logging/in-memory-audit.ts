import type { AuditEntry, AuditSink } from "../../application/ports/audit.js";

/**
 * 进程内审计环（默认装配用）。
 *
 * 这是**真实实现**而非空实现：它会保存最近 N 条，`snapshot()` 可读，测试可以断言
 * "被拒绝的读取留下了证据"。生产部署应换成写 `audit` 表的实现（下一批），
 * 届时只替换装配，调用方不变。
 *
 * 容量上限是刻意的：审计不能无界增长，也不能因为"满了"就静默丢最新的——
 * 这里保留最新的 N 条，并把丢弃计数写进 `dropped`，让"审计不完整"可见。
 */
export class InMemoryAudit implements AuditSink {
	readonly #capacity: number;
	readonly #entries: AuditEntry[] = [];
	#dropped = 0;

	constructor(capacity = 256) {
		this.#capacity = Math.max(1, Math.trunc(capacity));
	}

	record(entry: AuditEntry): void {
		this.#entries.push(entry);
		while (this.#entries.length > this.#capacity) {
			this.#entries.shift();
			this.#dropped += 1;
		}
	}

	snapshot(): readonly AuditEntry[] {
		return [...this.#entries];
	}

	get dropped(): number {
		return this.#dropped;
	}
}
