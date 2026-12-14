import type { MemoryLayer, RawTurn } from "../../domain/memory.js";
import type { AccessScope } from "../../domain/access.js";
import type { IdentityId, SessionId } from "../../domain/ids.js";

/**
 * 权威记忆仓储。**这是唯一的 SQL 出口的抽象**（实现层才可以碰 `node:sqlite`）。
 *
 * 读方法的第一个参数一律是 `AccessScope`，不是 `identityId`：仓储负责把
 * scope 翻成 `WHERE identity_id = ?`，并且在 scope 与目标不符时**抛错**而不是
 * 返回空。旧版的 `l0TextRange` 完全没有身份过滤，`l0ByIds` 也没有——那类函数
 * 一旦被新代码复用，越权就是默认行为。
 *
 * 本批只定义契约，不实现（SQLite 实现在下一批）。未实现的方法由
 * `UnimplementedMemoryRepository` 统一抛 `NotImplementedYet`。
 */
export interface AppendResult {
	readonly storedAt: number;
}

export interface RepositoryHealth {
	readonly ok: boolean;
	readonly detail: string;
}

export interface MemoryRepository {
	/** 追加一条 L0 原话。写权限在调用方已校验，仓储只做形状与主键检查。 */
	appendTurn(turn: RawTurn): Promise<AppendResult>;

	/** 取某会话最近的原话（按 seq 倒序取 limit 条后正序返回）。 */
	recentTurns(scope: AccessScope, sessionId: SessionId, limit: number): Promise<readonly RawTurn[]>;

	/** 按区间取原话。**区间完整性由实现保证**：缺行/端点缺失必须抛错，不得返回短数组。 */
	turnsBetween(scope: AccessScope, sessionId: SessionId, fromSeq: number, toSeq: number): Promise<readonly RawTurn[]>;

	/** 计数（诊断与预算用）。 */
	countTurns(scope: AccessScope, sessionId: SessionId): Promise<number>;

	/** 某身份下某层的行数。派生层用这个判断"索引是否落后"。 */
	countLayer(scope: AccessScope, layer: MemoryLayer): Promise<number>;

	health(): Promise<RepositoryHealth>;
}

/** 会话归属查询：从会话反查身份，是 Host Adapter 校对 scope 的唯一依据。 */
export interface SessionOwnership {
	ownerOf(sessionId: SessionId): Promise<IdentityId | null>;
}
