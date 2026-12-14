import { NotImplementedYet } from "../../domain/errors.js";
import type { AccessScope } from "../../domain/access.js";
import type { Candidate, LayerRef } from "../../domain/memory.js";
import type { SessionId } from "../../domain/ids.js";

/**
 * 检索用例 —— **本批只定义契约与流水线顺序，不实现任何一步**。
 *
 * 任务书明确："不实现完整检索、Embedding、抽取、整合算法"，"不预先固定 RRF
 * 或其他算法"。所以这里没有 `recall()` 的骨架代码，只有一个显式的
 * `NotImplementedYet`，把"还缺什么"随错误抛出去。
 *
 * 下面 `RECALL_PIPELINE_TODO` 的顺序本身就是设计：**每加一个通道，都必须先
 * 过身份过滤再进融合**，而身份过滤由每个通道自己拿 `AccessScope` 完成——
 * 这正是"通道不得自行决定访问权限"的反面（通道只执行，不做策略）。
 */
export const RECALL_PIPELINE_TODO = [
	"通道 1：关键词（KeywordIndex，BM25/二元词）。查询串编译与分词版本由索引侧决定。",
	"通道 2：向量（EmbeddingProvider + VectorIndex）。两者都是派生数据；任一不可用则整通道跳过并记 degraded。",
	"通道 3：结构化层（fact/event/plan/due）。这些不是相似度召回，是谓词召回（到期、钉住、待确认）。",
	"融合：交给 Ranker port。本批不选算法（加权和与 RRF 共用同一契约）。",
	"预算装配：按 token 预算切段，段序与截断策略单独定，不与融合混在一处。",
	"诊断：每个通道的候选数、耗时、错误码写进 RecallTrace；不得写原文。",
	"来源验证：任何按区间取原文的动作都必须先验证区间完整性与身份，失败即拒绝（不得返回短数组）。"
] as const;

export interface RecallRequest {
	readonly scope: AccessScope;
	readonly sessionId: SessionId;
	readonly query: string;
	readonly limit: number;
	/** 预算（token）。0 表示只召回、不装配。 */
	readonly budgetTokens: number;
}

export interface ChannelReport {
	readonly channel: string;
	readonly candidates: number;
	readonly ms: number;
	/** 该通道本次是否被跳过（例如 Embedding 不可用）。 */
	readonly skipped: boolean;
	readonly error?: string;
}

export interface RecallResult {
	readonly candidates: readonly Candidate[];
	readonly channels: readonly ChannelReport[];
	/** 非致命的降级原因。空数组表示全通道正常。 */
	readonly degraded: readonly string[];
}

export interface RecallService {
	recall(request: RecallRequest): Promise<RecallResult>;
}

/** 占位实现：任何调用都抛 `NotImplementedYet`，并带上完整 TODO 清单。 */
export function createRecallService(): RecallService {
	return {
		recall: async (_request: RecallRequest): Promise<RecallResult> => {
			throw new NotImplementedYet("recall", RECALL_PIPELINE_TODO);
		}
	};
}

/** 供上层在"要不要暴露 memory_search 工具"时判断：本批没有可用的检索实现。 */
export function recallAvailable(): false {
	return false;
}

export type { Candidate, LayerRef };
