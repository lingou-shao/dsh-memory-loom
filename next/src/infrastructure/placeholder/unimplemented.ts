import { NotImplementedYet } from "../../domain/errors.js";
import type { AccessScope } from "../../domain/access.js";
import type { IdentityId, SessionId } from "../../domain/ids.js";
import type { LayerRef, MemoryLayer, RawTurn } from "../../domain/memory.js";
import type { AppendResult, MemoryRepository, RepositoryHealth } from "../../application/ports/memory-repository.js";
import type { KeywordHit, KeywordIndex } from "../../application/ports/keyword-index.js";
import type { VectorHit, VectorIndex, VectorIndexStats, VectorRow } from "../../application/ports/vector-index.js";
import type { FusedItem, RankedList, Ranker } from "../../application/ports/ranker.js";

/**
 * 明确未实现的适配器集合。
 *
 * 任务书验收："所有未实现的业务功能明确标记为 TODO，**不得用空实现伪装成已经完成**"。
 * 因此这里的每个方法都抛 `NotImplementedYet`，并带一份"落地前要做什么"的清单。
 *
 * 为什么不用 `async () => []`：空数组会被上层读成"查过了，没有"。这类静默的错误
 * 正是旧版最难查的 bug 形态（`catch {}` 之后返回默认值）。
 */

const REPO_TODO = [
	"把 AccessScope 翻成 WHERE：读取必须带 identity_id 与 session_id 双约束",
	"区间读取要做完整性校验：返回行数 !== to-from+1 即抛错（不得返回短数组）",
	"appendTurn 要在一个事务里更新 sessions 的 seq/ turn 计数",
	"派生层计数用于判断索引落后，读的是 l0/fts 行数而不是应用缓存"
] as const;

export class UnimplementedMemoryRepository implements MemoryRepository {
	async appendTurn(_turn: RawTurn): Promise<AppendResult> {
		throw new NotImplementedYet("MemoryRepository.appendTurn", REPO_TODO);
	}
	async recentTurns(_scope: AccessScope, _sessionId: SessionId, _limit: number): Promise<readonly RawTurn[]> {
		throw new NotImplementedYet("MemoryRepository.recentTurns", REPO_TODO);
	}
	async turnsBetween(_scope: AccessScope, _sessionId: SessionId, _fromSeq: number, _toSeq: number): Promise<readonly RawTurn[]> {
		throw new NotImplementedYet("MemoryRepository.turnsBetween", REPO_TODO);
	}
	async countTurns(_scope: AccessScope, _sessionId: SessionId): Promise<number> {
		throw new NotImplementedYet("MemoryRepository.countTurns", REPO_TODO);
	}
	async countLayer(_scope: AccessScope, _layer: MemoryLayer): Promise<number> {
		throw new NotImplementedYet("MemoryRepository.countLayer", REPO_TODO);
	}
	async health(): Promise<RepositoryHealth> {
		return { ok: false, detail: "尚未实现（SQLite 仓储在下一批）" };
	}
}

const KEYWORD_TODO = [
	"分词器与旧版 indexText 的对齐：token 列是数据格式，改函数等于改格式",
	"入库行记 tokenizerVersion，查询走同一版本；不一致只能重建",
	"FTS5 表达式编译与旧版 compileMatch/compileLooseMatch 的严格/宽松两档对齐"
] as const;

export class UnimplementedKeywordIndex implements KeywordIndex {
	readonly tokenizerVersion = 0;
	async indexTurn(_turn: { readonly identityId: IdentityId; readonly sessionId: string; readonly seq: number; readonly text: string }): Promise<void> {
		throw new NotImplementedYet("KeywordIndex.indexTurn", KEYWORD_TODO);
	}
	async search(_scope: AccessScope, _query: string, _limit: number): Promise<readonly KeywordHit[]> {
		throw new NotImplementedYet("KeywordIndex.search", KEYWORD_TODO);
	}
	async drop(_identityId: IdentityId): Promise<void> {
		throw new NotImplementedYet("KeywordIndex.drop", KEYWORD_TODO);
	}
}

const VECTOR_TODO = [
	"向量存储选型：纯 JS 余弦（零原生）优先，sqlite-vec 作为第二实现",
	"每行带 modelId 与 dim，查询时跳过不匹配行（索引可能正在重建）",
	"整层可 drop 后重建；重建任务必须可取消、可断点续"
] as const;

export class UnimplementedVectorIndex implements VectorIndex {
	async upsert(_identityId: IdentityId, _rows: readonly VectorRow[]): Promise<void> {
		throw new NotImplementedYet("VectorIndex.upsert", VECTOR_TODO);
	}
	async search(_identityId: IdentityId, _vector: Float32Array, _modelId: string, _limit: number): Promise<readonly VectorHit[]> {
		throw new NotImplementedYet("VectorIndex.search", VECTOR_TODO);
	}
	async drop(_identityId: IdentityId): Promise<void> {
		throw new NotImplementedYet("VectorIndex.drop", VECTOR_TODO);
	}
	async stats(_identityId: IdentityId): Promise<VectorIndexStats> {
		throw new NotImplementedYet("VectorIndex.stats", VECTOR_TODO);
	}
}

const RANKER_TODO = [
	"先实现加权求和（保底），RRF 作为第二个实现",
	"权重按通道名查；通道名是稳定契约",
	"融合只处理已过滤的候选，不得触碰 scope 或数据库",
	"用固定语料做排序回归：同输入必须同输出（融合算法最容易无声漂移）"
] as const;

export class UnimplementedRanker implements Ranker {
	fuse(_lists: readonly RankedList[], _weights: Readonly<Record<string, number>>): readonly FusedItem[] {
		throw new NotImplementedYet("Ranker.fuse", RANKER_TODO);
	}
}

/** 便于诊断：把"哪些能力还没实现"集中成一份清单。 */
export const PENDING_CAPABILITIES = {
	repository: REPO_TODO,
	keyword: KEYWORD_TODO,
	vector: VECTOR_TODO,
	ranker: RANKER_TODO
} as const;

export type { LayerRef };
