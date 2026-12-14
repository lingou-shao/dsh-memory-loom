import type { LayerRef } from "../../domain/memory.js";

/**
 * 融合端口 —— **本批只定义形状，不固定算法**（任务书明确要求）。
 *
 * 为什么入参是"排名列表"而不是"带原始分数的候选"：加权求和需要对各通道的分数
 * 做归一化，而归一化依赖分布（旧版 `normalize(raw, top)` 用除数法，向量通道一旦
 * 接入，分布完全不同，同一套归一化会失真）。RRF 只需要**名次**，天然免疫这个问题。
 * 所以这个 port 的契约按"名次"设计，让两种算法都能实现：
 *
 *   - 加权求和实现：用 `items` 的顺序 + 自己的归一化；
 *   - RRF 实现：`Σ w_channel / (k + rank)`；
 *   - 学习型重排：把 `lists` 摊平成特征。
 *
 * `Ranker` 不许读数据库、不许调模型、不许看 `AccessScope`——它只处理已经
 * 召回并已按身份过滤过的候选。这样"换融合策略"永远不会引入越权面。
 */
export interface RankedList {
	/** 通道名。权重按通道名查，因此通道名是稳定契约的一部分。 */
	readonly channel: string;
	/** 已按该通道自己的分数降序排好的候选。 */
	readonly items: readonly { readonly ref: LayerRef; readonly score: number }[];
}

export interface FusedItem {
	readonly ref: LayerRef;
	/** 融合后的分。**只在同一次融合内可比**。 */
	readonly score: number;
	/** 每个通道对它的贡献（诊断用：一条记忆为什么被排除）。 */
	readonly contributions: Readonly<Record<string, number>>;
}

export interface Ranker {
	fuse(lists: readonly RankedList[], weights: Readonly<Record<string, number>>): readonly FusedItem[];
}
