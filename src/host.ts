/** Failure text that consolidation can catch without parsing. */
var LlmUnavailableError = class extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LlmUnavailableError";
	}
};
function preferenceOf(config: ConfigT): { provider: string | null; model: string | null } {
	return {
		provider: config.consolidation.provider.length > 0 ? config.consolidation.provider : null,
		model: config.consolidation.model.length > 0 ? config.consolidation.model : null
	};
}
/**
* Build the bridge over the host context.
* @param ctx - plugin context; `llm` is read lazily through `ctx.get`.
* @param config - plugin config, for the configured fallback route.
* @returns a bridge whose `complete` never resolves without text.
*/
function createLlmBridge(ctx: Context, config: ConfigT): {
	complete: LlmFn;
	available: () => boolean;
	resolve: (preference?: { provider?: string; model?: string }) => Promise<{ provider: string; model: string } | undefined>;
} {
	const configured = preferenceOf(config);
	let discovered: { provider: string; model: string } | undefined;
	let discovering: Promise<{ provider: string; model: string } | undefined> | undefined;
	const service = () => ctx.get("llm", false);
	const discover = async () => {
		const llm = service();
		if (llm === void 0) return void 0;
		const providers = llm.listProviders();
		for (const provider of providers) try {
			const first = (await llm.listModels(provider.id))[0];
			if (first !== void 0) return {
				provider: provider.id,
				model: first.id
			};
		} catch {
			continue;
		}
	};
	const resolve = async (preference?: { provider?: string; model?: string }) => {
		const provider = preference?.provider ?? configured.provider ?? void 0;
		const model = preference?.model ?? configured.model ?? void 0;
		if (provider !== void 0 && model !== void 0 && provider.length > 0 && model.length > 0) return {
			provider,
			model
		};
		if (discovered !== void 0) return discovered;
		discovering ??= discover().finally(() => {
			discovering = void 0;
		});
		discovered = await discovering;
		if (discovered !== void 0) return discovered;
		if (provider !== void 0 && provider.length > 0) {
			const llm = service();
			if (llm === void 0) return void 0;
			try {
				const first = (await llm.listModels(provider))[0];
				if (first !== void 0) return {
					provider,
					model: first.id
				};
			} catch {
				return;
			}
		}
	};
	const complete = async (request: LlmRequest) => {
		const llm = service();
		if (llm === void 0) throw new LlmUnavailableError("memory-loom: no llm service is registered");
		const route = await resolve({
			provider: request.provider,
			model: request.model
		});
		if (route === void 0) throw new LlmUnavailableError("memory-loom: no model route is available");
		const stream = llm.stream({
			provider: route.provider,
			model: route.model,
			system: request.system,
			messages: [{
				role: "user",
				content: [{
					type: "text",
					text: request.prompt
				}]
			}],
			maxTokens: request.maxTokens,
			...request.signal === void 0 ? {} : { signal: request.signal }
		});
		let text = "";
		let failure: string | null = null;
		for await (const chunk of stream) if (chunk.type === "text-delta") text += chunk.text;
		else if (chunk.type === "finish") {
			if (chunk.reason.kind === "error") failure = String(chunk.reason.failure.message ?? "model error");
			else if (chunk.reason.kind === "aborted") failure = "model call aborted";
		}
		if (failure !== null) throw new LlmUnavailableError(`memory-loom: ${failure}`);
		if (text.trim().length === 0) throw new LlmUnavailableError("memory-loom: the model returned no text");
		return {
			text,
			provider: route.provider,
			model: route.model
		};
	};
	return {
		complete,
		available: () => service() !== void 0,
		resolve
	};
}

