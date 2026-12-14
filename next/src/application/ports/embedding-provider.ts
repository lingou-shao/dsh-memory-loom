/**
 * Embedding 端口 —— 本地模型与云端 API 共用同一形状。
 *
 * 任务书要求：不得把核心记忆逻辑绑定到单一供应商；本批**不实现**具体模型加载，
 * 只定义契约。三条设计约束：
 *
 *   1. **维度是构造期常量**。`dim` 参与建表与兼容判定，不允许运行时变。
 *      换模型（维度不同）= 新索引，不是原地改列。
 *   2. **模型标识必须可追溯**。`id` 形如 `"local:bge-small-zh-v1.5@512"`，随向量行存库；
 *      混用两个模型的向量做余弦 = 无声的错误答案。
 *   3. **批量是唯一接口**。逐条调用会让限流与超时无处安放；单条即 `embed([x])`。
 *
 * 失败语义：`embed` 抛 `Unavailable`（限流/超时/未配置）或 `Aborted`（被取消）。
 * **不得返回零向量或空数组伪装成功**——零向量在余弦里等于"和谁都像"。
 */
export interface ProviderHealth {
	readonly ok: boolean;
	readonly reason?: string;
}

export interface EmbeddingProvider {
	/** 供应商标识，含模型与维度：`"local:bge-small-zh-v1.5@512"`。 */
	readonly id: string;
	/** 向量维度。构造期固定，入库前校验。 */
	readonly dim: number;

	/** 批量向量化。返回长度必须与入参一致；不一致视为 provider 违约，抛 `Unavailable`。 */
	embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]>;

	health(): Promise<ProviderHealth>;
}
