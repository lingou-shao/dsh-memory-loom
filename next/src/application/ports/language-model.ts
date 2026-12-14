/**
 * 语言模型端口。
 *
 * 只定义"一次补全"，不定义流式：本批的用途（抽取、裁决、摘要）都是整段返回。
 * 与旧版 `LlmFn` 的区别是**形状更窄**：请求里没有工具、没有多轮消息，
 * 只有一个 system + prompt + 上限。这样换供应商时不需要适配一整套消息协议。
 *
 * 为什么 Embedding 不放在这里：两者生命周期不同——LLM 每次调用都要，
 * Embedding 是批量且可缓存；混在一个 port 会让"只换 Embedding"被迫实现
 * 一套完整 LLM 适配器。
 */
export interface CompletionRequest {
	readonly system: string;
	readonly prompt: string;
	readonly maxTokens: number;
	readonly temperature: number;
}

export interface CompletionReply {
	readonly text: string;
	readonly model: string;
	readonly usage: { readonly input: number; readonly output: number };
}

export interface LanguageModel {
	complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionReply>;
	health(): Promise<{ readonly ok: boolean; readonly reason?: string }>;
}
