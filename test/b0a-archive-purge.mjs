/**
 * B0a：归档工具行清理 + 身份合并原子性。
 *
 * 被测行为全部走产品入口（`apply()` 装插件 → 事件 / 工具 → 读库），
 * 只有「混合身份 session」「到期与未到期并存」这类**前置状态**用 SQL 搭台。
 *
 *   T-84  好友删除的真实生命周期：merge → 冷静期 → 推进 → 维护 → 清理
 *   T-87  合并中途失败：内层写入与外层 claim 状态一起回滚，且重试仍可行
 *   T-88  身份定向过期清理：不因未到期事件所在 session 扩大工具清理范围
 *   T-94  全局过期清理：命中 session 全删（含他身份），未命中 session 一根不动
 *
 * 三条清理路径的关键在于 `arc_tool` 没有 `identity_id`，只能按「本次实际删除
 * 的这批事件落在哪些 session」来清；先删事件会让集合变空，工具行就漏删。
 *
 *   node test/b0a-archive-purge.mjs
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
const NOOP = () => {};

/* ── 宿主桩 ─────────────────────────────────────────────────────── */

/**
 * 装一个插件实例。
 * @param options.dir 数据库目录（不传就新建）。
 * @param options.configure 覆写配置。
 */
function boot({ dir, configure } = {}) {
	const workdir = dir ?? mkdtempSync(join(tmpdir(), 'b0a-'));
	const dbPath = join(workdir, 'loom.db');
	const tools = new Map();
	const handlers = new Map();
	const logger = {
		info: NOOP,
		warn: NOOP,
		error: NOOP,
		debug: NOOP
	};
	const ctx = {
		logger: () => logger,
		tools: { get: () => undefined, register: (definition) => tools.set(definition.name, definition) },
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		systemPrompt: { section: () => NOOP, context: () => NOOP },
		effect: (fn) => {
			const dispose = fn();
			return typeof dispose === 'function' ? dispose : NOOP;
		},
		get: () => undefined
	};
	const config = Config({ path: dbPath });
	config.capture = true;
	config.consolidation.enabled = false;
	// `completeTurn` 要求 `tokenCount >= triggerTokens`；设 0 让「有 pending
	// 原文」本身就是可 tick 的条件，维护才跑得起来。
	config.consolidation.triggerTokens = 0;
	// 关掉自动定时器：测试要自己决定哪一拍跑维护，否则后台每 N 秒插一脚。
	config.maintenanceIntervalSeconds = 3600;
	if (configure) configure(config);
	apply(ctx, config);
	return { dir: workdir, dbPath, tools, handlers, config };
}

function fire(handlers, sessionId, incoming) {
	for (const fn of handlers.get('session/event') ?? []) fn({ id: sessionId }, incoming);
}

/** 触发一次维护（`agent/turn-stopping` → tick → engine.maintain）。 */
async function maintain(handlers, sessionId, waitMs = 800) {
	for (const fn of handlers.get('agent/turn-stopping') ?? []) fn({ agent: { id: sessionId } });
	await sleep(waitMs);
}

const event = (seq, type, data, time) => ({ type, seq, time, data });
const userMessage = (seq, text, time = Date.now()) => event(seq, 'user/message', {
	source: { kind: 'user' },
	content: [{ type: 'text', text }]
}, time);

/* ── 读库小工具 ─────────────────────────────────────────────────── */

function query(dbPath, sql, ...args) {
	const db = new DatabaseSync(dbPath);
	try {
		return db.prepare(sql).all(...args);
	} finally {
		db.close();
	}
}
function one(dbPath, sql, ...args) {
	return query(dbPath, sql, ...args)[0];
}
const countOf = (dbPath, table, where = '', ...args) => Number(one(dbPath, `SELECT COUNT(*) AS n FROM ${table}${where}`, ...args)?.n ?? 0);
function withDb(dbPath, fn) {
	const db = new DatabaseSync(dbPath);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}
function auditOf(dbPath, action) {
	return query(dbPath, 'SELECT action, detail FROM audit WHERE action = ? ORDER BY id', action).map((row) => {
		try {
			return JSON.parse(row.detail ?? '{}');
		} catch {
			return {};
		}
	});
}

/* ── 前置状态搭台 ───────────────────────────────────────────────── */

/** 造一个身份。`metadata` 传对象即可，会序列化。 */
function seedIdentity(dbPath, { id, name, role, status = 'active', purgeAt = null, metadata = {} }) {
	withDb(dbPath, (db) => {
		db.prepare(
			"INSERT INTO identities (id, name, role, status, created_at, last_active_at, purge_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
		).run(id, name, role, status, Date.now(), Date.now(), purgeAt, JSON.stringify(metadata));
	});
}

function bindSession(dbPath, sessionId, identityId) {
	withDb(dbPath, (db) => {
		db.prepare("INSERT INTO sessions (session_id, identity_id, started_at, last_active_at) VALUES (?, ?, ?, ?)").run(sessionId, identityId, Date.now(), Date.now());
	});
}

/** 直接写一行归档事件（前置状态，不是被测行为）。 */
function seedArcEvent(dbPath, { sessionId, identityId, seq, type = 'step/start', time = Date.now(), purgeAt = null, callId = null }) {
	withDb(dbPath, (db) => {
		db.prepare(
			`INSERT INTO arc_event (session_id, identity_id, seq, type, time, call_id, body, body_bytes, digest, captured_at, purge_at)
       VALUES (?, ?, ?, ?, ?, ?, '{}', 2, 'seed', ?, ?)`
		).run(sessionId, identityId, seq, type, time, callId, time, purgeAt);
	});
}

/** 直接写一行工具记录（前置状态）。 */
function seedArcTool(dbPath, { sessionId, callId, name = 'read_file', args = '{"path":"a"}', callSeq = 1 }) {
	withDb(dbPath, (db) => {
		db.prepare(
			"INSERT INTO arc_tool (session_id, call_id, name, args, call_seq) VALUES (?, ?, ?, ?, ?)"
		).run(sessionId, callId, name, args, callSeq);
	});
}

const arcToolSessions = (dbPath) => query(dbPath, 'SELECT session_id FROM arc_tool ORDER BY session_id').map((row) => row.session_id);
const arcToolCountIn = (dbPath, sessionId) => countOf(dbPath, 'arc_tool', ' WHERE session_id = ?', sessionId);

/* ══ T-84 好友删除的真实生命周期 ═══════════════════════════════════ */

console.log('\n== T-84. 好友删除：merge → 冷静期 → 推进 → 维护 → 清理 ==');
{
	const { handlers, dbPath, tools } = boot();
	// master 会话：没有它，`erase` 与 `approve` 都没有主人权限。
	// `master` 由引擎初始化时建好；`s1` 在第一次用到时自动绑定，不重复造。
	seedIdentity(dbPath, { id: 'friend', name: '朋友', role: 'friend' });
	seedIdentity(dbPath, { id: 'guest', name: '客人', role: 'visitor' });
	seedIdentity(dbPath, { id: 'other', name: '另一个人', role: 'friend' });
	bindSession(dbPath, 'sg', 'guest');

	const now = Date.now();
	// guest 在 sg 里留下 2 条归档事件 + 1 条工具记录。
	fire(handlers, 'sg', event(1, 'step/start', { turn: 1, step: 1 }, now));
	fire(handlers, 'sg', event(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: { path: 'secret.txt' } }, now + 1));
	fire(handlers, 'sg', event(3, 'tool/result', {
		turn: 1,
		step: 1,
		message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'A 的私有内容' }] }
	}, now + 2));
	check('前置：guest 有 3 条归档事件', countOf(dbPath, "arc_event WHERE identity_id = 'guest'") === 3, String(countOf(dbPath, "arc_event WHERE identity_id = 'guest'")));
	check('前置：sg 有 1 条工具记录', arcToolCountIn(dbPath, 'sg') === 1, String(arcToolCountIn(dbPath, 'sg')));

	/*
	* sg 曾换绑过：another identity 在同一 session 里也留了一条事件。没有这一条，
	* 删完 friend 的事件后孤儿清扫自己就会命中 sg，测不出「工具行先删」的必要性。
	*/
	seedArcEvent(dbPath, { sessionId: 'sg', identityId: 'other', seq: 90, time: now + 3 });

	// 认领「朋友」这个名字，主人批准 → 触发 mergeIdentities(guest → friend)。
	const claimed = await tools.get('memory_identity').execute({ action: 'claim', name: '朋友' }, { agent: { id: 'sg' } });
	const claimId = Number(/#(\d+)/.exec(claimed)?.[1]);
	check('认领拿到编号', Number.isInteger(claimId) && claimId > 0, String(claimId));
	await tools.get('memory_identity').execute({ action: 'approve', claimId }, { agent: { id: 's1' } });

	check('merge 后 guest 名下的事件全归 friend', countOf(dbPath, "arc_event WHERE identity_id = 'guest'") === 0);
	check('merge 后 friend 拿到 3 条', countOf(dbPath, "arc_event WHERE identity_id = 'friend'") === 3, String(countOf(dbPath, "arc_event WHERE identity_id = 'friend'")));
	check('merge 不动同 session 的他人事件', countOf(dbPath, "arc_event WHERE identity_id = 'other'") === 1);
	check('merge 后 guest 标成 merged', one(dbPath, "SELECT status, merged_into FROM identities WHERE id = 'guest'")?.status === 'merged');
	check('merge 后工具记录仍在（合并只改归属）', arcToolCountIn(dbPath, 'sg') === 1);

	// 好友删除：进入冷静期，不是立即删。
	await tools.get('memory_identity').execute({ action: 'erase', identityId: 'friend' }, { agent: { id: 's1' } });
	check('冷静期：归档一条都没少', countOf(dbPath, "arc_event WHERE identity_id = 'friend'") === 3, String(countOf(dbPath, "arc_event WHERE identity_id = 'friend'")));
	const scheduled = one(dbPath, "SELECT purge_at FROM arc_event WHERE identity_id = 'friend' AND seq = 1");
	check('冷静期：归档拿到期限', Number.isFinite(Number(scheduled?.purge_at)), String(scheduled?.purge_at));
	check('冷静期：工具记录也一条没少', arcToolCountIn(dbPath, 'sg') === 1);

	// 推进测试时钟：把身份上的 deadline 改到过去，再跑真实到期路径。
	withDb(dbPath, (db) => {
		db.prepare("UPDATE identities SET metadata = ? WHERE id = 'friend'").run(JSON.stringify({ deletionDeadline: now - 1000, deletionScheduledAt: now - 2000 }));
	});
	// tick 需要一个有待整合原文的会话才会跑。
	fire(handlers, 's1', userMessage(1, '触发维护的一轮。', now));
	await maintain(handlers, 's1');

	check('到期后 friend 的归档归零', countOf(dbPath, "arc_event WHERE identity_id = 'friend'") === 0, String(countOf(dbPath, "arc_event WHERE identity_id = 'friend'")));
	check('到期后其他身份的事件仍在', countOf(dbPath, "arc_event WHERE identity_id = 'other'") === 1);
	// 这一条是 T-84 的核心：sg 里还有 other 的事件，旧的孤儿清扫永远不会命中
	// sg；只有「按本次删除事件的 session 先清工具行」才会把它删掉。
	check('到期后 sg 的工具记录被清（含其他身份的）', arcToolCountIn(dbPath, 'sg') === 0, String(arcToolCountIn(dbPath, 'sg')));
	check('清理写入审计', auditOf(dbPath, 'identity.purge.layers').length === 1);
}

/* ══ T-87 合并中途失败：两层 SAVEPOINT 一起回滚 ═══════════════════ */

console.log('\n== T-87. 合并中途失败：内层写入与外层 claim 状态均回滚 ==');
{
	const { handlers, dbPath, tools } = boot();
	// `master` 由引擎初始化时建好；`s1` 在第一次用到时自动绑定，不重复造。
	seedIdentity(dbPath, { id: 'friend', name: '朋友', role: 'friend' });
	seedIdentity(dbPath, { id: 'guest', name: '客人', role: 'visitor' });
	bindSession(dbPath, 'sg', 'guest');

	const now = Date.now();
	fire(handlers, 'sg', userMessage(1, '这是客人说的话。', now));
	withDb(dbPath, (db) => {
		db.prepare(
			`INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at)
       VALUES ('guest', '客人喜欢喝茶', '客人 喜欢 喝茶', 'fact', 'dialogue', 0.5, 1, 3, ?, ?, ?)`
		).run(now, now, now);
	});

	const claimed = await tools.get('memory_identity').execute({ action: 'claim', name: '朋友' }, { agent: { id: 'sg' } });
	const claimId = Number(/#(\d+)/.exec(claimed)?.[1]);
	check('前置：claim 处于 pending', one(dbPath, 'SELECT status FROM identity_claims WHERE id = ?', claimId)?.status === 'pending');

	// 失败注入：合并的第 4 步（UPDATE sessions）抛错，前三步 l0/facts/events 已写。
	withDb(dbPath, (db) => {
		db.exec("CREATE TRIGGER b0a_block_sessions BEFORE UPDATE OF identity_id ON sessions BEGIN SELECT RAISE(ABORT, 'b0a injected'); END");
	});

	let thrown = null;
	try {
		await tools.get('memory_identity').execute({ action: 'approve', claimId }, { agent: { id: 's1' } });
	} catch (error) {
		thrown = error;
	}
	check('合并失败会显式抛错', thrown !== null, String(thrown?.message ?? ''));
	check('注入的失败原因透出', String(thrown?.message ?? '').includes('b0a injected'));

	check('回滚：l0 仍归 guest', countOf(dbPath, "l0 WHERE identity_id = 'guest'") === 1, String(countOf(dbPath, "l0 WHERE identity_id = 'guest'")));
	check('回滚：facts 仍归 guest', countOf(dbPath, "facts WHERE identity_id = 'guest'") === 1, String(countOf(dbPath, "facts WHERE identity_id = 'guest'")));
	check('回滚：friend 名下没有多出来的行', countOf(dbPath, "l0 WHERE identity_id = 'friend'") === 0 && countOf(dbPath, "facts WHERE identity_id = 'friend'") === 0);
	check('回滚：guest 没被标成 merged', one(dbPath, "SELECT status FROM identities WHERE id = 'guest'")?.status === 'pending_review', String(one(dbPath, "SELECT status FROM identities WHERE id = 'guest'")?.status));
	check('回滚：claim 状态回到 pending', one(dbPath, 'SELECT status FROM identity_claims WHERE id = ?', claimId)?.status === 'pending', String(one(dbPath, 'SELECT status FROM identity_claims WHERE id = ?', claimId)?.status));
	check('回滚：没有留下 merge 审计', auditOf(dbPath, 'identity.merge').length === 0, String(auditOf(dbPath, 'identity.merge').length));

	// 成功对照：移除注入后重试。这一条同时证明 claim 状态真的回滚了——
	// 如果它停在 approved/rejected，上面的 `status !== "pending"` 闸会把重试直接判 rejected。
	withDb(dbPath, (db) => db.exec('DROP TRIGGER b0a_block_sessions'));
	const retried = await tools.get('memory_identity').execute({ action: 'approve', claimId }, { agent: { id: 's1' } });
	check('重试被通过（不是 rejected）', retried.includes('已通过'), retried);
	check('重试后 l0 归 friend', countOf(dbPath, "l0 WHERE identity_id = 'friend'") === 1, String(countOf(dbPath, "l0 WHERE identity_id = 'friend'")));
	check('重试后 facts 归 friend', countOf(dbPath, "facts WHERE identity_id = 'friend'") === 1);
	check('重试后 claim 状态为 approved', one(dbPath, 'SELECT status FROM identity_claims WHERE id = ?', claimId)?.status === 'approved');
	check('重试后有一条 merge 审计', auditOf(dbPath, 'identity.merge').length === 1);
}

/* ══ T-88 身份定向过期清理：不扩大工具清理范围 ═════════════════════ */

console.log('\n== T-88. 定向过期清理：未到期事件所在 session 一根工具行都不动 ==');
{
	const { handlers, dbPath } = boot();
	// `master` 由引擎初始化时建好；`s1` 在第一次用到时自动绑定，不重复造。
	// visitor 且 purge_at 已过，才会进 `purgeExpiredL0ForIdentity`；
	// 且它名下不能有 pending 原文，否则维护会跳过这一支。
	const past = Date.now() - 1000;
	seedIdentity(dbPath, { id: 'v', name: '访客', role: 'visitor', purgeAt: past, metadata: { visitorPurge: true } });
	seedIdentity(dbPath, { id: 'f', name: '朋友', role: 'friend' });

	// S1：v 有到期事件（purge_at 已过）+ v 有未到期事件（purge_at 未来）
	seedArcEvent(dbPath, { sessionId: 'S1', identityId: 'v', seq: 1, purgeAt: past });
	seedArcEvent(dbPath, { sessionId: 'S1', identityId: 'v', seq: 2, purgeAt: Date.now() + 86400000 });
	// S2：只有 v 的未到期事件
	seedArcEvent(dbPath, { sessionId: 'S2', identityId: 'v', seq: 1, purgeAt: Date.now() + 86400000 });
	// S3：别的身份的事件
	seedArcEvent(dbPath, { sessionId: 'S3', identityId: 'f', seq: 1 });

	seedArcTool(dbPath, { sessionId: 'S1', callId: 'c1', args: '{"path":"v-到期"}' });
	seedArcTool(dbPath, { sessionId: 'S2', callId: 'c1', args: '{"path":"v-未到期"}' });
	seedArcTool(dbPath, { sessionId: 'S3', callId: 'c1', args: '{"path":"他人"}' });

	fire(handlers, 's1', userMessage(1, '触发维护。'));
	await maintain(handlers, 's1');

	check('S1 的到期事件被删', countOf(dbPath, "arc_event WHERE session_id = 'S1' AND seq = 1") === 0);
	check('S1 的未到期事件还在', countOf(dbPath, "arc_event WHERE session_id = 'S1' AND seq = 2") === 1);
	check('S1 的工具行被清（该 session 命中了到期事件）', arcToolCountIn(dbPath, 'S1') === 0, String(arcToolCountIn(dbPath, 'S1')));
	check('S2 的工具行不动（只有未到期事件，不得扩大范围）', arcToolCountIn(dbPath, 'S2') === 1, String(arcToolCountIn(dbPath, 'S2')));
	check('S3 的工具行不动', arcToolCountIn(dbPath, 'S3') === 1, String(arcToolCountIn(dbPath, 'S3')));
	check('S2 的未到期事件还在', countOf(dbPath, "arc_event WHERE session_id = 'S2'") === 1);
}

/* ══ T-94 全局过期清理：命中 session 全删，未命中不动 ══════════════ */

console.log('\n== T-94. 全局过期清理：命中 session 全删（含他身份），未命中不动 ==');
{
	const { handlers, dbPath } = boot();
	// `master` 由引擎初始化时建好；`s1` 在第一次用到时自动绑定，不重复造。
	/*
	* 两个都是 friend：`purgeExpiredL0ForIdentity` 只对 visitor 生效，所以这一
	* 组只能由全局路径处理，两条路径不会互相顶替、也就不会互相掩饰。
	*/
	seedIdentity(dbPath, { id: 'f1', name: '朋友一', role: 'friend' });
	seedIdentity(dbPath, { id: 'f2', name: '朋友二', role: 'friend' });

	const past = Date.now() - 1000;
	const future = Date.now() + 86400000;

	// G1：f1 到期 + f2 未到期（混合 session）
	seedArcEvent(dbPath, { sessionId: 'G1', identityId: 'f1', seq: 1, purgeAt: past });
	seedArcEvent(dbPath, { sessionId: 'G1', identityId: 'f2', seq: 2, purgeAt: future });
	// G2：只有 f1 的未到期事件
	seedArcEvent(dbPath, { sessionId: 'G2', identityId: 'f1', seq: 1, purgeAt: future });
	// G3：f2 的到期事件
	seedArcEvent(dbPath, { sessionId: 'G3', identityId: 'f2', seq: 1, purgeAt: past });

	seedArcTool(dbPath, { sessionId: 'G1', callId: 'c1', args: '{"path":"f1-到期"}' });
	seedArcTool(dbPath, { sessionId: 'G2', callId: 'c1', args: '{"path":"f1-未到期"}' });
	seedArcTool(dbPath, { sessionId: 'G3', callId: 'c1', args: '{"path":"f2-到期"}' });

	fire(handlers, 's1', userMessage(1, '触发维护。'));
	await maintain(handlers, 's1');

	check('G1 的到期事件被删', countOf(dbPath, "arc_event WHERE session_id = 'G1' AND identity_id = 'f1'") === 0);
	check('G1 的未到期事件还在', countOf(dbPath, "arc_event WHERE session_id = 'G1' AND identity_id = 'f2'") === 1);
	check('G1 的工具行全删（含 f2 的）', arcToolCountIn(dbPath, 'G1') === 0, String(arcToolCountIn(dbPath, 'G1')));
	check('G2 的工具行不动', arcToolCountIn(dbPath, 'G2') === 1, String(arcToolCountIn(dbPath, 'G2')));
	check('G3 的到期事件被删', countOf(dbPath, "arc_event WHERE session_id = 'G3'") === 0);
	check('G3 的工具行被删', arcToolCountIn(dbPath, 'G3') === 0, String(arcToolCountIn(dbPath, 'G3')));
	check('未到期事件本身按原规则保留', countOf(dbPath, "arc_event WHERE identity_id = 'f1'") === 1 && countOf(dbPath, "arc_event WHERE identity_id = 'f2'") === 1);
	check('没有本次到期事件的 session 一根都不动', arcToolSessions(dbPath).join(',') === 'G2', arcToolSessions(dbPath).join(','));
}

console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
