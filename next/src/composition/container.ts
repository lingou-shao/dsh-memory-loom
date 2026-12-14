import type { LoomConfigType } from "./config.js";
import { LoomRuntime } from "../application/runtime.js";
import type { LoomServices } from "../application/services.js";
import type { Logger } from "../application/ports/logger.js";
import { refusingAuthorizer } from "../application/ports/authorizer.js";
import { InMemoryTaskQueue } from "../infrastructure/queue/in-memory-queue.js";
import { SystemClock } from "../infrastructure/time/system-clock.js";
import { ConsoleLogger } from "../infrastructure/logging/console-logger.js";
import { InMemoryAudit } from "../infrastructure/logging/in-memory-audit.js";
import { UnconfiguredEmbedding } from "../infrastructure/embedding/unconfigured.js";
import { UnconfiguredLanguageModel } from "../infrastructure/llm/unconfigured.js";
import {
	UnimplementedKeywordIndex,
	UnimplementedMemoryRepository,
	UnimplementedRanker,
	UnimplementedVectorIndex
} from "../infrastructure/placeholder/unimplemented.js";
import { openExistingDatabase, type SqliteConnection } from "../infrastructure/sqlite/connection.js";
import { DataCorruption } from "../domain/errors.js";

/**
 * 依赖注入入口 —— 全插件唯一的装配点。
 *
 * 这个文件是**唯一**允许同时 import 三层（application / infrastructure / domain）
 * 的地方；`host/` 只允许 import 它。这样"换个适配器"只改这里或传参，业务代码零改动。
 *
 * 默认值全部是"明确失败"的实现（抛 `NotImplementedYet` / `Unavailable` /
 * `Unauthorized`），不是"看起来能用"的空转。原因见各实现类的注释。
 */
export interface AdapterOverrides {
	readonly logger?: Logger;
	readonly clock?: LoomServices["clock"];
	readonly audit?: LoomServices["audit"];
	readonly authorizer?: LoomServices["authorizer"];
	readonly repository?: LoomServices["repository"];
	readonly keywordIndex?: LoomServices["keywordIndex"];
	readonly embedding?: LoomServices["embedding"];
	readonly vectors?: LoomServices["vectors"];
	readonly llm?: LoomServices["llm"];
	readonly queue?: LoomServices["queue"];
	readonly ranker?: LoomServices["ranker"];
}

export interface LoomNext {
	readonly config: LoomConfigType;
	readonly services: LoomServices;
	readonly runtime: LoomRuntime;
	/** `sqlite-readonly` 模式下打开的连接；其它模式为 null。 */
	readonly connection: SqliteConnection | null;
	/** 幂等。先停运行时，再关连接；错误收集后上报，不抛。 */
	dispose(): Promise<void>;
}

export function createLoomNext(config: LoomConfigType, overrides: AdapterOverrides = {}, logger?: Logger): LoomNext {
	const log = overrides.logger ?? logger ?? new ConsoleLogger("memory-loom-next", config.logLevel);

	let connection: SqliteConnection | null = null;
	if (config.storage.mode === "sqlite-readonly") {
		const path = config.storage.path.trim();
		if (path.length === 0) {
			throw new DataCorruption("storage.mode=sqlite-readonly 时必须给出 storage.path", { mode: config.storage.mode });
		}
		connection = openExistingDatabase({ path, readOnly: true, knownSchemaVersions: [12] });
		log.info("storage.opened", { path, schemaVersion: connection.schemaVersion, readOnly: connection.readOnly });
	} else {
		log.info("storage.disabled", { mode: config.storage.mode });
	}

	const queue =
		overrides.queue ??
		new InMemoryTaskQueue({
			concurrency: config.queue.concurrency,
			onError: (task, error) => {
				log.error("queue.task.failed", { task: task.name, message: error instanceof Error ? error.message : String(error) });
			}
		});

	const services: LoomServices = {
		logger: log,
		clock: overrides.clock ?? new SystemClock(),
		audit: overrides.audit ?? new InMemoryAudit(),
		authorizer: overrides.authorizer ?? refusingAuthorizer("本批未接入宿主认证，默认拒绝"),
		repository: overrides.repository ?? new UnimplementedMemoryRepository(),
		keywordIndex: overrides.keywordIndex ?? new UnimplementedKeywordIndex(),
		embedding: overrides.embedding ?? new UnconfiguredEmbedding("embedding.mode=off"),
		vectors: overrides.vectors ?? new UnimplementedVectorIndex(),
		llm: overrides.llm ?? new UnconfiguredLanguageModel("宿主 LLM 适配尚未接线"),
		queue,
		ranker: overrides.ranker ?? new UnimplementedRanker()
	};

	const runtime = new LoomRuntime(services, { drainTimeoutMs: config.queue.drainTimeoutMs });

	let disposed = false;
	const dispose = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		const report = await runtime.stop("dispose");
		if (connection !== null) {
			try {
				connection.close();
				log.info("storage.closed", { path: connection.path });
			} catch (error) {
				log.error("storage.close.failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
		if (report.errors.length > 0) {
			log.error("runtime.dispose.incomplete", { errorCount: report.errors.length, drained: report.drained });
		}
	};

	return { config, services, runtime, connection, dispose };
}
