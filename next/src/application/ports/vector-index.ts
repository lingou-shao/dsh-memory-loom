import type { IdentityId } from "../../domain/ids.js";
import type { LayerRef } from "../../domain/memory.js";

/**
 * 向量索引端口 —— **派生数据**，整层可删除、可重建。
 *
 * 三条不变量（写进契约，不只是注释）：
 *   1. 向量行不携带原文。原文永远只有一个权威来源（`MemoryRepository`）。
 *   2. 每行带 `modelId` 与 `dim`。查询向量的模型/维度与行不一致时，
 *      `search` 必须**跳过**该行（不是报错——索引可能正在重建中）。
 *   3. 身份是索引的一部分，不是查询时补的过滤条件。`search` 的第一个参数是
 *      `IdentityId` 而不是 scope：**向量通道只能查一个身份**，跨身份检索在本层
 *      不可能表达（这正是"通道不得自行决定访问权限"的结构性保证）。
 */
export interface VectorRow {
	readonly ref: LayerRef;
	readonly vector: Float32Array;
	readonly modelId: string;
	readonly dim: number;
}

export interface VectorHit {
	readonly ref: LayerRef;
	/** 余弦相似度（-1..1），只在本索引内可比。 */
	readonly score: number;
}

export interface VectorIndexStats {
	/** 当前身份下的向量行数。 */
	readonly rows: number;
	/** 与权威数据不一致、等待重建的行数（诊断"索引是否落后"）。 */
	readonly stale: number;
}

export interface VectorIndex {
	upsert(identityId: IdentityId, rows: readonly VectorRow[]): Promise<void>;
	search(identityId: IdentityId, vector: Float32Array, modelId: string, limit: number): Promise<readonly VectorHit[]>;
	drop(identityId: IdentityId): Promise<void>;
	stats(identityId: IdentityId): Promise<VectorIndexStats>;
}
