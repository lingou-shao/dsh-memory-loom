import type { AccessScope } from "../domain/access.js";
import type { SessionId } from "../domain/ids.js";
import type { Clock } from "./ports/clock.js";
import type { AuditSink } from "./ports/audit.js";
import type { Authorizer } from "./ports/authorizer.js";
import type { EmbeddingProvider } from "./ports/embedding-provider.js";
import type { KeywordIndex } from "./ports/keyword-index.js";
import type { LanguageModel } from "./ports/language-model.js";
import type { Logger } from "./ports/logger.js";
import type { MemoryRepository } from "./ports/memory-repository.js";
import type { Ranker } from "./ports/ranker.js";
import type { TaskQueue } from "./ports/task-queue.js";
import type { VectorIndex } from "./ports/vector-index.js";

/**
 * 装配后的服务集合。这是 Application 层对外的**全部**依赖面。
 *
 * 刻意用一个扁平对象而不是"容器"：容器会诱发 `resolve<T>()` 这类无类型查找，
 * 把"少传了一个依赖"从编译期错误变成运行期错误。
 */
export interface LoomServices {
	readonly clock: Clock;
	readonly logger: Logger;
	readonly audit: AuditSink;
	readonly authorizer: Authorizer;
	readonly repository: MemoryRepository;
	readonly keywordIndex: KeywordIndex;
	readonly embedding: EmbeddingProvider;
	readonly vectors: VectorIndex;
	readonly llm: LanguageModel;
	readonly queue: TaskQueue;
	readonly ranker: Ranker;
}

/** 一次调用所需的上下文：scope 必须来自 `Authorizer`，不得由调用方构造。 */
export interface CallContext {
	readonly scope: AccessScope;
	readonly sessionId: SessionId;
}
