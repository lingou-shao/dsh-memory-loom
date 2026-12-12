/**
 * B0a 补充验证：身份合并时 `arc_ref` 的改属。
 *
 * 被测行为只有三件，全部走产品入口：
 *   1. `arc_ref` 由**真实压缩卸载**写出（宿主 `session.append` → `ctx.compaction.compactNow`
 *      → `arc02Unload` 落库），不是 SQL 手搓一行看着像的引用；
 *   2. 合并走真实认领/审批（`memory_identity` claim → approve → `mergeIdentities`）；
 *   3. 取回走真实 `memory_expand`（`arc02Body` 的身份比对闸）。
 *
 * 只有「身份」「会话绑定」这类**前置状态**用 SQL 搭台——它们本来就不是被测行为，
 * 而且合并会把所有会话改绑到目标身份，合并后的「来源身份上下文」只能这样造。
 *
 *   §1  前置：来源身份持有一条真实引用与对应归档
 *   §2  合并前：来源身份能取回，目标身份取不回（闸是对称的）
 *   §3  真实合并：claim → approve
 *   §4  合并后：引用与归档都改属，引用本身没有被重建
 *   §5  合并后：目标身份能取回，来源身份与第三方都不能
 *
 *   node test/b0a-arc-ref-merge.mjs
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = new URL('../node_modules/@deepseek-ai/', import.meta.url);
const { Context } = await import(new URL('cordis/lib/index.js', ROOT));
const { SessionStore } = await import(new URL('dsh-session/lib/index.js', ROOT));
const { ToolRuntime } = await import(new URL('dsh-tools/lib/index.js', ROOT));
const { SystemPrompt } = await import(new URL('dsh-system-prompt/lib/index.js', ROOT));
const { createUserMessage, createAssistantMessage } = await import(new URL('dsh-llm/lib/index.js', ROOT));
const loom = await import(new URL('../lib/index.js', import.meta.url));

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

/* ── 模拟宿主（真 Context / 真 SessionStore / 真工具运行时） ─────── */

/**
 * 等压缩后端注册定稿。
 *
 * 注册在 `setTimeout(0)` 里完成，`ctx.plugin()` 返回时槽位可能还是空的。
 * 判据用产品自己的 doctor：待注册窗口在它那行里是明写的。
 * @param ctx - host context.
 * @param ms - 上限。
 */
async function settle(ctx, ms = 15000) {
	const deadline = Date.now() + ms;
	let latest = '';
	for (;;) {
		if (ctx.get('compaction') !== undefined) return;
		const tool = ctx.tools?.get?.('memory_doctor');
		if (tool) {
			try {
				latest = await tool.execute({}, { agent: { id: 'probe' } });
			} catch (error) {
				latest = String(error?.message ?? error);
			}
			if (!latest.includes('注册已排期')) return;
		}
		if (Date.now() > deadline) throw new Error(`压缩后端注册在 ${ms} ms 内没有定稿：${latest}`);
		await sleep(5);
	}
}

async function host() {
	const dir = mkdtempSync(join(tmpdir(), 'b0a-ref-'));
	const dbPath = join(dir, 'loom.db');
	const ctx = new Context();
	new SessionStore(ctx);
	new SystemPrompt(ctx, {});
	new ToolRuntime(ctx);
	const fork = ctx.plugin({
		name: 'memory-loom',
		apply: loom.apply,
		Config: loom.Config,
		inject: loom.inject
	}, {
		path: dbPath,
		capture: true,
		maintenanceIntervalSeconds: 9999,
		consolidation: { enabled: false }
	});
	await settle(ctx);
	return {
		ctx,
		fork,
		dir,
		dbPath,
		open: () => new DatabaseSync(dbPath),
		tool: (name) => ctx.tools.get(name),
		session: (id) => ctx.get('sessions').create(id)
	};
}

const user = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
const assistant = (text) => createAssistantMessage({
	content: [{ type: 'text', text }],
	source: { kind: 'model', provider: 'test', model: 'test' },
	stream: []
});

function exchange(session, question, answer) {
	session.append('user/message', user(question), { surfaceOp: 'append' });
	session.append('assistant/message', assistant(answer), { surfaceOp: 'append' });
}

const call = (h, name, args, sessionId) => h.tool(name).execute(args, { agent: { id: sessionId } });
const expand = (h, ref, sessionId) => call(h, 'memory_expand', { ref }, sessionId);

/* ── 前置状态（身份 / 会话绑定） ────────────────────────────────── */

function withDb(dbPath, fn) {
	const db = new DatabaseSync(dbPath);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function seedIdentity(dbPath, { id, name, role, status = 'active' }) {
	withDb(dbPath, (db) => {
		db.prepare(
			"INSERT INTO identities (id, name, role, status, created_at, last_active_at, metadata) VALUES (?, ?, ?, ?, ?, ?, '{}')"
		).run(id, name, role, status, Date.now(), Date.now());
	});
}

/**
 * 把会话预先绑到某个身份。
 *
 * 这不是在造引用，是在造「谁在说话」——真实部署里由 `ensureSession` 写这一行；
 * 测试里没有平台接入层，只能直写。归档与引用的身份都从这里来。
 */
function bindSession(dbPath, sessionId, identityId) {
	withDb(dbPath, (db) => {
		db.prepare("INSERT INTO sessions (session_id, identity_id, started_at, last_active_at) VALUES (?, ?, ?, ?)")
			.run(sessionId, identityId, Date.now(), Date.now());
	});
}

const one = (dbPath, sql, ...args) => {
	const db = new DatabaseSync(dbPath);
	try {
		return db.prepare(sql).get(...args);
	} finally {
		db.close();
	}
};
const all = (dbPath, sql, ...args) => {
	const db = new DatabaseSync(dbPath);
	try {
		return db.prepare(sql).all(...args);
	} finally {
		db.close();
	}
};
const countOf = (dbPath, sql, ...args) => Number(one(dbPath, sql, ...args)?.n ?? 0);

/* ══ 场景 ═══════════════════════════════════════════════════════ */

const h = await host();
const { dbPath } = h;

// `master` 由引擎初始化时建好；`s1` 在第一次用到时回落到 master，不重复造。
seedIdentity(dbPath, { id: 'guest', name: '客人', role: 'visitor' });
seedIdentity(dbPath, { id: 'friend', name: '朋友', role: 'friend' });
// 来源身份的会话：归档与引用都按这一行归属。
bindSession(dbPath, 'sg', 'guest');

/* 引用自身的形状：合并只该改归属，不该重写这一行。 */
let shape = null;
let refId = 0;

console.log('\n== §1 前置：来源身份持有一条真实引用 ==');
{
	const session = h.session('sg');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });

	const surfaceBefore = [...session.surface.nodes].length;
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('真实压缩卸载成功', result !== null && typeof result.compactionId === 'string');

	const refs = all(dbPath, "SELECT * FROM arc_ref WHERE session_id = 'sg'");
	check('引用由产品入口写出（只有一行）', refs.length === 1, `${refs.length} 行`);
	const ref = refs[0];
	check('引用归属来源身份', ref?.identity_id === 'guest', String(ref?.identity_id));
	check('引用 active 且覆盖 4 条', ref?.state === 'active' && Number(ref?.events) === 4, `${ref?.start_seq}–${ref?.end_seq} / ${ref?.events}`);
	check('surface 确实变短', [...session.surface.nodes].length < surfaceBefore, `${surfaceBefore} → ${[...session.surface.nodes].length}`);

	const archived = all(
		dbPath,
		"SELECT seq, identity_id FROM arc_event WHERE session_id = 'sg' AND seq BETWEEN ? AND ? ORDER BY seq",
		ref.start_seq,
		ref.end_seq
	);
	check('区间归档条数与引用一致', archived.length === Number(ref.events), `${archived.length}/${ref.events}`);
	check('区间归档全部归来源身份', archived.every((row) => row.identity_id === 'guest'), archived.map((row) => row.identity_id).join(','));

	shape = { id: Number(ref.id), start: Number(ref.start_seq), end: Number(ref.end_seq), events: Number(ref.events), digest: String(ref.digest), createdAt: Number(ref.created_at) };
	refId = shape.id;
}

console.log('\n== §2 合并前：来源可读，目标读不回 ==');
let textBefore = '';
{
	bindSession(dbPath, 'f0', 'friend');
	textBefore = await expand(h, `A${refId}`, 'sg');
	check('来源身份能取回原文', textBefore.includes('第一问') && textBefore.includes('第二答'), textBefore.split('\n')[0]);
	const asFriend = await expand(h, `A${refId}`, 'f0');
	check('目标身份取不回（归属还没改）', asFriend.includes('没有这个引用'), asFriend.trim());
	const row = one(dbPath, 'SELECT last_read_at FROM arc_ref WHERE id = ?', refId);
	check('取回记下时间（走的是真实读取路径）', typeof row?.last_read_at === 'number', String(row?.last_read_at));
}

console.log('\n== §3 真实合并：claim → approve ==');
{
	const claimed = await call(h, 'memory_identity', { action: 'claim', name: '朋友' }, 'sg');
	const claimId = Number(/#(\d+)/.exec(claimed)?.[1]);
	check('认领拿到编号', Number.isInteger(claimId) && claimId > 0, String(claimId));
	const approved = await call(h, 'memory_identity', { action: 'approve', claimId }, 's1');
	check('审批通过', approved.includes('已通过'), approved.trim());
	const guest = one(dbPath, "SELECT status, merged_into FROM identities WHERE id = 'guest'");
	check('来源身份标成 merged 并指向目标', guest?.status === 'merged' && guest?.merged_into === 'friend', `${guest?.status} → ${guest?.merged_into}`);
}

console.log('\n== §4 合并后：引用与归档改属，引用本身没被重建 ==');
{
	const ref = one(dbPath, 'SELECT * FROM arc_ref WHERE id = ?', refId);
	check('arc_ref.identity_id 变成目标身份', ref?.identity_id === 'friend', String(ref?.identity_id));
	check('引用仍是同一行（id 未变）', Number(ref?.id) === refId, String(ref?.id));
	check('区间端点未变', Number(ref?.start_seq) === shape.start && Number(ref?.end_seq) === shape.end, `${ref?.start_seq}–${ref?.end_seq}`);
	check('events 未变', Number(ref?.events) === shape.events, String(ref?.events));
	check('digest 未变（改属不是重建）', String(ref?.digest) === shape.digest, String(ref?.digest).slice(0, 12));
	check('created_at 未变', Number(ref?.created_at) === shape.createdAt, String(ref?.created_at));
	check('引用仍 active', ref?.state === 'active', String(ref?.state));

	const archived = all(
		dbPath,
		"SELECT identity_id FROM arc_event WHERE session_id = 'sg' AND seq BETWEEN ? AND ?",
		shape.start,
		shape.end
	);
	check('区间归档全部改属目标身份', archived.length === shape.events && archived.every((row) => row.identity_id === 'friend'), archived.map((row) => row.identity_id).join(','));
	check('来源身份名下不再有这段归档', countOf(dbPath, "SELECT COUNT(*) AS n FROM arc_event WHERE identity_id = 'guest'") === 0);
	check('会话也改绑到目标身份', one(dbPath, "SELECT identity_id FROM sessions WHERE session_id = 'sg'")?.identity_id === 'friend');
}

console.log('\n== §5 合并后：目标身份能取回，来源与第三方不能 ==');
{
	const textAfter = await expand(h, `A${refId}`, 'sg');
	check('目标身份上下文能取回原文', textAfter.includes('第一问') && textAfter.includes('第二答'), textAfter.split('\n')[0]);
	check('取回内容与合并前逐字相同', textAfter === textBefore);

	// 合并把所有 guest 会话都改绑到 friend，所以这里的来源上下文只能重新绑一个会话。
	bindSession(dbPath, 'g2', 'guest');
	const asSource = await expand(h, `A${refId}`, 'g2');
	check('来源身份上下文报「没有这个引用」', asSource.includes('没有这个引用'), asSource.trim());
	check('来源身份读不到原文', !asSource.includes('第一问') && !asSource.includes('第二答'));

	const asMaster = await expand(h, `A${refId}`, 's1');
	check('第三方（master）也读不到', asMaster.includes('没有这个引用'), asMaster.trim());

	const alive = one(dbPath, 'SELECT identity_id, state FROM arc_ref WHERE id = ?', refId);
	check('两次拒绝读取都没改动引用', alive?.identity_id === 'friend' && alive?.state === 'active', `${alive?.identity_id}/${alive?.state}`);
}

console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
