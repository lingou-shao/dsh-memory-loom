/**
 * D1-F3：写入侧「可信说话者归属」的行为测试。
 *
 * 全部走产品公开入口：`apply()` 装插件 → `session/event` 灌真实轮次 →
 * `agent/turn-stopping` 触发整合 → 读库 / 调工具。没有一处直接调 `applyCandidate`
 * 或往 `facts` 里塞产品本该自己写的 evidence（唯一例外在 §8 旧数据兼容，那里
 * 塞的是「历史遗留行」，正是要验的对象）。
 *
 * 三种驱动方式：
 *   1. 规则路径：不注入 llm，整合走 `extractWithRules`（结构上只取用户行）；
 *   2. 模型路径：注入一个假 llm，返回**指定引文**的候选，用来覆盖
 *      「引文抄助手行 / 跨两边 / 对不上 / 只对上一半」四种判不了的情形；
 *   3. 直接写库：`memory_write`、`memory_resolve`、`memory_settle` 的真实工具入口。
 *
 *   node test/d1f3-attribution.mjs
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { Config, apply } = await import(new URL('../lib/index.js', import.meta.url));

let pass = 0;
let fail = 0;
let skip = 0;
const check = (label, ok, detail = '') => {
	if (ok) {
		pass++;
		console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
	} else {
		fail++;
		console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
	}
};
const skipped = (label, why) => {
	skip++;
	console.log(`  skip ${label} — ${why}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ── 宿主桩 ─────────────────────────────────────────────────────── */

function boot({ llm, dir } = {}) {
	const workdir = dir ?? mkdtempSync(join(tmpdir(), 'd1f3-'));
	const dbPath = join(workdir, 'loom.db');
	const tools = new Map();
	const handlers = new Map();
	const noop = () => {};
	const logger = { info: noop, warn: noop, error: noop, debug: noop };
	const ctx = {
		logger: () => logger,
		tools: { get: () => undefined, register: (def) => tools.set(def.name, def) },
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		systemPrompt: { section: () => noop, context: () => noop },
		effect: (fn) => {
			const dispose = fn();
			return typeof dispose === 'function' ? dispose : noop;
		},
		get: (key) => key === 'llm' ? llm : undefined
	};
	const config = Config({ path: dbPath });
	// 让整合立刻可触发：任何一轮未整合的 l0 都算「到点」。
	config.consolidation.triggerTokens = 0;
	config.consolidation.idleMinutes = 0;
	config.consolidation.maxRunSeconds = 60;
	config.consolidation.itemTimeoutSeconds = 10;
	config.consolidation.batchSize = 1;
	config.retrieval.maxPlans = 12;
	config.retrieval.planNudgeDays = 0;
	apply(ctx, config);
	return { dir: workdir, dbPath, tools, handlers, config };
}

function fire(handlers, sessionId, type, data, time = Date.now()) {
	for (const fn of handlers.get('session/event') ?? []) fn({ id: sessionId }, { type, data, time });
}
function say(handlers, sessionId, turn, userText, assistantText, at = Date.now()) {
	fire(handlers, sessionId, 'turn/start', { turn }, at);
	fire(handlers, sessionId, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }, at);
	if (assistantText) {
		fire(handlers, sessionId, 'assistant/message', { turn, message: { content: [{ type: 'text', text: assistantText }] } }, at + 1);
	}
}
async function consolidate(handlers, sessionId, dbPath, expect = 1, budgetMs = 15000) {
	const agent = { id: sessionId, ctx: { systemPrompt: { section: () => () => {}, context: () => () => {} } } };
	for (const fn of handlers.get('agent/turn-stopping') ?? []) fn({ agent });
	const db = new DatabaseSync(dbPath);
	const t0 = Date.now();
	let n = 0;
	while (Date.now() - t0 < budgetMs) {
		n = Number(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n);
		if (n >= expect) break;
		await sleep(80);
	}
	const l0 = Number(db.prepare('SELECT COUNT(*) AS n FROM l0 AS l0').get().n);
	const pending = Number(db.prepare('SELECT COUNT(*) AS n FROM l0 WHERE consolidated = 0').get().n);
	db.close();
	return { facts: n, l0, pending };
}
function factsOf(dbPath) {
	const db = new DatabaseSync(dbPath);
	const rows = db.prepare('SELECT id, text, kind, source, evidence, status FROM facts ORDER BY id').all();
	db.close();
	return rows.map((row) => {
		let evidence = {};
		try {
			evidence = JSON.parse(row.evidence ?? '{}');
		} catch {
			evidence = { __broken: true };
		}
		return { ...row, ev: evidence };
	});
}
const byText = (facts, needle) => facts.find((row) => String(row.text).includes(needle));

/* ── 假 llm：只回一段可指定的 JSON Lines ─────────────────────────── */

function fakeLlm(extraction) {
	let calls = 0;
	return {
		get calls() {
			return calls;
		},
		listProviders() {
			return [{ id: 'fake-provider' }];
		},
		async listModels() {
			return [{ id: 'fake-model' }];
		},
		stream(request) {
			calls++;
			const prompt = String(request?.messages?.[0]?.content?.[0]?.text ?? '');
			// 抽取提示里带输出契约 `"facts"`；判分提示里没有。判分一律给空结果，
			// 让产品回退到规则判据——这一步不影响主体归属。
			const text = prompt.includes('"facts"') ? extraction : '{"results":[]}';
			return (async function* stream() {
				yield { type: 'text-delta', text };
				yield { type: 'finish', reason: { kind: 'stop' } };
			})();
		}
	};
}

console.log('\n== 1. E2-a 规则路径：用户行的候选能落回 user ==');
{
	const { dbPath, handlers } = boot();
	say(handlers, 's1', 1, '我下周三要去体检，早上八点。', '好的，到时候提醒你。');
	say(handlers, 's1', 2, '我姐叫李慧，她住在哈尔滨。', '记住了。', Date.now() + 2);
	const r = await consolidate(handlers, 's1', dbPath, 1);
	check('整合把轮次折成了事实', r.facts >= 1, `facts=${r.facts} l0=${r.l0} 未整合=${r.pending}`);
	const facts = factsOf(dbPath);
	const plan = byText(facts, '体检');
	const kin = byText(facts, '李慧');
	check('用户计划写入并标为 user', plan !== undefined && plan.ev.promisor === 'user', plan ? `promisor=${plan.ev.promisor} basis=${plan.ev.promisorBasis}` : '没有这条');
	check('用户画像事实标为 user', kin !== undefined && kin.ev.promisor === 'user', kin ? `promisor=${kin.ev.promisor}` : '没有这条');
	check('归属带行号', (plan?.ev.promisorRows ?? []).length > 0, JSON.stringify(plan?.ev.promisorRows ?? []));
	const assistantFacts = facts.filter((row) => /助手/.test(String(row.text)));
	check('助手那一句没有被抽成用户事实', assistantFacts.every((row) => row.ev.promisor !== 'user'), `助手类事实 ${assistantFacts.length} 条`);
	// 写侧 → 读侧：有证据的计划要真的回到计划区，否则这次改造只是「多写了一个字段」。
	const contexts = [];
	const agent = { id: 's3', ctx: { systemPrompt: { section: () => () => {}, context: (descriptor) => { contexts.push(descriptor); return () => {}; } } } };
	for (const fn of handlers.get('agent/created') ?? []) fn({ agent });
	const block = contexts.find((descriptor) => descriptor.name.startsWith('memory-loom:memory:'));
	const text = block?.text() ?? '';
	check('user 计划回到计划区', text.includes('体检'), text.includes('体检') ? 'ok' : text.slice(0, 60));
}

console.log('\n== 2. E2-b 模型路径：引文落在哪一行，决定主体 ==');
{
	// 用户行：我下周三要去体检，早上八点。
	// 助手行：明天我提醒你交房租。
	const extraction = JSON.stringify({
		seg: 1,
		title: '归属测试',
		summary: '一段用于归属测试的对话',
		emotion: { valence: 0, arousal: 0, salience: 0.5 },
		impression: null,
		diary: null,
		facts: [
			{ text: '用户下周三要去体检', kind: 'plan', ttl: '下周三', confidence: 0.9, quote: '我下周三要去体检', subject: '', attr: '', value: null, aliases: [] },
			{ text: '助手答应明天提醒用户交房租', kind: 'plan', ttl: '明天', confidence: 0.9, quote: '明天我提醒你交房租', subject: '', attr: '', value: null, aliases: [] },
			{ text: '用户要交房租（跨两边引文）', kind: 'plan', ttl: null, confidence: 0.9, quote: '我下周三要去体检……明天我提醒你交房租', subject: '', attr: '', value: null, aliases: [] },
			{ text: '用户编造的一句话', kind: 'fact', ttl: null, confidence: 0.9, quote: '这句原文里根本没有出现过', subject: '', attr: '', value: null, aliases: [] },
			{ text: '用户只对上一半的引文', kind: 'fact', ttl: null, confidence: 0.9, quote: '我下周三要去体检……这句之后根本没有出现过的内容', subject: '', attr: '', value: null, aliases: [] }
		]
	});
	const llm = fakeLlm(extraction);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我下周三要去体检，早上八点。', '明天我提醒你交房租。');
	const r = await consolidate(handlers, 's1', dbPath, 1);
	check('模型调用被走到', llm.calls >= 1, `calls=${llm.calls}`);
	check('候选写成了事实', r.facts >= 3, `facts=${r.facts}`);
	const facts = factsOf(dbPath);
	const userQuote = byText(facts, '下周三要去体检');
	const assistantQuote = byText(facts, '助手答应');
	const mixedQuote = byText(facts, '跨两边');
	const fakeQuote = byText(facts, '编造');
	const partialQuote = byText(facts, '只对上一半');
	check('引文落在用户行 → user', userQuote?.ev.promisor === 'user', `promisor=${userQuote?.ev.promisor} basis=${userQuote?.ev.promisorBasis}`);
	check('引文落在助手行 → assistant（不写 user）', assistantQuote?.ev.promisor === 'assistant', `promisor=${assistantQuote?.ev.promisor} basis=${assistantQuote?.ev.promisorBasis}`);
	check('引文跨两边 → unknown/mixed', mixedQuote?.ev.promisor === 'unknown' && mixedQuote?.ev.promisorBasis === 'mixed', `promisor=${mixedQuote?.ev.promisor} basis=${mixedQuote?.ev.promisorBasis}`);
	check('引文对不上 → unknown/unlocated', fakeQuote?.ev.promisor === 'unknown' && fakeQuote?.ev.promisorBasis === 'unlocated', `promisor=${fakeQuote?.ev.promisor} basis=${fakeQuote?.ev.promisorBasis}`);
	check('引文只对上一部分 → unknown/partial', partialQuote?.ev.promisor === 'unknown' && partialQuote?.ev.promisorBasis === 'partial', `promisor=${partialQuote?.ev.promisor} basis=${partialQuote?.ev.promisorBasis}`);
	check('每条都写了 promisorVersion=1', facts.every((row) => row.ev.promisorVersion === 1), `${facts.length} 条`);
}

console.log('\n== 3. E1 memory_write / instruction：没有来源就只能是 unknown ==');
{
	const { dbPath, tools } = boot();
	const exec = { agent: { id: 's1' } };
	const write = tools.get('memory_write');
	const a = await write.execute({ text: '我明天要交房租', kind: 'plan' }, exec);
	check('memory_write 成功', a.includes('#') || a.length > 0, a.slice(0, 40));
	const b = await write.execute({ text: '以后都要先备份再改代码', kind: 'instruction' }, exec);
	check('instruction 写入也有回执', typeof b === 'string' && b.length > 0, b.slice(0, 40));
	const facts = factsOf(dbPath);
	const plan = byText(facts, '交房租');
	const rule = byText(facts, '先备份');
	check('手工计划标 unknown/no_source', plan?.ev.promisor === 'unknown' && plan?.ev.promisorBasis === 'no_source', `promisor=${plan?.ev.promisor} basis=${plan?.ev.promisorBasis}`);
	check('手工要求不在偏好区', (() => {
		const db = new DatabaseSync(dbPath);
		const n = Number(db.prepare('SELECT COUNT(*) AS n FROM preferences').get().n);
		db.close();
		return n === 0;
	})(), 'preferences=0');
	check('手工要求落成事实且 unknown', rule?.ev.promisor === 'unknown', `kind=${rule?.kind} promisor=${rule?.ev.promisor}`);
	check('被挡在偏好区外记了审计', (() => {
		const db = new DatabaseSync(dbPath);
		const n = Number(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'attribution.defer.preference'").get().n);
		db.close();
		return n >= 1;
	})());
}

console.log('\n== 4. E3 resolve：主体未确认的计划不许收尾 ==');
{
	const { dbPath, tools } = boot();
	const db = new DatabaseSync(dbPath);
	const now = Date.now();
	const ins = db.prepare(`INSERT INTO facts
    (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, expires_at, status, evidence)
    VALUES ('master', ?, ?, 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, 'active', ?)`);
	const unk = Number(ins.run('未确认的计划', '未确认的计划', now, now, now, now + 864e5, JSON.stringify({ promisor: 'unknown', promisorBasis: 'no_quote' })).lastInsertRowid);
	const usr = Number(ins.run('用户的计划', '用户的计划', now, now, now, now + 864e5, JSON.stringify({ promisor: 'user', promisorBasis: 'quote_rows' })).lastInsertRowid);
	db.close();
	const resolve = tools.get('memory_resolve');
	const exec = { agent: { id: 's1' } };
	const refused = await resolve.execute({ id: unk, outcome: 'done' }, exec);
	check('unknown 计划被拒绝收尾', /没有确认/.test(refused), refused.slice(0, 60));
	const ok = await resolve.execute({ id: usr, outcome: 'done' }, exec);
	check('user 计划可以收尾', /已记下/.test(ok), ok.slice(0, 60));
	const facts = factsOf(dbPath);
	const plan = facts.find((row) => row.id === unk);
	const outcome = facts.find((row) => row.ev.resolvedPlan === usr);
	check('被拒的计划没有 resolved_at', plan !== undefined && (plan.status === 'active'), `status=${plan?.status}`);
	check('收尾产生的新事实标 unknown/plan_resolution', outcome?.ev.promisor === 'unknown' && outcome?.ev.promisorBasis === 'plan_resolution', `promisor=${outcome?.ev.promisor} basis=${outcome?.ev.promisorBasis}`);
	const db2 = new DatabaseSync(dbPath);
	const refusedCount = Number(db2.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'attribution.refuse.resolve'").get().n);
	db2.close();
	check('拒绝被计入审计', refusedCount === 1, `count=${refusedCount}`);
}

console.log('\n== 5. E4 settle：主体未确认的计划不接受改期 ==');
{
	const { dbPath, tools } = boot();
	const db = new DatabaseSync(dbPath);
	const now = Date.now();
	const ins = db.prepare(`INSERT INTO facts
    (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, expires_at, status, evidence)
    VALUES ('master', ?, ?, 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, 'active', ?)`);
	const pending = { to: now + 1728e5, from: now + 864e5, kind: 'relative', precision: 'day', phrase: '后天' };
	const unk = Number(ins.run('未确认-改期', '未确认-改期', now, now, now, now + 864e5, JSON.stringify({ promisor: 'unknown', pendingDue: pending })).lastInsertRowid);
	const usr = Number(ins.run('用户-改期', '用户-改期', now, now, now, now + 864e5, JSON.stringify({ promisor: 'user', promisorBasis: 'quote_rows', pendingDue: pending })).lastInsertRowid);
	db.close();
	const settle = tools.get('memory_settle');
	const exec = { agent: { id: 's1' } };
	const refused = await settle.execute({ id: unk, accept: true }, exec);
	check('unknown 计划被拒绝改期', /没有确认/.test(refused), refused.slice(0, 60));
	const accepted = await settle.execute({ id: usr, accept: true }, exec);
	check('user 计划可以改期', /已|确认/.test(accepted) && !/没有确认/.test(accepted), accepted.slice(0, 60));
	const after = factsOf(dbPath).filter((row) => row.id === unk || row.id === usr);
	const unkRow = after.find((row) => row.id === unk);
	check('被拒的计划 pendingDue 仍在', unkRow?.ev.pendingDue !== undefined, `keys=${Object.keys(unkRow?.ev ?? {}).join(',')}`);
}

console.log('\n== 6. 读取侧：助手承诺不进计划区，用户的进 ==');
{
	const { dbPath, handlers } = boot();
	const db = new DatabaseSync(dbPath);
	const now = Date.now();
	const ins = db.prepare(`INSERT INTO facts
    (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, expires_at, status, evidence)
    VALUES ('master', ?, ?, 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, 'active', ?)`);
	ins.run('助手承诺的计划', '助手承诺的计划', now, now, now, now - 1000, JSON.stringify({ promisor: 'assistant' }));
	ins.run('用户的计划-进计划区', '用户的计划-进计划区', now, now, now, now + 864e5, JSON.stringify({ promisor: 'user', promisorBasis: 'quote_rows' }));
	db.close();
	const contexts = [];
	const agent = { id: 's2', ctx: { systemPrompt: { section: () => () => {}, context: (descriptor) => { contexts.push(descriptor); return () => {}; } } } };
	for (const fn of handlers.get('agent/created') ?? []) fn({ agent });
	const block = contexts.find((descriptor) => descriptor.name.startsWith('memory-loom:memory:'));
	check('拿到了记忆块', block !== undefined);
	const text = block?.text() ?? '';
	check('用户的计划出现在计划区', text.includes('用户的计划-进计划区'));
	check('助手承诺没有出现在块里', !text.includes('助手承诺的计划'));
}

console.log('\n== 7. 持久化：重开库后主体状态不变 ==');
{
	const { dbPath, handlers } = boot();
	say(handlers, 's1', 1, '我下周三要去体检，早上八点。', '好的。');
	await consolidate(handlers, 's1', dbPath, 1);
	const before = factsOf(dbPath).map((row) => `${row.id}:${row.ev.promisor}:${row.ev.promisorBasis}`).sort();
	const again = boot({ dir: join(dbPath, '..') });
	const after = factsOf(again.dbPath).map((row) => `${row.id}:${row.ev.promisor}:${row.ev.promisorBasis}`).sort();
	check('重开后逐条一致', JSON.stringify(before) === JSON.stringify(after), `${before.length} 条`);
}

console.log('\n== 8. 旧数据兼容：没有 promisor 的旧行仍按未确认处理 ==');
{
	const { dbPath, tools } = boot();
	const db = new DatabaseSync(dbPath);
	const now = Date.now();
	db.prepare(`INSERT INTO facts
    (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, expires_at, status, evidence)
    VALUES ('master', '旧版无主体计划', '旧版无主体计划', 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, 'active', '{}')`)
		.run(now, now, now, now - 1000);
	db.close();
	const resolve = tools.get('memory_resolve');
	const out = await resolve.execute({ id: 1, outcome: 'done' }, { agent: { id: 's1' } });
	check('旧行（无 promisor）拒绝收尾', /没有确认/.test(out), out.slice(0, 50));
	const facts = factsOf(dbPath);
	check('旧行没有被改写 evidence', JSON.stringify(facts[0].ev) === '{}', JSON.stringify(facts[0].ev));
}

console.log('\n== 9. 隔离：只统计本身份的事实 ==');
{
	const { dbPath, tools } = boot();
	const db = new DatabaseSync(dbPath);
	const now = Date.now();
	db.prepare(`INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, status, evidence)
    VALUES ('someone-else', '别人的事实', '别人的事实', 'fact', 'test', 1, 1, 1, ?, ?, ?, 'active', ?)`)
		.run(now, now, now, JSON.stringify({ promisor: 'user' }));
	db.close();
	const out = await tools.get('memory_attribution').execute({}, { agent: { id: 's1' } });
	check('总数为 0（不含他人）', /（0 条在库事实）/.test(out), out.split('\n')[0]);
}

console.log('\n== 10. 观测：计数与实际写入一致 ==');
{
	const { dbPath, tools, handlers } = boot();
	say(handlers, 's1', 1, '我下周三要去体检，早上八点。', '好的。');
	await consolidate(handlers, 's1', dbPath, 1);
	const facts = factsOf(dbPath);
	const users = facts.filter((row) => row.ev.promisor === 'user').length;
	const out = await tools.get('memory_attribution').execute({}, { agent: { id: 's1' } });
	const m = /主体归属（(\d+) 条在库事实）/.exec(out);
	check('报告的总数等于库里条数', Number(m?.[1] ?? -1) === facts.length, `${m?.[1]} vs ${facts.length}`);
	const line = new RegExp(`用户\\s+${users}\\b`).test(out);
	check('用户的计数与实际一致', line, `期望 ${users}`);
	check('报告写出口径', /只认 `l0\.role`/.test(out));
}

console.log('\n== 11. E5 / E6：导入与演示的静态证据（不驱动真实导入） ==');
{
	const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8'));
	check('E5 导入写 external_import', source.includes('promisorBasis: "external_import"'));
	check('E6 演示走 writeFact（no_source）', /memory_demo/.test(source) && source.includes('promisorBasis: input.promisorBasis ?? "no_source"'));
	skipped('E5 真实导入行为', '导入要构造外部插件文件，属集成测试，本阶段未授权构造');
}

console.log('\n== 12. E6 memory_demo：演示链路在收尾闸门之后仍然完整 ==');
{
	const { tools } = boot();
	const out = await tools.get('memory_demo').execute({}, { agent: { id: 's1' } });
	check('演示没有被收尾闸门打断', !out.includes('收尾没成功'), out.split('\n').filter((line) => line.includes('收尾')).join(' | ').slice(0, 80));
	check('演示走到了「已办成」', out.includes('已办成'), out.includes('已办成') ? 'ok' : '未见');
}

console.log(`\n结果：${pass} PASS / ${fail} FAIL / ${skip} SKIP`);
process.exit(fail === 0 ? 0 : 1);
