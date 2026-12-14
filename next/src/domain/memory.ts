import type { IdentityId, SessionId } from "./ids.js";

/**
 * 记忆的领域形状。
 *
 * 这一层只放"业务上是什么"，不放"数据库里长什么样"：
 *   - `RawTurn` 是 L0 原话（逐字，用户/助手/工具）。
 *   - `MemoryLayer` 区分权威层与派生层。**派生层可以整层删掉重建**，
 *     这是向量索引与 Embedding 的定位（任务书："可删除、可重建的派生数据"）。
 *   - 数据库行形状（`Row`）不在这里，在 Infrastructure 的 hydrate 层，
 *     校验通过后才变成这里的类型（§11.4 的双型制）。
 */

export type TurnRole = "user" | "assistant" | "tool";

/** 一条 L0 原话。`seq` 是会话内的单调序号，不是全局行号。 */
export interface RawTurn {
	readonly identityId: IdentityId;
	readonly sessionId: SessionId;
	/** 会话内单调递增的序号。同一 turn 可能有多条（用户/助手/工具）。 */
	readonly seq: number;
	/** 逻辑轮次。多条 seq 可以属于同一 turn。 */
	readonly turn: number;
	readonly role: TurnRole;
	/** 原话。**逐字**，不许在这个字段上做摘要。 */
	readonly text: string;
	readonly at: number;
	/** 写入时已知的时区；未知为 null，读取方不得假设。 */
	readonly timeZone: string | null;
}

/**
 * 记忆层。`archive` 是 ARC 压缩层的逻辑名，不是另一张表。
 *
 * 权威层：`l0` / `fact` / `event`（不可由其它层重算）。
 * 派生层：`vector` / `keyword`（索引），整层可 drop 后重建。
 */
export type MemoryLayer = "l0" | "fact" | "event" | "archive" | "doc" | "vector" | "keyword";

/** 跨层的引用。`id` 是各层自己的主键字符串化，不做跨层语义。 */
export interface LayerRef {
	readonly layer: MemoryLayer;
	readonly id: string;
}

/** 一个检索候选：来自某个通道、带该通道自己的分。分数**跨通道不可比**。 */
export interface Candidate {
	readonly ref: LayerRef;
	readonly channel: string;
	readonly score: number;
}

/** 渲染预算。单位是 token 估算值，不是字符。 */
export interface Budget {
	readonly tokens: number;
	readonly chars: number;
}
