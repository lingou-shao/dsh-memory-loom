import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import * as loom from '../dist/index.js';

/**
 * 真实宿主集成：用真正的 cordis `Context` 注册插件，再销毁。
 *
 * 与 `plugin.test.mjs` 的分工：那个用假 ctx 验证"只注册一个 effect、不碰 tools"；
 * 这个验证"在真实宿主容器里，apply 的签名、Config schema、effect 生命周期都对得上"。
 * 两者都需要——假 ctx 能测细节，真 ctx 才能证明接线没错。
 *
 * 边界：这里没有 `tools` / `systemPrompt` 服务，因为本批不注册工具；等注册工具时，
 * 这个测试必须补上那两个服务，否则它会在 `inject` 变化后失败（那是好事）。
 */
test('真实 cordis：注册 → 初始化 → 销毁，全程无异常', async () => {
	const ctx = new Context();
	const plugin = { name: loom.name, inject: loom.inject, Config: loom.Config, apply: loom.apply };

	const fiber = await ctx.plugin(plugin, loom.Config({}));
	assert.equal(typeof fiber?.dispose, 'function', '宿主应当返回可销毁的 fiber');

	await fiber.dispose();
	await ctx.dispose?.();
});

test('真实 cordis：启动失败（库不存在）会让注册失败，而不是注册一个坏插件', async () => {
	const ctx = new Context();
	const plugin = { name: loom.name, inject: loom.inject, Config: loom.Config, apply: loom.apply };
	await assert.rejects(
		async () => {
			await ctx.plugin(plugin, loom.Config({ storage: { mode: 'sqlite-readonly', path: 'C:/definitely/not/here.db' } }));
		},
		(error) => error.code === 'data-corruption'
	);
	await ctx.dispose?.();
});
