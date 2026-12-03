/**
 * D1-F3-R2：模型抽取路径的 `impression` 写入闸门。
 *
 * 全部走产品公开入口：`apply()` 装插件 → `session/event` 灌真实轮次 →
 * `agent/turn-stopping` 触发整合 → 读库 / 渲染记忆块 / 重载后再渲染。
 * 没有一处直接调 `impressionGrounding` 或往 `impressions` 表里塞行。
 *
 *   §1 助手建议被写成「用户希望」→ 拒收（本轮的核心场景）
 *   §2 用户原话支撑 → 写入、渲染、审计
 *   §3 旧格式（裸字符串，无引文）→ 拒收 `no_quote`
 *   §4 引文落不到任何行 → 拒收 `unlocated`
 *   §5 同一句两边都说过 → 拒收 `mixed`
 *   §6 拒收后规则路径仍能补一条（正向对照）
 *   §7 已有印象不因拒收被删、被改写
 *   §8 引文带「用户：」标签仍能定位（复用 R4）
 *   §9 持久化重载后仍在，且仍渲染
 *   §10 负向：把 unknown 包装成 user 的写法必须失败
 *
 *   node test/d1f3r2-impression.mjs
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { Config, apply } = await import(new URL('../lib/index.js', import.meta.url));

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
	if (ok) {
		pass++;
		console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
	} else {
		fail++;
		console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
	}
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ── 宿主桩 ─────────────────────────────────────────────────────── */

function boot({ llm, dir, batch = 1 } = {}) {
	const workdir = dir ?? mkdtempSync(join(tmpdir(), 'd1f3r2-'));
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
		get: (key) => (key === 'llm' ? llm : undefined)
	};
	const config = Config({ path: dbPath });
	config.consolidation.triggerTokens = 0;
	config.consolidation.idleMinutes = 0;
	config.consolidation.maxRunSeconds = 60;
	config.consolidation.itemTimeoutSeconds = 10;
	config.consolidation.batchSize = batch;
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
	if (assistantText) fire(handlers, sessionId, 'assistant/message', { turn, message: { content: [{ type: 'text', text: assistantText }] } }, at + 1);
}
/** 触发整合并等到没有未整合的 l0。 */
async function settle(handlers, sessionId, dbPath, budgetMs = 20000) {
	const agent = { id: sessionId, ctx: { systemPrompt: { section: () => () => {}, context: () => () => {} } } };
	for (const fn of handlers.get('agent/turn-stopping') ?? []) fn({ agent });
	const db = new DatabaseSync(dbPath);
	const t0 = Date.now();
	while (Date.now() - t0 < budgetMs) {
		const pending = Number(db.prepare('SELECT COUNT(*) AS n FROM l0 WHERE consolidated = 0').get().n);
		if (pending === 0) break;
		await sleep(80);
	}
	await sleep(300);
	db.close();
}
function impressionOf(dbPath) {
	const db = new DatabaseSync(dbPath);
	const row = db.prepare('SELECT text, confidence, observations FROM impressions').get();
	db.close();
	return row;
}
function factsOf(dbPath) {
	const db = new DatabaseSync(dbPath);
	const rows = db.prepare('SELECT id, text, kind, evidence FROM facts ORDER BY id').all();
	db.close();
	return rows.map((row) => {
		let ev = {};
		try {
			ev = JSON.parse(row.evidence ?? '{}');
		} catch {
			ev = { __broken: true };
		}
		return { ...row, ev };
	});
}
function auditOf(dbPath, action) {
	const db = new DatabaseSync(dbPath);
	const rows = db.prepare('SELECT action, detail FROM audit ORDER BY id').all();
	db.close();
	return rows.filter((row) => row.action === action).map((row) => {
		try {
			return JSON.parse(row.detail ?? '{}');
		} catch {
			return {};
		}
	});
}
/** 渲染一次记忆块（新会话，走 agent/created）。 */
function blockOf(handlers, sessionId = 'reader') {
	let captured = '';
	const agent = {
		id: sessionId,
		ctx: {
			systemPrompt: {
				section: () => () => {},
				context: (descriptor) => {
					if (descriptor.name.startsWith('memory-loom:memory:')) captured = descriptor.text();
					return () => {};
				}
			}
		}
	};
	for (const fn of handlers.get('agent/created') ?? []) fn({ agent });
	return captured;
}
function section(text, title) {
	const lines = String(text).split('\n');
	const start = lines.findIndex((line) => line.includes(`【${title}】`));
	if (start < 0) return '';
	const out = [];
	for (let index = start + 1; index < lines.length; index++) {
		if (/^【/u.test(lines[index])) break;
		out.push(lines[index]);
	}
	return out.join('\n');
}
const SEC_IMPRESSION = '我对你的印象';

/* ── 假 llm ─────────────────────────────────────────────────────── */

const iterOf = (text) => (async function* stream() {
	yield { type: 'text-delta', text };
	yield { type: 'finish', reason: { kind: 'stop' } };
})();
/** `impression` 原样放进 JSON：可以是对象、字符串或 null，正好覆盖三种输入。 */
const extractionJson = (facts, impression = null) => JSON.stringify({
	seg: 1,
	title: '印象闸门测试',
	summary: '一段用于印象闸门测试的对话',
	emotion: { valence: 0, arousal: 0, salience: 0.5 },
	impression,
	diary: null,
	facts
});
function fakeLlmSeq(extractions) {
	let index = 0;
	return {
		listProviders: () => [{ id: 'fake-provider' }],
		async listModels() {
			return [{ id: 'fake-model' }];
		},
		stream(request) {
			const prompt = String(request?.messages?.[0]?.content?.[0]?.text ?? '');
			if (!prompt.includes('"facts"')) return iterOf('{"results":[]}');
			const text = extractions[Math.min(index, extractions.length - 1)];
			index++;
			return iterOf(text);
		}
	};
}
const cand = (text, kind, quote, ttl = null) => ({ text, kind, ttl, confidence: 0.9, quote, subject: '', attr: '', value: null, aliases: [] });

/* ══ §1 助手建议被写成「用户希望」═══════════════════════════════ */
console.log('\n== 1. 助手说完建议，印象写成「用户希望」→ 拒收 ==');
{
	// 唯一说过「每周五备份」的是助手那一行；印象却把主体换成了用户。
	const llm = fakeLlmSeq([extractionJson([], {
		text: '用户希望每周五晚上做一次完整备份',
		quote: '建议你每周五晚上做一次完整备份'
	})]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '嗯。', '我建议你每周五晚上做一次完整备份。');
	await settle(handlers, 's1', dbPath);
	const impression = impressionOf(dbPath);
	check('印象没有落库', impression === undefined, impression === undefined ? '无画像' : String(impression.text));
	const refused = auditOf(dbPath, 'impression.refuse');
	check('留了拒收审计', refused.length === 1, JSON.stringify(refused.at(0) ?? null).slice(0, 120));
	check('审计写明落在助手行', refused.at(0)?.promisor === 'assistant' && refused.at(0)?.promisorBasis === 'assistant', `${refused.at(0)?.promisor}/${refused.at(0)?.promisorBasis}`);
	const text = blockOf(handlers);
	check('记忆块里没有这句话', !text.includes('每周五晚上'), JSON.stringify(section(text, SEC_IMPRESSION)).slice(0, 80));
	check('没有【我对你的印象】这一节', section(text, SEC_IMPRESSION) === '', JSON.stringify(section(text, SEC_IMPRESSION)));
}

/* ══ §2 用户原话支撑 ═════════════════════════════════════════════ */
console.log('\n== 2. 用户自己说过 → 写入、渲染、可审计 ==');
{
	const llm = fakeLlmSeq([extractionJson(
		[cand('用户喜欢简洁的排版', 'preference', '我喜欢简洁的排版')],
		{ text: '用户喜欢简洁的排版', quote: '我喜欢简洁的排版' }
	)]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我喜欢简洁的排版，越少越好。', '好，记住了。');
	await settle(handlers, 's1', dbPath);
	const impression = impressionOf(dbPath);
	check('印象落库', String(impression?.text ?? '') === '用户喜欢简洁的排版', String(impression?.text ?? '（无）'));
	const wrote = auditOf(dbPath, 'impression.write');
	check('审计写明主体是用户', wrote.at(0)?.promisor === 'user' && wrote.at(0)?.promisorBasis === 'user', `${wrote.at(0)?.promisor}/${wrote.at(0)?.promisorBasis}`);
	check('审计记了命中行', Array.isArray(wrote.at(0)?.promisorRows) && wrote.at(0).promisorRows.length === 1, JSON.stringify(wrote.at(0)?.promisorRows ?? []));
	check('没有拒收记录', auditOf(dbPath, 'impression.refuse').length === 0, '');
	const text = blockOf(handlers);
	check('渲染进【我对你的印象】', section(text, SEC_IMPRESSION).includes('喜欢简洁的排版'), JSON.stringify(section(text, SEC_IMPRESSION)).slice(0, 100));
}

/* ══ §3 旧格式裸字符串 ═══════════════════════════════════════════ */
console.log('\n== 3. 旧格式（裸字符串、没有引文）→ 拒收 no_quote ==');
{
	const llm = fakeLlmSeq([extractionJson([], '用户是一位注重效率的产品经理')]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我在做产品，快一点就行。', '明白。');
	await settle(handlers, 's1', dbPath);
	check('印象没有落库', impressionOf(dbPath) === undefined, String(impressionOf(dbPath)?.text ?? '（无）'));
	const refused = auditOf(dbPath, 'impression.refuse');
	check('拒收原因是没给引文', refused.at(0)?.promisorBasis === 'no_quote', String(refused.at(0)?.promisorBasis));
	check('原文仍留在审计里（没被丢掉）', String(refused.at(0)?.text ?? '').includes('产品经理'), String(refused.at(0)?.text ?? ''));
}

/* ══ §4 编造引文 ═════════════════════════════════════════════════ */
console.log('\n== 4. 引文在对话里根本不存在 → 拒收 unlocated ==');
{
	const llm = fakeLlmSeq([extractionJson([], {
		text: '用户最近压力很大',
		quote: '我最近压力特别大，天天睡不着'
	})]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '今天天气不错。', '是挺好的。');
	await settle(handlers, 's1', dbPath);
	check('印象没有落库', impressionOf(dbPath) === undefined, String(impressionOf(dbPath)?.text ?? '（无）'));
	check('拒收原因是定位失败', auditOf(dbPath, 'impression.refuse').at(0)?.promisorBasis === 'unlocated', String(auditOf(dbPath, 'impression.refuse').at(0)?.promisorBasis));
}

/* ══ §5 两边都说过 ═══════════════════════════════════════════════ */
console.log('\n== 5. 同一句用户说、助手也复述 → 拒收 mixed ==');
{
	const llm = fakeLlmSeq([extractionJson([], {
		text: '用户下周三要去体检',
		quote: '我下周三要去体检'
	})]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我下周三要去体检', '好，我下周三要去体检，记下了。');
	await settle(handlers, 's1', dbPath);
	const refused = auditOf(dbPath, 'impression.refuse');
	check('印象没有落库', impressionOf(dbPath) === undefined, String(impressionOf(dbPath)?.text ?? '（无）'));
	check('拒收原因是 mixed', refused.at(0)?.promisorBasis === 'mixed', String(refused.at(0)?.promisorBasis));
	check('命中了两行（不是首个命中）', (refused.at(0)?.promisorRows ?? []).length === 2, JSON.stringify(refused.at(0)?.promisorRows ?? []));
}

/* ══ §6 拒收后规则路径补位 ══════════════════════════════════════ */
console.log('\n== 6. 拒收之后，规则路径仍能给一条（正向对照）==');
{
	const llm = fakeLlmSeq([extractionJson(
		[cand('用户每周五晚上要备份一次', 'preference', '我每周五晚上要备份一次')],
		'用户是个谨慎的人'
	)]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我每周五晚上要备份一次，这是规矩。', '好。');
	await settle(handlers, 's1', dbPath);
	check('模型那句被拒', auditOf(dbPath, 'impression.refuse').length === 1, JSON.stringify(auditOf(dbPath, 'impression.refuse').at(0)?.promisorBasis));
	const impression = impressionOf(dbPath);
	check('规则路径补出了印象', String(impression?.text ?? '').includes('备份'), String(impression?.text ?? '（无）'));
	check('补出来的不是模型那句', !String(impression?.text ?? '').includes('谨慎'), String(impression?.text ?? '（无）'));
	const facts = factsOf(dbPath).filter((row) => String(row.text).includes('备份'));
	check('依据是主体已确认的偏好', facts.some((row) => row.ev.promisor === 'user'), facts.map((row) => `${row.kind}/${row.ev.promisor}`).join(','));
}

/* ══ §7 已有印象不被拒收改写 ═══════════════════════════════════ */
console.log('\n== 7. 已有印象不因拒收被删、被改写 ==');
{
	const llm = fakeLlmSeq([
		extractionJson([], { text: '用户喜欢简洁的排版', quote: '我喜欢简洁的排版' }),
		extractionJson([], { text: '用户希望每周五做一次完整备份', quote: '建议你每周五晚上做一次完整备份' })
	]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我喜欢简洁的排版。', '好。');
	await settle(handlers, 's1', dbPath);
	const first = impressionOf(dbPath);
	check('第一轮写入', String(first?.text ?? '') === '用户喜欢简洁的排版', String(first?.text ?? '（无）'));
	say(handlers, 's1', 2, '嗯。', '我建议你每周五晚上做一次完整备份。', Date.now() + 3000);
	await settle(handlers, 's1', dbPath);
	const second = impressionOf(dbPath);
	check('第二轮拒收，没有覆盖', String(second?.text ?? '') === '用户喜欢简洁的排版', String(second?.text ?? '（无）'));
	check('拒收记了一次', auditOf(dbPath, 'impression.refuse').length === 1, '');
	check('写入也只记了一次', auditOf(dbPath, 'impression.write').length === 1, '');
}

/* ══ §8 引文带角色标签 ═══════════════════════════════════════════ */
console.log('\n== 8. 引文带「用户：」标签仍能定位 ==');
{
	const llm = fakeLlmSeq([extractionJson([], {
		text: '用户喜欢简洁的排版',
		quote: '用户：我喜欢简洁的排版'
	})]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我喜欢简洁的排版。', '好。');
	await settle(handlers, 's1', dbPath);
	const wrote = auditOf(dbPath, 'impression.write');
	check('标签不影响判定', wrote.length === 1 && wrote.at(0)?.promisor === 'user', `${wrote.at(0)?.promisor ?? '-'}/${wrote.at(0)?.promisorBasis ?? '-'}`);
	check('标签不计入覆盖度', wrote.at(0)?.promisorCoverage === 1, String(wrote.at(0)?.promisorCoverage));
}

/* ══ §9 持久化重载 ═══════════════════════════════════════════════ */
console.log('\n== 9. 重载后仍在，仍渲染 ==');
{
	const llm = fakeLlmSeq([extractionJson([], { text: '用户喜欢简洁的排版', quote: '我喜欢简洁的排版' })]);
	const first = boot({ llm });
	say(first.handlers, 's1', 1, '我喜欢简洁的排版。', '好。');
	await settle(first.handlers, 's1', first.dbPath);
	const second = boot({ dir: first.dir });
	const reloaded = impressionOf(first.dbPath);
	check('库里还在', String(reloaded?.text ?? '') === '用户喜欢简洁的排版', String(reloaded?.text ?? '（无）'));
	const text = blockOf(second.handlers);
	check('重载后仍渲染', section(text, SEC_IMPRESSION).includes('喜欢简洁的排版'), JSON.stringify(section(text, SEC_IMPRESSION)).slice(0, 80));
}

/* ══ §10 负向：不得把 unknown 包装成 user ═══════════════════════ */
console.log('\n== 10. 把 unknown 包装成 user 的写法必须失败 ==');
{
	// 引文是助手那行的复述，印象文本却写成「用户」。文本说什么不算数。
	const llm = fakeLlmSeq([extractionJson([], {
		text: '用户每周五都要做一次完整备份',
		quote: '你每周五晚上备份一次，我记住了'
	})]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '嗯。', '你每周五晚上备份一次，我记住了。');
	await settle(handlers, 's1', dbPath);
	check('没有写成', impressionOf(dbPath) === undefined, String(impressionOf(dbPath)?.text ?? '（无）'));
	const wrote = auditOf(dbPath, 'impression.write');
	check('没有一条写成用户', wrote.length === 0, JSON.stringify(wrote.at(0) ?? null).slice(0, 80));
	check('拒收原因是助手行', auditOf(dbPath, 'impression.refuse').at(0)?.promisor === 'assistant', String(auditOf(dbPath, 'impression.refuse').at(0)?.promisor));
}

/* ══ §11 按形状写了但 quote 空着 ═════════════════════════════════ */
console.log('\n== 11. 按新形状写、但 quote 是空串 → 拒收 no_quote ==');
{
	const llm = fakeLlmSeq([extractionJson([], { text: '用户最近在学做咖啡', quote: '' })]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '最近在学做咖啡。', '听起来不错。');
	await settle(handlers, 's1', dbPath);
	check('印象没有落库', impressionOf(dbPath) === undefined, String(impressionOf(dbPath)?.text ?? '（无）'));
	const refused = auditOf(dbPath, 'impression.refuse');
	check('拒收原因是没给引文', refused.at(0)?.promisorBasis === 'no_quote', String(refused.at(0)?.promisorBasis));
	check('审计里 quote 记成 null（不是空串）', refused.at(0)?.quote === null, JSON.stringify(refused.at(0)?.quote));
}

/* ══ §12 稳定信息（kind=fact）也要能进印象区 ═══════════════════ */
console.log('\n== 12. 用户说的稳定信息（不是偏好）同样能进 ==');
{
	// 「偏好」和「稳定信息」是两回事：职业、住处这类是 fact，不是 preference。
	// 闸门只看引文落谁的行，不看 kind，所以这条也该通过。
	const llm = fakeLlmSeq([extractionJson(
		[cand('用户在杭州做后端开发', 'fact', '我在杭州做后端开发')],
		{ text: '用户在杭州做后端开发', quote: '我在杭州做后端开发' }
	)]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我在杭州做后端开发，最近在弄存储。', '明白。');
	await settle(handlers, 's1', dbPath);
	const impression = impressionOf(dbPath);
	check('稳定信息也写进去了', String(impression?.text ?? '').includes('杭州'), String(impression?.text ?? '（无）'));
	check('审计写的是用户', auditOf(dbPath, 'impression.write').at(0)?.promisor === 'user', String(auditOf(dbPath, 'impression.write').at(0)?.promisor));
	check('渲染可见', section(blockOf(handlers), SEC_IMPRESSION).includes('杭州'), '');
}

/* ══ §13 批量抽取入口 ═══════════════════════════════════════════ */
console.log('\n== 13. 批量抽取（batch=2）走同一道闸门 ==');
{
	// 批量路径与单段路径是两条 prompt、同一个解析器、同一个写入口。这里验的是
	// 「模型一次回两段时，闸门照样逐段起作用」，不是另一套规则。
	const line = (seg, facts, impression) => JSON.stringify({
		seg, title: `第${seg}段`, summary: 's',
		emotion: { valence: 0, arousal: 0, salience: 0.5 },
		impression, diary: null, facts
	});
	const llm = {
		listProviders: () => [{ id: 'fake-provider' }],
		async listModels() {
			return [{ id: 'fake-model' }];
		},
		stream(request) {
			const prompt = String(request?.messages?.[0]?.content?.[0]?.text ?? '');
			if (!prompt.includes('"facts"')) return iterOf('{"results":[]}');
			return iterOf([
				line(1, [], { text: '用户希望每周五做一次完整备份', quote: '建议你每周五晚上做一次完整备份' }),
				line(2, [], { text: '用户喜欢简洁的排版', quote: '我喜欢简洁的排版' })
			].join('\n'));
		}
	};
	const { dbPath, handlers } = boot({ llm, batch: 2 });
	say(handlers, 's1', 1, '嗯。', '我建议你每周五晚上做一次完整备份。');
	// 3 小时，超过 segmentation.gapMinutes（30）⇒ 两段；batchSize=2 ⇒ 一次批量调用。
	say(handlers, 's1', 2, '我喜欢简洁的排版。', '好。', Date.now() + 3 * 3600 * 1000);
	await settle(handlers, 's1', dbPath);
	const impression = impressionOf(dbPath);
	check('批量里被拒的那段没写成', !String(impression?.text ?? '').includes('备份'), String(impression?.text ?? '（无）'));
	check('批量里有证据的那段写成了', String(impression?.text ?? '').includes('简洁的排版'), String(impression?.text ?? '（无）'));
	const refused = auditOf(dbPath, 'impression.refuse');
	check('拒收来自助手行', refused.at(0)?.promisorBasis === 'assistant', String(refused.at(0)?.promisorBasis));
	check('只拒了一条、写了一条', refused.length === 1 && auditOf(dbPath, 'impression.write').length === 1, `拒 ${refused.length} / 写 ${auditOf(dbPath, 'impression.write').length}`);
}

console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);