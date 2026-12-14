import type { AccessScope } from "../../domain/access.js";
import type { IdentityId } from "../../domain/ids.js";
import type { LayerRef } from "../../domain/memory.js";

/**
 * 关键词索引（二元词 / FTS5）。
 *
 * 一个必须继承的**格式约束**（来自旧版 v7/v10 迁移的教训）：索引里存的不是原文，
 * 而是 `indexText()` 的输出。**分词函数一改，旧行的 token 与新查询的 token 就不在
 * 同一个域里**——不报错、不丢数据、只是搜不到。所以：
 *
 *   - `KeywordIndex` 必须暴露 `tokenizerVersion`，入库时随行记下；
 *   - 版本不一致时只能重建，不能混查；
 *   - 重建是整层 drop + reindex，不依赖 Embedding。
 */
export interface KeywordHit {
	readonly ref: LayerRef;
	/** 该通道自己的分。**跨通道不可比**（融合由 Ranker 负责）。 */
	readonly score: number;
}

export interface KeywordIndex {
	/** 分词器版本。入库行与查询都必须带同一个版本。 */
	readonly tokenizerVersion: number;

	/** 索引一条原话。幂等：同 (sessionId, seq) 重复写入覆盖。 */
	indexTurn(turn: { readonly identityId: IdentityId; readonly sessionId: string; readonly seq: number; readonly text: string }): Promise<void>;

	/** 检索。身份过滤由 scope 决定，**不由调用方传 identityId**。 */
	search(scope: AccessScope, query: string, limit: number): Promise<readonly KeywordHit[]>;

	/** 删掉某身份的全部索引行（派生数据，可重建）。 */
	drop(identityId: IdentityId): Promise<void>;
}
