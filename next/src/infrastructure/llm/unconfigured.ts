import { Unavailable } from "../../domain/errors.js";
import type { CompletionReply, CompletionRequest, LanguageModel } from "../../application/ports/language-model.js";

/**
 * 未接入的 LLM（本批默认值）。
 *
 * 与 Embedding 同一策略：每次调用抛 `Unavailable`，`health()` 报不健康。
 * 不做"返回空摘要"的降级——空摘要会被当成"模型认为没什么可提取的"，
 * 而实际上是从未调用过。
 */
export class UnconfiguredLanguageModel implements LanguageModel {
	readonly #reason: string;

	constructor(reason: string) {
		this.#reason = reason;
	}

	async complete(_request: CompletionRequest, _signal?: AbortSignal): Promise<CompletionReply> {
		throw new Unavailable("LLM 未接入，抽取与裁决不可用", { reason: this.#reason });
	}

	async health(): Promise<{ readonly ok: boolean; readonly reason?: string }> {
		return { ok: false, reason: this.#reason };
	}
}
