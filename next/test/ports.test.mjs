import test from 'node:test';
import assert from 'node:assert/strict';
import {
	recordTurn,
	createRecallService,
	RECALL_PIPELINE_TODO,
	fixedClock,
	staticAuthorizer,
	toIdentityId,
	toSessionId,
	mayRead,
	mayWrite,
	assertMayRead,
	Unauthorized,
	NotImplementedYet,
	Unavailable
} from '../dist/index.js';
import { InMemoryAudit } from '../dist/infrastructure/logging/in-memory-audit.js';
import { UnconfiguredEmbedding } from '../dist/infrastructure/embedding/unconfigured.js';
import { UnconfiguredLanguageModel } from '../dist/infrastructure/llm/unconfigured.js';
import { UnimplementedMemoryRepository, UnimplementedRanker } from '../dist/infrastructure/placeholder/unimplemented.js';

const ALICE = toIdentityId('alice');
const BOB = toIdentityId('bob');
const SESSION = toSessionId('s1');

const scopeOf = (identityId, isMaster = false) => ({ identityId, sessionId: SESSION, isMaster, source: 'test:static' });

function fakeRepository() {
	const appended = [];
	return {
		appended,
		async appendTurn(turn) {
			appended.push(turn);
			return { storedAt: 4242 };
		},
		async recentTurns() {
			return [];
		},
		async turnsBetween() {
			return [];
		},
		async countTurns() {
			return 0;
		},
		async countLayer() {
			return 0;
		},
		async health() {
			return { ok: true, detail: 'fake' };
		}
	};
}

const turn = (identityId, overrides = {}) => ({
	identityId,
	sessionId: SESSION,
	seq: 7,
	turn: 3,
	role: 'user',
	text: '原话',
	at: 1000,
	timeZone: 'Asia/Shanghai',
	...overrides
});

test('recordTurn：写入 + 审计，走的是注入的仓储', async () => {
	const repository = fakeRepository();
	const audit = new InMemoryAudit();
	const result = await recordTurn(
		{ repository, audit, clock: fixedClock(2000), scope: scopeOf(ALICE) },
		turn(ALICE)
	);

	assert.equal(result.storedAt, 4242);
	assert.equal(repository.appended.length, 1);
	const entries = audit.snapshot();
	assert.equal(entries.length, 1);
	assert.equal(entries[0].action, 'turn.record');
	assert.equal(entries[0].actor, ALICE);
	assert.equal(entries[0].outcome, 'ok');
	assert.equal(entries[0].at, 2000, '审计时间必须来自注入的时钟');
});

test('recordTurn：跨身份写入被拒绝，且仓储一次都没被调用', async () => {
	const repository = fakeRepository();
	await assert.rejects(
		recordTurn({ repository, audit: new InMemoryAudit(), clock: fixedClock(1), scope: scopeOf(ALICE) }, turn(BOB)),
		(error) => error instanceof Unauthorized && error.code === 'unauthorized'
	);
	assert.equal(repository.appended.length, 0);
});

test('recordTurn：master 也不能以他人名义写入（写权限不随 master 放宽）', async () => {
	const repository = fakeRepository();
	await assert.rejects(
		recordTurn({ repository, audit: new InMemoryAudit(), clock: fixedClock(1), scope: scopeOf(ALICE, true) }, turn(BOB)),
		(error) => error.code === 'unauthorized'
	);
	assert.equal(repository.appended.length, 0);
});

test('recordTurn：形状非法的 seq / turn 抛 data-corruption，而不是写进库', async () => {
	const repository = fakeRepository();
	await assert.rejects(
		recordTurn({ repository, audit: new InMemoryAudit(), clock: fixedClock(1), scope: scopeOf(ALICE) }, turn(ALICE, { seq: -1 })),
		(error) => error.code === 'data-corruption'
	);
	await assert.rejects(
		recordTurn({ repository, audit: new InMemoryAudit(), clock: fixedClock(1), scope: scopeOf(ALICE) }, turn(ALICE, { turn: 1.5 })),
		(error) => error.code === 'data-corruption'
	);
	assert.equal(repository.appended.length, 0);
});

test('身份策略：master 可读他人，普通身份不可；写永远只写自己', () => {
	assert.equal(mayRead(scopeOf(ALICE), ALICE), true);
	assert.equal(mayRead(scopeOf(ALICE), BOB), false);
	assert.equal(mayRead(scopeOf(ALICE, true), BOB), true);
	assert.equal(mayWrite(scopeOf(ALICE, true), BOB), false);
	assert.throws(() => assertMayRead(scopeOf(ALICE), BOB), (error) => error.code === 'unauthorized');
});

test('空身份在工厂就被拒绝：不允许出现 identity_id = ""', () => {
	assert.throws(() => toIdentityId('   '), (error) => error.code === 'invalid-identity');
	assert.throws(() => toSessionId(''), (error) => error.code === 'invalid-identity');
	assert.equal(toIdentityId('  alice  '), 'alice', '应当去掉首尾空白');
});

test('未实现的仓储：每个方法都抛 NotImplementedYet 并带 TODO 清单', async () => {
	const repository = new UnimplementedMemoryRepository();
	for (const call of [
		() => repository.appendTurn(turn(ALICE)),
		() => repository.recentTurns(scopeOf(ALICE), SESSION, 10),
		() => repository.turnsBetween(scopeOf(ALICE), SESSION, 1, 3),
		() => repository.countTurns(scopeOf(ALICE), SESSION),
		() => repository.countLayer(scopeOf(ALICE), 'l0')
	]) {
		await assert.rejects(call(), (error) => {
			assert.ok(error instanceof NotImplementedYet);
			assert.equal(error.code, 'not-implemented');
			assert.ok(Array.isArray(error.todo) && error.todo.length > 0, '必须带上落地清单');
			return true;
		});
	}
	const health = await repository.health();
	assert.equal(health.ok, false, '未实现的仓储不得报告健康');
});

test('未实现的 Ranker：抛错而不是返回空列表', () => {
	assert.throws(() => new UnimplementedRanker().fuse([], {}), (error) => error.code === 'not-implemented');
});

test('Embedding / LLM 未接入：fail closed，且 health 如实报告', async () => {
	const embedding = new UnconfiguredEmbedding('test');
	await assert.rejects(embedding.embed(['x']), (error) => error instanceof Unavailable);
	assert.deepEqual(await embedding.health(), { ok: false, reason: 'test' });
	assert.equal(embedding.dim, 0, '未配置时维度必须是 0，不能被当成合法向量');

	const llm = new UnconfiguredLanguageModel('test');
	await assert.rejects(
		llm.complete({ system: '', prompt: '', maxTokens: 1, temperature: 0 }),
		(error) => error.code === 'unavailable'
	);
});

test('recall 用例：抛 NotImplementedYet，且 TODO 覆盖全部流水线阶段', async () => {
	const service = createRecallService();
	await assert.rejects(service.recall({ scope: scopeOf(ALICE), sessionId: SESSION, query: 'x', limit: 5, budgetTokens: 0 }), (error) => {
		assert.equal(error.code, 'not-implemented');
		assert.equal(error.todo.length, RECALL_PIPELINE_TODO.length);
		return true;
	});
	assert.ok(RECALL_PIPELINE_TODO.length >= 6, '流水线清单不能只有一两句');
});

test('staticAuthorizer 只用于测试：它不能凭空放宽写权限', () => {
	const authorizer = staticAuthorizer(scopeOf(ALICE, true));
	const resolved = authorizer.resolve({ subject: 'ignored', sessionId: null, isMaster: false, source: 'test' });
	assert.equal(resolved.identityId, ALICE, '建造时给什么就是什么，不被入参影响（生产实现另论）');
	assert.equal(mayWrite(resolved, BOB), false);
});
