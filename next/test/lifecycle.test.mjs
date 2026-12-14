import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoomNext, defaultLoomConfig, fixedClock, silentLogger } from '../dist/index.js';
import { InMemoryTaskQueue } from '../dist/infrastructure/queue/in-memory-queue.js';

const config = (overrides = {}) => ({ ...defaultLoomConfig(), ...overrides });

test('运行时状态机：created → running → stopped，且 stop 幂等', async () => {
	const loom = createLoomNext(config(), { logger: silentLogger, clock: fixedClock(1000) });
	assert.equal(loom.runtime.state, 'created');

	loom.runtime.start();
	assert.equal(loom.runtime.state, 'running');

	const first = await loom.runtime.stop('test');
	const second = await loom.runtime.stop('test-again');
	assert.equal(loom.runtime.state, 'stopped');
	assert.deepEqual(first, second, 'stop 必须幂等并返回同一结果');
	assert.equal(first.errors.length, 0, `收尾不应有错误：${first.errors.join(',')}`);
});

test('停止后不能再启动（单向状态机）', async () => {
	const loom = createLoomNext(config(), { logger: silentLogger, clock: fixedClock(1000) });
	await loom.runtime.stop();
	assert.throws(() => loom.runtime.start(), /不能重新启动/);
});

test('队列：任务真的被执行，统计可信', async () => {
	const seen = [];
	const queue = new InMemoryTaskQueue({ concurrency: 1 });
	const loom = createLoomNext(config(), { logger: silentLogger, clock: fixedClock(1000), queue });
	loom.runtime.start();

	const done = [];
	for (const name of ['a', 'b', 'c']) {
		done.push(
			queue.submit({
				name,
				run: async () => {
					seen.push(name);
				}
			})
		);
	}
	await Promise.all(done);
	assert.deepEqual(seen, ['a', 'b', 'c'], '并发 1 时必须保序');
	assert.deepEqual(queue.stats(), { queued: 0, running: 0, completed: 3, failed: 0 });
	await loom.dispose();
});

test('队列：任务失败会 reject 并计入 failed，不会被吞掉', async () => {
	const failures = [];
	const queue = new InMemoryTaskQueue({ concurrency: 1, onError: (task, error) => failures.push([task.name, String(error.message)]) });
	const loom = createLoomNext(config(), { logger: silentLogger, clock: fixedClock(1000), queue });
	loom.runtime.start();

	await assert.rejects(
		queue.submit({ name: 'boom', run: async () => { throw new Error('故意失败'); } }),
		/故意失败/
	);
	assert.deepEqual(failures, [['boom', '故意失败']]);
	assert.equal(queue.stats().failed, 1);
	await loom.dispose();
});

test('队列：关闭后拒绝新任务（aborted，不是静默丢弃）', async () => {
	const queue = new InMemoryTaskQueue();
	queue.start();
	await queue.close();
	await assert.rejects(queue.submit({ name: 'late', run: async () => {} }), (error) => error.code === 'aborted');
});

test('关闭时取消在跑任务，并让 drain 及时返回', async () => {
	const queue = new InMemoryTaskQueue({ concurrency: 1 });
	queue.start();

	let aborted = false;
	const running = queue.submit({
		name: 'slow',
		run: (signal) =>
			new Promise((resolve) => {
				signal.addEventListener('abort', () => {
					aborted = true;
					resolve();
				});
			})
	});

	/* 等任务真正开始跑，否则 close 时它还在排队。 */
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(queue.stats().running, 1);

	const started = Date.now();
	await queue.close();
	const elapsed = Date.now() - started;

	assert.equal(aborted, true, '在跑任务必须收到 abort 信号');
	await running;
	assert.ok(elapsed < 1000, `关闭耗时过长：${elapsed}ms`);
});

test('drain 超时返回 false（不把"没等完"说成"等完了"）', async () => {
	const queue = new InMemoryTaskQueue({ concurrency: 1 });
	queue.start();
	let release;
	const blocked = queue.submit({
		name: 'blocked',
		run: () => new Promise((resolve) => { release = resolve; })
	});
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(await queue.drain(20), false);
	release();
	assert.equal(await queue.drain(1000), true);
	await blocked;
});

test('运行时 stop 会等工作收尾：任务完成后 drained=true', async () => {
	const queue = new InMemoryTaskQueue({ concurrency: 1 });
	const loom = createLoomNext(config({ queue: { concurrency: 1, drainTimeoutMs: 1000 } }), {
		logger: silentLogger,
		clock: fixedClock(1000),
		queue
	});
	loom.runtime.start();

	let finished = false;
	const task = queue.submit({
		name: 'work',
		run: async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			finished = true;
		}
	});
	/* 让任务先入队再 stop：stop 的 drain 必须等到它完成，而不是立刻取消。 */
	const report = await loom.runtime.stop('test');
	await task;
	assert.equal(finished, true, 'stop 不该丢掉已排队的任务');
	assert.equal(report.drained, true);
});

test('运行时 stop 超时会报 drained=false，而不是假装干净', async () => {
	const queue = new InMemoryTaskQueue({ concurrency: 1 });
	const loom = createLoomNext(config({ queue: { concurrency: 1, drainTimeoutMs: 10 } }), {
		logger: silentLogger,
		clock: fixedClock(1000),
		queue
	});
	loom.runtime.start();

	const task = queue.submit({
		name: 'slow',
		run: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve()))
	});
	await new Promise((resolve) => setImmediate(resolve));

	const report = await loom.runtime.stop('test');
	assert.equal(report.drained, false, '有任务没结束就必须如实报告');
	await task;
});
