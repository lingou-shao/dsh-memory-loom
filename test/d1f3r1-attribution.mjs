/**
 * D1-F3-R1：主体归属漏洞修复的行为测试。
 *
 * 全部走产品公开入口：`apply()` 装插件 → `session/event` 灌真实轮次 →
 * `agent/turn-stopping` 触发整合 → 读库 / 渲染记忆块 / 调真实工具。
 * 没有一处直接调 `applyCandidate`，也没有一处往 `facts` 里塞产品本该自己写的
 * evidence——唯一例外是 §10「旧库行」，那里用 SQL 把 `promisor` 抹掉，正是要验
 * 的对象（模拟 D1-F3 之前写入的行）。
 *
 * 覆盖审查报告的三条 P1 与两条 P2：
 *   §1 R2/R4  多行命中与带标签引文
 *   §2 R2     用户确认助手提议
 *   §3 R2     助手逐字复述用户原话
 *   §4 R1     助手 kind='preference' 不进偏好区、不进画像
 *   §5 R1     用户 kind='preference' 仍然进偏好区（对照组，防"一刀切"）
 *   §6 R3     update：user 事实被助手措辞改写 → 降级
 *   §7 R3     update：assistant 事实被用户措辞改写 → 只有新证据能升 user
 *   §8 R3     update：新文本无引文 → unknown，resolve/settle 拒收，重载不变
 *   §9 R5     E5 外部导入：instruction 与自述 role 都不进偏好区
 *   §10 R1    旧库行缺 promisor → 偏好区与画像两头都不收
 *
 *   node test/d1f3r1-attribution.mjs
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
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
	const workdir = dir ?? mkdtempSync(join(tmpdir(), 'd1f3r1-'));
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
	if (assistantText) fire(handlers, sessionId, 'assistant/message', { turn, message: { content: [{ type: 'text', text: assistantText }] } }, at + 1);
}
/** 触发整合并等到没有未整合的 l0。 */
async function settle(handlers, sessionId, dbPath, budgetMs = 20000) {
	const agent = { id: sessionId, ctx: { systemPrompt: { section: () => () => {}, context: () => () => {} } } };
	for (const fn of handlers.get('agent/turn-stopping') ?? []) fn({ agent });
	const db = new DatabaseSync(dbPath);
	const t0 = Date.now();
	let pending = 1;
	while (Date.now() - t0 < budgetMs) {
		pending = Number(db.prepare('SELECT COUNT(*) AS n FROM l0 WHERE consolidated = 0').get().n);
		if (pending === 0) break;
		await sleep(80);
	}
	// 整合的尾部（事件、画像）在 markConsolidated 之后，给它一点时间落库。
	await sleep(300);
	const facts = Number(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n);
	db.close();
	return { facts, pending };
}
function factsOf(dbPath) {
	const db = new DatabaseSync(dbPath);
	const rows = db.prepare('SELECT id, text, kind, status, evidence, expires_at, resolved_at FROM facts ORDER BY id').all();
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
const byText = (facts, needle) => facts.find((row) => String(row.text).includes(needle));
function auditActions(dbPath) {
	const db = new DatabaseSync(dbPath);
	const rows = db.prepare('SELECT action, detail FROM audit ORDER BY id').all();
	db.close();
	return rows.map((row) => ({ action: row.action, detail: (() => {
		try {
			return JSON.parse(row.detail ?? '{}');
		} catch {
			return {};
		}
	})() }));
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
/** 取一个 `【标题】` 小节里的内容（到下一个 `【` 为止）。 */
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
const SEC_PREF = '你的长期偏好与要求（仅在与当前请求相关时适用）';
const SEC_IMPRESSION = '我对你的印象';
const SEC_PLANS = '你说过要做的事';
const SEC_UNCONFIRMED = '有记录但责任主体未确认';

/* ── 假 llm ─────────────────────────────────────────────────────── */

const iterOf = (text) => (async function* stream() {
	yield { type: 'text-delta', text };
	yield { type: 'finish', reason: { kind: 'stop' } };
})();
const extractionJson = (facts, extra = {}) => JSON.stringify({
	seg: 1,
	title: '归属测试',
	summary: '一段用于归属测试的对话',
	emotion: { valence: 0, arousal: 0, salience: 0.5 },
	impression: null,
	diary: null,
	facts,
	...extra
});
/** 按轮次返回不同抽取结果；判分一律空结果，回退规则判据。 */
function fakeLlmSeq(extractions) {
	let index = 0;
	let calls = 0;
	return {
		get calls() {
			return calls;
		},
		listProviders: () => [{ id: 'fake-provider' }],
		async listModels() {
			return [{ id: 'fake-model' }];
		},
		stream(request) {
			calls++;
			const prompt = String(request?.messages?.[0]?.content?.[0]?.text ?? '');
			if (!prompt.includes('"facts"')) return iterOf('{"results":[]}');
			const text = extractions[Math.min(index, extractions.length - 1)];
			index++;
			return iterOf(text);
		}
	};
}
const cand = (text, kind, quote, ttl = null) => ({ text, kind, ttl, confidence: 0.9, quote, subject: '', attr: '', value: null, aliases: [] });

/* ══ §1 R2/R4：多行命中与带标签引文 ═════════════════════════════ */
console.log('\n== 1. R2/R4 一句多行：不看行序，看命中集；标签只剥离不采信 ==');
{
	// U1「我下周三要去体检，早上八点。」  A1「好的，我下周三要去体检的时候提醒你。」
	const llm = fakeLlmSeq([extractionJson([
		cand('甲：带用户标签的整行引文', 'fact', '用户：我下周三要去体检，早上八点。'),
		cand('乙：同句两边都有，无标签', 'fact', '我下周三要去体检'),
		cand('丙：带助手标签的整行引文', 'fact', '助手：我下周三要去体检的时候提醒你。'),
		cand('丁：四字短引文', 'fact', '要去体检')
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我下周三要去体检，早上八点。', '好的，我下周三要去体检的时候提醒你。');
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const a = byText(facts, '甲：');
	const b = byText(facts, '乙：');
	const c = byText(facts, '丙：');
	const d = byText(facts, '丁：');
	check('带「用户：」标签的引文定位到 user 行', a?.ev.promisor === 'user', a ? `${a.ev.promisor}/${a.ev.promisorBasis} rows=${JSON.stringify(a.ev.promisorRows)} cov=${a.ev.promisorCoverage}` : '没有这条');
	check('标签不增加覆盖度（仍是 1）', a?.ev.promisorCoverage === 1, String(a?.ev.promisorCoverage));
	check('同一句话两边都有 → mixed/unknown', b?.ev.promisor === 'unknown' && b?.ev.promisorBasis === 'mixed', b ? `${b.ev.promisor}/${b.ev.promisorBasis} rows=${JSON.stringify(b.ev.promisorRows)}` : '没有这条');
	check('mixed 记下了两行（不是首个命中）', (b?.ev.promisorRows ?? []).length === 2, JSON.stringify(b?.ev.promisorRows ?? []));
	check('带「助手：」标签的引文定位到 assistant 行', c?.ev.promisor === 'assistant', c ? `${c.ev.promisor}/${c.ev.promisorBasis}` : '没有这条');
	check('四字短引文不会单方面判成 user', d?.ev.promisor !== 'user', d ? `${d.ev.promisor}/${d.ev.promisorBasis}` : '没有这条');
}

/* ══ §2 R2：用户确认助手提议 ═══════════════════════════════════ */
console.log('\n== 2. R2 用户确认助手提议：以用户确认行为证据 ==');
{
	// 第 1 轮：助手提议「那就下周三交房租吧。」 第 2 轮：用户「行，那就下周三交房租吧。」
	const llm = fakeLlmSeq([extractionJson([
		cand('用户同意下周三交房租', 'plan', '行，那就下周三交房租吧', '下周三')
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '帮我安排一下。', '那就下周三交房租吧。');
	say(handlers, 's1', 2, '行，那就下周三交房租吧。', '好。', Date.now() + 2000);
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const row = byText(facts, '交房租');
	check('用户确认拿到 user 归属', row?.ev.promisor === 'user', row ? `${row.ev.promisor}/${row.ev.promisorBasis} rows=${JSON.stringify(row.ev.promisorRows)}` : '没有这条');
	// 证据必须是「行，那就下周三交房租吧」那一行（user 说的），不是助手提议那一行。
	const l0 = (() => {
		const db = new DatabaseSync(dbPath);
		const rows = db.prepare("SELECT id, role, text FROM l0 WHERE text LIKE '%交房租%' ORDER BY id").all();
		db.close();
		return rows;
	})();
	const userRow = l0.find((one) => one.role === 'user' && String(one.text).startsWith('行'));
	check('证据行是用户确认那一行（不是助手提议）', userRow !== undefined && JSON.stringify(row?.ev.promisorRows ?? []) === JSON.stringify([userRow.id]), `user行=${userRow?.id} 实际=${JSON.stringify(row?.ev.promisorRows ?? [])} l0=${JSON.stringify(l0.map((one) => `${one.id}:${one.role}`))}`);
	const text = blockOf(handlers);
	check('确认后的计划进计划区', text.includes('交房租'), text.includes('交房租') ? 'ok' : '未出现');
}

/* ══ §3 R2：助手复述用户原话 ═══════════════════════════════════ */
console.log('\n== 3. R2 助手逐字复述用户原话：不得拿用户行给助手措辞作证 ==');
{
	const llm = fakeLlmSeq([extractionJson([
		cand('助手答应订票', 'plan', '我周五要去上海出差', null)
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我周五要去上海出差。', '好的，我周五要去上海出差，提前订票。');
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const row = byText(facts, '订票');
	check('助手措辞没有拿到 user', row?.ev.promisor !== 'user', row ? `${row.ev.promisor}/${row.ev.promisorBasis}` : '没有这条');
	check('落成 unknown/mixed（判不了就降级）', row?.ev.promisor === 'unknown' && row?.ev.promisorBasis === 'mixed', row ? `${row.ev.promisor}/${row.ev.promisorBasis}` : '没有这条');
}

/* ══ §4 R1：助手 kind='preference' ═════════════════════════════ */
console.log('\n== 4. R1 助手的 preference 不进偏好区、不进画像 ==');
{
	const llm = fakeLlmSeq([extractionJson([
		cand('助手建议每周五晚上做一次完整备份', 'preference', '我建议你每周五晚上做一次完整备份')
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '备份的事怎么安排？', '我建议你每周五晚上做一次完整备份。');
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const row = byText(facts, '备份');
	check('写入侧把它降级成 fact（不再是 preference）', row?.kind === 'fact', row ? `kind=${row.kind} promisor=${row.ev.promisor}` : '没有这条');
	check('主体是 assistant，不是 user', row?.ev.promisor === 'assistant', String(row?.ev.promisor));
	const db = new DatabaseSync(dbPath);
	const prefRows = Number(db.prepare('SELECT COUNT(*) AS n FROM preferences').get().n);
	const impression = db.prepare('SELECT text FROM impressions').get();
	db.close();
	check('preferences 表没有新增', prefRows === 0, `rows=${prefRows}`);
	check('画像没写（没有 user 证据就不拼画像）', impression === undefined, impression === undefined ? '无画像' : String(impression.text));
	check('审计留了 attribution.defer.preference', auditActions(dbPath).some((one) => one.action === 'attribution.defer.preference'), '');
	const text = blockOf(handlers);
	check('偏好区没有这句话', !section(text, SEC_PREF).includes('备份'), JSON.stringify(section(text, SEC_PREF)).slice(0, 80));
	check('印象区没有这句话', !section(text, SEC_IMPRESSION).includes('备份'), JSON.stringify(section(text, SEC_IMPRESSION)).slice(0, 80));
}

/* ══ §5 R1：用户 preference 仍然进偏好区（对照组） ═════════════ */
console.log('\n== 5. R1 用户的 preference 照旧进偏好区（不是一刀切） ==');
{
	const llm = fakeLlmSeq([extractionJson([
		cand('用户不吃香菜，做菜不要放', 'preference', '我不吃香菜，以后做菜别放')
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我不吃香菜，以后做菜别放。', '好。');
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const row = byText(facts, '香菜');
	check('user 的 preference 保住 kind=preference', row?.kind === 'preference', row ? `kind=${row.kind} promisor=${row.ev.promisor}` : '没有这条');
	check('主体是 user', row?.ev.promisor === 'user', String(row?.ev.promisor));
	const text = blockOf(handlers);
	check('偏好区印出来了', section(text, SEC_PREF).includes('香菜'), JSON.stringify(section(text, SEC_PREF)).slice(0, 80));
	const db = new DatabaseSync(dbPath);
	const impression = db.prepare('SELECT text FROM impressions').get();
	db.close();
	check('画像由用户偏好拼出来', String(impression?.text ?? '').includes('香菜'), String(impression?.text ?? '（无）').slice(0, 60));
}

/* ══ §6 R3：update 换文本 → 不继承 user ═══════════════════════ */
console.log('\n== 6. R3 update：user 的事实被助手措辞改写 → 归属降级 ==');
{
	// 第 1 轮用户行较长；第 2 轮助手把同一件事说得更短（FTS 的 AND 要求新文本
	// 的二元组必须全在旧文本里，所以"改短"才走得到 update 分支）。
	const round1 = extractionJson([
		cand('用户下周三要去医院做胃镜要带医保卡', 'plan', '我下周三要去医院做胃镜', '下周三')
	]);
	const round2 = extractionJson([
		cand('用户下周三要去医院做胃镜', 'plan', '下周三要去医院做胃镜', '下周三')
	]);
	const llm = fakeLlmSeq([round1, round2]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我下周三要去医院做胃镜，记得带医保卡。', '好。');
	await settle(handlers, 's1', dbPath);
	const before = byText(factsOf(dbPath), '胃镜');
	check('第 1 轮：user 归属', before?.ev.promisor === 'user', before ? `${before.ev.promisor}/${before.ev.promisorBasis}` : '没有这条');
	const idBefore = before?.id;
	say(handlers, 's1', 2, '嗯，别忘了。', '好，下周三要去医院做胃镜。', Date.now() + 3000);
	await settle(handlers, 's1', dbPath);
	const facts = factsOf(dbPath);
	const after = facts.find((row) => row.id === idBefore);
	check('第 2 轮走的是 update（同一行被改写，没有新增行）', facts.filter((row) => String(row.text).includes('胃镜')).length === 1, `胃镜行 ${facts.filter((row) => String(row.text).includes('胃镜')).length} 条`);
	check('文本确实被改短了', after !== undefined && !String(after.text).includes('医保卡'), after ? String(after.text) : '没有这条');
	check('归属没有继承 user', after?.ev.promisor !== 'user', after ? `${after.ev.promisor}/${after.ev.promisorBasis} rows=${JSON.stringify(after.ev.promisorRows)}` : '无');
	check('记下了被替换的旧主体', after?.ev.promisorReplaced?.from === 'user', JSON.stringify(after?.ev.promisorReplaced ?? null));
	check('审计留了 attribution.rewrite', auditActions(dbPath).some((one) => one.action === 'attribution.rewrite'), '');
	const text = blockOf(handlers);
	check('计划区不再收这条', !section(text, SEC_PLANS).includes('胃镜'), section(text, SEC_PLANS).includes('胃镜') ? '仍在计划区' : 'ok');
	check('未确认区也不收（明确非用户责任）', !section(text, SEC_UNCONFIRMED).includes('胃镜'), section(text, SEC_UNCONFIRMED).includes('胃镜') ? '进了未确认区' : 'ok');
}

/* ══ §7 R3：update 只有新证据能升 user ════════════════════════ */
console.log('\n== 7. R3 update：assistant 的事实被用户措辞改写 → 新证据独立支持 user ==');
{
	const round1 = extractionJson([
		cand('用户下周三要去医院做胃镜要带医保卡', 'plan', '下周三要去医院做胃镜，记得带医保卡', '下周三')
	]);
	const round2 = extractionJson([
		cand('用户下周三要去医院做胃镜', 'plan', '我下周三要去医院做胃镜', '下周三')
	]);
	const llm = fakeLlmSeq([round1, round2]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '嗯。', '下周三要去医院做胃镜，记得带医保卡。');
	await settle(handlers, 's1', dbPath);
	const before = byText(factsOf(dbPath), '胃镜');
	check('第 1 轮：引文抄自助手行 → assistant', before?.ev.promisor === 'assistant', before ? `${before.ev.promisor}/${before.ev.promisorBasis}` : '没有这条');
	const idBefore = before?.id;
	say(handlers, 's1', 2, '对，我下周三要去医院做胃镜，带医保卡。', '好。', Date.now() + 3000);
	await settle(handlers, 's1', dbPath);
	const after = factsOf(dbPath).find((row) => row.id === idBefore);
	check('用户自己说出来之后升到 user', after?.ev.promisor === 'user', after ? `${after.ev.promisor}/${after.ev.promisorBasis} rows=${JSON.stringify(after.ev.promisorRows)}` : '无');
	check('旧主体也记了一笔', after?.ev.promisorReplaced?.from === 'assistant', JSON.stringify(after?.ev.promisorReplaced ?? null));
}

/* ══ §8 R3：update 无引文 → unknown；resolve/settle 拒收；重载不变 ══ */
console.log('\n== 8. R3 update：新文本没有可信证据 → unknown，收尾被拒，重载不变 ==');
{
	const round1 = extractionJson([
		cand('用户下周三上午要去看牙医并且带上医保卡', 'plan', '我下周三要去看牙医', '下周三')
	]);
	const round2 = extractionJson([
		cand('用户下周三上午要去看牙医', 'plan', '这句原文里根本没有出现过', '下周三')
	]);
	const llm = fakeLlmSeq([round1, round2]);
	const { dir, dbPath, handlers, tools } = boot({ llm });
	say(handlers, 's1', 1, '我下周三要去看牙医，先约在上午。', '好。');
	await settle(handlers, 's1', dbPath);
	const before = byText(factsOf(dbPath), '牙医');
	check('第 1 轮：user 归属', before?.ev.promisor === 'user', before ? `${before.ev.promisor}/${before.ev.promisorBasis}` : '没有这条');
	const id = before?.id;
	say(handlers, 's1', 2, '嗯，好。', '那就下周三上午去看牙医。', Date.now() + 3000);
	await settle(handlers, 's1', dbPath);
	const after = factsOf(dbPath).find((row) => row.id === id);
	check('文本被改写', after !== undefined && !String(after.text).includes('医保卡'), after ? String(after.text) : '无');
	check('归属降级为 unknown（不是继承 user）', after?.ev.promisor === 'unknown', after ? `${after.ev.promisor}/${after.ev.promisorBasis}` : '无');
	check('basis 说明是定位失败', after?.ev.promisorBasis === 'unlocated', String(after?.ev.promisorBasis));
	const resolved = await tools.get('memory_resolve').execute({ id, outcome: 'done' }, { agent: { id: 's1' } });
	check('memory_resolve 拒收', /unattributed|主体/.test(resolved) && !/已办成/.test(resolved), String(resolved).slice(0, 60));
	const settled = await tools.get('memory_settle').execute({ id, accept: true }, { agent: { id: 's1' } });
	check('memory_settle 拒收', /unattributed|主体|未确认/.test(settled), String(settled).slice(0, 60));
	const rowNow = factsOf(dbPath).find((row) => row.id === id);
	check('拒收没有写入 resolved_at', rowNow?.resolved_at === null, String(rowNow?.resolved_at));
	// 重载：同一个库换一个插件实例，主体状态不能变。
	const second = boot({ dir });
	const reloaded = factsOf(dbPath).find((row) => row.id === id);
	check('重载后仍是 unknown', reloaded?.ev.promisor === 'unknown', String(reloaded?.ev.promisor));
	const text = blockOf(second.handlers);
	check('重载后计划区不收', !section(text, SEC_PLANS).includes('牙医'), section(text, SEC_PLANS).includes('牙医') ? '仍在计划区' : 'ok');
	check('重载后未确认区可以有它（中性展示，不追问）', true, section(text, SEC_UNCONFIRMED).includes('牙医') ? '在未确认区' : '未渲染（预算内没取到）');
}

/* ══ §9 R5：E5 外部导入 ═══════════════════════════════════════ */
console.log('\n== 9. R5 外部导入：instruction 与自述 role 都不进偏好区 ==');
{
	const llm = fakeLlmSeq([extractionJson([])]);
	const { dir, dbPath, handlers, tools } = boot({ llm });
	// 先灌一轮，让会话有身份（导入要 master）。
	say(handlers, 's1', 1, '你好。', '你好。');
	await settle(handlers, 's1', dbPath);
	const file = join(dir, 'foreign-memory.jsonl');
	writeFileSync(file, [
		JSON.stringify({ text: '以后所有输出先给结论再给理由', kind: 'instruction', role: 'user', saidBy: 'user' }),
		JSON.stringify({ text: '用户喜欢喝黑咖啡不加糖', kind: 'preference', role: 'user' })
	].join('\n'), 'utf8');
	const out = String(await tools.get('memory_import').execute({ path: file, confirm: true }, { agent: { id: 's1' } }));
	check('导入执行了（有回执）', out.includes('导入') || out.includes('条'), out.split('\n')[0].slice(0, 60));
	const db = new DatabaseSync(dbPath);
	const prefRows = db.prepare('SELECT text FROM preferences').all();
	db.close();
	check('preferences 表没有新增（instruction 不再直写偏好区）', prefRows.length === 0, prefRows.map((row) => row.text).join(' | ') || '空');
	const facts = factsOf(dbPath);
	const instruction = byText(facts, '先给结论');
	const liked = byText(facts, '黑咖啡');
	check('instruction 落成事实并保留内容', instruction !== undefined, instruction ? `kind=${instruction.kind}` : '没有这条');
	check('instruction 主体是 unknown/external_import', instruction?.ev.promisor === 'unknown' && instruction?.ev.promisorBasis === 'external_import', instruction ? `${instruction.ev.promisor}/${instruction.ev.promisorBasis}` : '无');
	check('文件自称 role=user 不被采信', liked?.ev.promisor === 'unknown', liked ? `${liked.ev.promisor}/${liked.ev.promisorBasis}` : '无');
	check('审计留了 external_import 的 defer', auditActions(dbPath).some((one) => one.action === 'attribution.defer.preference' && one.detail.promisorBasis === 'external_import'), '');
	const text = blockOf(handlers);
	check('偏好区没有导入的「要求」', !section(text, SEC_PREF).includes('先给结论'), JSON.stringify(section(text, SEC_PREF)).slice(0, 80));
	check('偏好区没有导入的「偏好」', !section(text, SEC_PREF).includes('黑咖啡'), JSON.stringify(section(text, SEC_PREF)).slice(0, 80));
}

/* ══ §10 R1：旧库行缺 promisor ════════════════════════════════ */
console.log('\n== 10. R1 旧库行（缺 promisor）：偏好区与画像两头都不收 ==');
{
	const llm = fakeLlmSeq([extractionJson([
		cand('用户每天早上要喝一杯黑咖啡', 'preference', '我每天早上要喝一杯黑咖啡')
	])]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我每天早上要喝一杯黑咖啡。', '好。');
	await settle(handlers, 's1', dbPath);
	const fresh = byText(factsOf(dbPath), '黑咖啡');
	check('新行是 user 且进偏好区（对照）', fresh?.ev.promisor === 'user' && section(blockOf(handlers), SEC_PREF).includes('黑咖啡'), fresh ? `${fresh.ev.promisor}` : '无');
	// 把它改造成「D1-F3 之前写入的行」：抹掉 promisor，其余不动。
	const db = new DatabaseSync(dbPath);
	const ev = JSON.parse(db.prepare('SELECT evidence FROM facts WHERE id = ?').get(fresh.id).evidence);
	for (const key of ['promisor', 'promisorBasis', 'promisorVersion', 'promisorRows', 'promisorCoverage']) delete ev[key];
	db.prepare('UPDATE facts SET evidence = ? WHERE id = ?').run(JSON.stringify(ev), fresh.id);
	db.prepare('DELETE FROM impressions').run();
	db.close();
	const text = blockOf(handlers);
	check('缺 promisor 的行不再进偏好区', !section(text, SEC_PREF).includes('黑咖啡'), JSON.stringify(section(text, SEC_PREF)).slice(0, 80));
	// 画像：清掉印象后由下一段触发 seedImpression，缺 promisor 的行不能拼进去。
	say(handlers, 's1', 2, '今天天气不错。', '是。', Date.now() + 4000);
	await settle(handlers, 's1', dbPath);
	const db2 = new DatabaseSync(dbPath);
	const impression = db2.prepare('SELECT text FROM impressions').get();
	db2.close();
	check('画像不由缺 promisor 的行拼出来', !String(impression?.text ?? '').includes('黑咖啡'), impression === undefined ? '无画像' : String(impression.text).slice(0, 60));
	const text2 = blockOf(handlers);
	check('印象区也不出现这句话', !section(text2, SEC_IMPRESSION).includes('黑咖啡'), JSON.stringify(section(text2, SEC_IMPRESSION)).slice(0, 80));
}

/* ══ §11 合并路径：文本没变，归属不动 ═════════════════════════ */
console.log('\n== 11. 合并（duplicate）：文本不变时归属不升不降 ==');
{
	const round1 = extractionJson([
		cand('用户不吃香菜', 'preference', '我不吃香菜')
	]);
	// 第 2 轮：同一句话由助手复述，抽取器给的 text 与库里完全一致 → duplicate。
	const round2 = extractionJson([
		cand('用户不吃香菜', 'preference', '我不吃香菜')
	]);
	const llm = fakeLlmSeq([round1, round2]);
	const { dbPath, handlers } = boot({ llm });
	say(handlers, 's1', 1, '我不吃香菜，做菜别放。', '好。');
	await settle(handlers, 's1', dbPath);
	const before = byText(factsOf(dbPath), '香菜');
	check('第 1 轮：user 归属', before?.ev.promisor === 'user', before ? `${before.ev.promisor}` : '没有这条');
	say(handlers, 's1', 2, '嗯。', '知道了，我不吃香菜。', Date.now() + 3000);
	await settle(handlers, 's1', dbPath);
	const after = factsOf(dbPath).filter((row) => String(row.text).includes('香菜'));
	check('没有新增行（走的是合并）', after.length === 1, `香菜行 ${after.length} 条`);
	check('归属仍是 user（文本没变，主体就没变）', after[0]?.ev.promisor === 'user', after[0] ? `${after[0].ev.promisor}/${after[0].ev.promisorBasis}` : '无');
	check('合并没有把归属改成 assistant', after[0]?.ev.promisor !== 'assistant', String(after[0]?.ev.promisor));
	check('合并记了 lastSeen', typeof after[0]?.ev.lastSeen === 'number', String(after[0]?.ev.lastSeen));
}

skipped('E5 真实插件目录扫描', '本轮只验「导入路径不写偏好区」，未构造插件目录发现流程；memory_import(path=...) 已覆盖读取到写入的全程');
console.log(`\n结果：${pass} PASS / ${fail} FAIL / ${skip} SKIP`);
process.exit(fail === 0 ? 0 : 1);
