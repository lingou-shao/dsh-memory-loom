/**
 * 新骨架的公开入口。
 *
 * 导出面刻意很小：宿主只需要 `name / inject / Config / apply`；
 * 测试与后续批次需要 `createLoomNext` 与各 port 的类型。
 *
 * **不导出** `SqliteConnection` 之外的任何实现类细节，也不导出内部仓储句柄——
 * 一旦导出，上层就会开始绕过 port 直接用实现，模块边界当场失效。
 */
export { name, inject, Config, apply } from "./host/dsh/plugin.js";
export { createLoomNext, type AdapterOverrides, type LoomNext } from "./composition/container.js";
export { LoomConfig, defaultLoomConfig, type LoomConfigType } from "./composition/config.js";
export { LoomRuntime, type RuntimeState, type StopReport } from "./application/runtime.js";
export type { LoomServices, CallContext } from "./application/services.js";
export { recordTurn, type RecordTurnDeps, type RecordTurnResult } from "./application/use-cases/record-turn.js";
export {
	createRecallService,
	recallAvailable,
	RECALL_PIPELINE_TODO,
	type RecallRequest,
	type RecallResult,
	type RecallService,
	type ChannelReport
} from "./application/use-cases/recall.js";

export type { AccessScope } from "./domain/access.js";
export { assertMayRead, assertMayWrite, mayRead, mayWrite } from "./domain/access.js";
export type { IdentityId, SessionId } from "./domain/ids.js";
export { sameIdentity, sameSession, toIdentityId, toSessionId } from "./domain/ids.js";
export type { Budget, Candidate, LayerRef, MemoryLayer, RawTurn, TurnRole } from "./domain/memory.js";
export {
	Aborted,
	Conflict,
	DataCorruption,
	InvalidIdentityId,
	LoomError,
	NotFound,
	NotImplementedYet,
	Unauthorized,
	Unavailable,
	type LoomErrorCode
} from "./domain/errors.js";

export type { Clock } from "./application/ports/clock.js";
export { fixedClock } from "./application/ports/clock.js";
export type { Logger, LogFields, LogLevel } from "./application/ports/logger.js";
export { silentLogger } from "./application/ports/logger.js";
export type { AuditAction, AuditEntry, AuditOutcome, AuditSink } from "./application/ports/audit.js";
export type { Authorizer, HostAuthContext } from "./application/ports/authorizer.js";
export { refusingAuthorizer, staticAuthorizer } from "./application/ports/authorizer.js";
export type { AppendResult, MemoryRepository, RepositoryHealth } from "./application/ports/memory-repository.js";
export type { KeywordHit, KeywordIndex } from "./application/ports/keyword-index.js";
export type { EmbeddingProvider, ProviderHealth } from "./application/ports/embedding-provider.js";
export type { VectorHit, VectorIndex, VectorIndexStats, VectorRow } from "./application/ports/vector-index.js";
export type { CompletionReply, CompletionRequest, LanguageModel } from "./application/ports/language-model.js";
export type { FusedItem, RankedList, Ranker } from "./application/ports/ranker.js";
export type { BackgroundTask, QueueStats, TaskQueue } from "./application/ports/task-queue.js";
