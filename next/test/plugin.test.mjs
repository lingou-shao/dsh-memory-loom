import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, Config, name, inject } from '../dist/index.js';

/**
 * 假宿主：只实现本批用到的那两个能力（`logger` 与 `effect`）。
 *
 * 这也是一个断言：`apply` 若还偷偷用了 `ctx.tools` / `ctx.systemPrompt`，
 * 这个假 ctx 会直接抛 TypeError，测试立刻红。
 */
function fakeContext() {
	const labels = [];
	const disposers = [];
	const logs = [];
	const logger = () => ({
		debug: (event) => logs.push(['debug', event]),
		info: (event) => logs.push(['info', event]),
		warn: (event) => logs.push(['warn', event]),
		error: (event) => logs.push(['error', event])
	});
	return {
		labels,
		disposers,
		logs,
		ctx: {
			logger,
			effect(fn, label) {
				labels.push(label);
				disposers.push(fn());
				return { dispose: async () => {} };
			}
		}
	};
}

test('插件标识与依赖声明：新名字、零宿主依赖', () => {
	assert.equal(name, 'memory-loom-next', '必须与旧版 memory-loom 并存，不能同名');
	assert.deepEqual(inject, [], '本批不依赖宿主服务，声明依赖会让宿主启动顺序无谓变复杂');
	assert.equal(typeof apply, 'function');
	assert.equal(typeof Config, 'function', 'Config 必须是可调用的 schemastery schema');
});

test('默认配置是安全的：不碰库、串行队列、Embedding 关闭', () => {
	const config = Config({});
	assert.equal(config.storage.mode, 'none');
	assert.equal(config.storage.path, '');
	assert.equal(config.queue.concurrency, 1);
	assert.equal(config.queue.drainTimeoutMs, 5000);
	assert.equal(config.embedding.mode, 'off');
	assert.equal(config.logLevel, 'info');
});

test('配置校验是真的：非法枚举被拒绝，而不是静默回落', () => {
	assert.throws(() => Config({ storage: { mode: 'sqlite-write' } }));
	assert.throws(() => Config({ queue: { concurrency: -1 } }));
});

test('apply 只注册一个生命周期 effect，并能在 dispose 后干净关闭', async () => {
	const { ctx, labels, disposers } = fakeContext();
	apply(ctx, Config({}));

	assert.deepEqual(labels, ['memory-loom-next:runtime'], '本批只应有一个 effect（运行时常驻）');
	assert.equal(disposers.length, 1);
	assert.equal(typeof disposers[0], 'function');

	disposers[0]();
	disposers[0]();
	/* 等 microtask 让 dispose 里的 await 走完。 */
	await new Promise((resolve) => setImmediate(resolve));
});

test('apply 在配置指向不存在的库时启动失败，且不留半个运行时', () => {
	const { ctx, disposers } = fakeContext();
	assert.throws(
		() => apply(ctx, Config({ storage: { mode: 'sqlite-readonly', path: 'C:/definitely/not/here.db' } })),
		(error) => error.code === 'data-corruption'
	);
	assert.equal(disposers.length, 0, '失败时不该注册 disposer');
});

test('apply 不注册任何工具（假 ctx 没有 tools，若注册就会 TypeError）', () => {
	const { ctx } = fakeContext();
	assert.doesNotThrow(() => apply(ctx, Config({})));
});
