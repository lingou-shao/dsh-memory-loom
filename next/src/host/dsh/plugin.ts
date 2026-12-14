import type { Context } from "@deepseek-ai/cordis";
import { LoomConfig, type LoomConfigType } from "../../composition/config.js";
import { createLoomNext } from "../../composition/container.js";
import { hostLogger } from "./logger-adapter.js";

/**
 * 新版插件入口。
 *
 * 与旧版入口的关系：**并存，不替换**。旧版 `name = "memory-loom"`、注册 17 个
 * `memory_*` 工具；这里 `name = "memory-loom-next"`，本批**不注册任何工具、
 * 不注册 systemPrompt section**。理由：
 *
 *   - 注册同名工具会与旧版冲突（旧版 apply 里有工具名碰撞探测，会直接拒绝启动）；
 *   - 没有实现的工具一旦暴露给模型，模型会调用它，然后拿到 `NotImplementedYet`
 *     —— 那是把"未实现"变成用户可见的故障。
 *
 * 因此本批的验收点是"能初始化、能关闭、依赖可替换"，不是"能对话"。
 *
 * `inject: []` 是刻意的：不声明依赖就不需要在宿主启动时等待别人的服务，
 * 关停顺序也因此简单。将来要注册工具时再加 `["tools"]`。
 */
export const name = "memory-loom-next";

/** 本批不依赖任何宿主服务。 */
export const inject: string[] = [];

/** 宿主在加载时校验的 schema（与旧版 `Config` 完全独立）。 */
export const Config = LoomConfig;

export function apply(ctx: Context, config: LoomConfigType): void {
	const logger = hostLogger(ctx, name);
	const loom = createLoomNext(config, {}, logger);

	/* 启动失败必须连已经打开的资源一起收掉，否则连接会漏。 */
	try {
		loom.runtime.start();
	} catch (error) {
		void loom.dispose();
		logger.error("plugin.start.failed", { message: error instanceof Error ? error.message : String(error) });
		throw error;
	}

	ctx.effect(
		() => () => {
			/* disposer 不返回 promise：cordis 的同步 effect 契约里，返回 promise 会被当成异步资源。 */
			void loom.dispose();
		},
		`${name}:runtime`
	);
}
