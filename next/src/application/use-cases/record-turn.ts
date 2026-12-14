import { assertMayWrite } from "../../domain/access.js";
import { DataCorruption } from "../../domain/errors.js";
import type { RawTurn } from "../../domain/memory.js";
import type { Clock } from "../ports/clock.js";
import type { AuditSink } from "../ports/audit.js";
import type { MemoryRepository } from "../ports/memory-repository.js";
import type { AccessScope } from "../../domain/access.js";

/**
 * 记录一条 L0 原话。
 *
 * 这是本批唯一**完整实现**的用例——它不是占位：校验、授权、审计、写库四步都在，
 * 且可以被独立测试（仓储是注入的）。选它作为第一条打通链路，是因为它把
 * "scope → 授权 → 仓储" 这条主轴走通了，后面所有用例都是它的变体。
 *
 * 刻意不做的事（留给后续批次，代码里不写"看似能做"的分支）：
 *   - 不在这里做 turn 归并（多条 seq 归一个 turn）——那是写入侧策略，属 Application
 *     的另一个用例，需要先定"同一 turn 的身份唯一性"。
 *   - 不做文本归一化/截断——那是 `KeywordIndex` 与 `Archive` 的职责，
 *     放进这里会让"原文"与"索引文本"在同一个函数里混淆。
 */
export interface RecordTurnDeps {
	readonly repository: MemoryRepository;
	readonly audit: AuditSink;
	readonly clock: Clock;
	readonly scope: AccessScope;
}

export interface RecordTurnResult {
	readonly storedAt: number;
}

export async function recordTurn(deps: RecordTurnDeps, turn: RawTurn): Promise<RecordTurnResult> {
	assertMayWrite(deps.scope, turn.identityId);
	if (!Number.isInteger(turn.seq) || turn.seq < 0) {
		throw new DataCorruption("seq 必须是非负整数", { seq: turn.seq, sessionId: turn.sessionId });
	}
	if (!Number.isInteger(turn.turn) || turn.turn < 0) {
		throw new DataCorruption("turn 必须是非负整数", { turn: turn.turn, sessionId: turn.sessionId });
	}

	const result = await deps.repository.appendTurn(turn);
	deps.audit.record({
		at: deps.clock.now(),
		actor: deps.scope.identityId,
		action: "turn.record",
		target: `${turn.sessionId}#${turn.seq}`,
		outcome: "ok",
		detail: { role: turn.role, turn: turn.turn }
	});
	return { storedAt: result.storedAt };
}
