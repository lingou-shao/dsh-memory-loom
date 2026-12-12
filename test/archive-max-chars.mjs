/**
 * M1-01 回归：`config.archive.maxEventChars` 必须经由真实的
 * 插件配置 → toEngineConfig → MemoryEngine.config → captureEvent 链路生效。
 *
 * 不是直接构造带 archive 的 EngineConfig：全部通过公开入口 Config() + apply()
 * 装插件、触发 session/event、读 arc_event 表，验证用户配置确实到达截断逻辑。
 *
 *   A 正数截断：maxEventChars=N，超长事件 body 变成 {__truncated,chars,head}
 *   B 零值不截断：maxEventChars=0，超长事件 body 完整保留
 *   C archive.enabled 独立控制：false 时不写归档；传 maxEventChars 不会意外启用
 *
 *   node test/archive-max-chars.mjs
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { Config, apply } = await import(new URL('../lib/index.js', import.meta.url));

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => {
	if (ok) { pass++; console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`); }
	else { fail++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const NOOP = () => {};

function boot(configure) {
	const workdir = mkdtempSync(join(tmpdir(), 'arc-chars-'));
	const dbPath = join(workdir, 'loom.db');
	const handlers = new Map();
	const logger = { info: NOOP, warn: NOOP, error: NOOP, debug: NOOP };
	const ctx = {
		logger: () => logger,
		tools: { get: () => undefined, register: NOOP },
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		systemPrompt: { section: NOOP, context: NOOP },
		effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : NOOP; },
		get: () => undefined
	};
	const config = Config({ path: dbPath });
	config.consolidation.enabled = false;
	config.consolidation.triggerTokens = 0;
	config.maintenanceIntervalSeconds = 10;
	if (configure) configure(config);
	apply(ctx, config);
	return { dbPath, handlers, config };
}

function fire(handlers, sessionId, event) {
	for (const fn of handlers.get('session/event') ?? []) fn({ id: sessionId }, event);
}
const userMessage = (seq, text) => ({
	type: 'user/message', seq, time: 1700000000000 + seq,
	data: { source: { kind: 'user' }, content: [{ type: 'text', text }] }
});

function rows(dbPath) {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try { return db.prepare('SELECT seq, body, fidelity FROM arc_event ORDER BY seq').all(); }
	finally { db.close(); }
}

/* ── A 正数截断 ──────────────────────────────────────────── */
console.log('[A 正数截断]');
{
	const cap = 64;
	const text = '甲'.repeat(500);
	const { dbPath, handlers, config } = boot((c) => { c.archive.enabled = true; c.archive.maxEventChars = cap; });
	fire(handlers, 's-A', userMessage(1, text));
	const got = rows(dbPath);
	check('A0 配置确实落在插件 config 上', config.archive.maxEventChars === cap, `maxEventChars=${config.archive.maxEventChars}`);
	check('A1 归档写入一行', got.length === 1, `rows=${got.length}`);
	const body = JSON.parse(got[0].body);
	check('A2 超长事件被标记为截断', body.__truncated === true, `fidelity=${got[0].fidelity}`);
	check('A3 fidelity=truncated', got[0].fidelity === 'truncated', got[0].fidelity);
	check('A4 head 长度等于配置的 cap', typeof body.head === 'string' && body.head.length === cap, `head length=${body.head ? body.head.length : 'n/a'}`);
	check('A5 chars 记录了截断前 JSON 长度', typeof body.chars === 'number' && body.chars > cap, `chars=${body.chars}`);
	check('A6 head 是原文 JSON 的前缀', (() => {
		// 原文 body = JSON.stringify(data)，取前 cap 个 JS 字符（code unit）应等于 head
		const raw = JSON.stringify({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
		return body.head === raw.slice(0, cap);
	})(), 'head === raw.slice(0,cap)');
}

/* ── B 零值不截断 ────────────────────────────────────────── */
console.log('[B 零值不截断]');
{
	const text = '乙'.repeat(500);
	const { dbPath, handlers, config } = boot((c) => { c.archive.enabled = true; c.archive.maxEventChars = 0; });
	fire(handlers, 's-B', userMessage(1, text));
	const got = rows(dbPath);
	check('B0 显式 0 保留（未被回退成默认）', config.archive.maxEventChars === 0, `maxEventChars=${config.archive.maxEventChars}`);
	check('B1 归档写入一行', got.length === 1, `rows=${got.length}`);
	check('B2 fidelity=exact（未截断）', got[0].fidelity === 'exact', got[0].fidelity);
	const body = JSON.parse(got[0].body);
	check('B3 无 __truncated 标记', body.__truncated === undefined);
	const raw = JSON.stringify({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
	check('B4 body 完整保留原文 JSON', got[0].body === raw, `body len=${got[0].body.length}`);
}

/* ── C archive.enabled 独立控制 ──────────────────────────── */
console.log('[C archive.enabled 独立控制]');
{
	const text = '丙'.repeat(300);
	const { dbPath, handlers, config } = boot((c) => { c.archive.enabled = false; c.archive.maxEventChars = 40; });
	fire(handlers, 's-C', userMessage(1, text));
	const got = rows(dbPath);
	check('C0 enabled=false 且 maxEventChars 已配置', config.archive.enabled === false && config.archive.maxEventChars === 40);
	check('C1 禁用时归档表无新行（传 maxEventChars 未意外启用）', got.length === 0, `rows=${got.length}`);
}

console.log(`\nTOTAL: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
