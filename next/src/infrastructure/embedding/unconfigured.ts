import { Unavailable } from "../../domain/errors.js";
import type { EmbeddingProvider, ProviderHealth } from "../../application/ports/embedding-provider.js";

/**
 * 未配置的 Embedding（本批默认值）。
 *
 * 这与"空实现"的区别是刻意的：每一次 `embed` 都抛 `Unavailable`，`health()`
 * 明确报不健康。检索侧拿到它时，必须把向量通道整条**跳过并记 degraded**，
 * 不得把它当成"召回了 0 条"——后者会让"索引没建"看起来像"确实没有相关记忆"。
 */
export class UnconfiguredEmbedding implements EmbeddingProvider {
	readonly id = "unconfigured@0";
	readonly dim = 0;
	readonly #reason: string;

	constructor(reason: string) {
		this.#reason = reason;
	}

	async embed(_texts: readonly string[], _signal?: AbortSignal): Promise<readonly Float32Array[]> {
		throw new Unavailable("Embedding 未配置，向量通道不可用", { reason: this.#reason });
	}

	async health(): Promise<ProviderHealth> {
		return { ok: false, reason: this.#reason };
	}
}
