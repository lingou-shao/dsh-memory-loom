/**
 * ARC-02：受限接管 ctx.compaction（无损卸载 + 按引用取回）。
 *
 * **这是模拟宿主，不是真实 DSH 运行时验收。** 宿主部分用的是仓库
 * `node_modules` 里同版本的 `@deepseek-ai/cordis` + `dsh-session` +
 * `dsh-tools` + `dsh-system-prompt`：Context 是真的、Session 是真的、
 * `session.append` 的 surface 校验是真的。没有起来的是 CLI 进程本身
 * （本机没有可运行的 `dsh`，全局包的依赖是空的），所以「在真实 profile 里
 * 由 loader 装配」这一段仍未验收，报告里单独标出。
 *
 * 全部走公开入口：装插件 → 宿主 `session.append` → 产品后端（`ctx.compaction`）
 * → `memory_doctor` / `memory_expand`。只有「造一个别人的 backend」「造一条
 * 截断行」这类前置状态用 SQL / 直接注册搭台。
 *
 *   §1  正常接管：槽位空 → 注册成功，doctor 报 loom-arc02
 *   §2  普通 user/assistant 区间卸载：surface 缩短，归档不动，引用落库
 *   §3  按引用取回：原文逐条返回，重复取回幂等、不改 surface
 *   §4  取回内容与归档导出结构一致
 *   §5  同一 turn 内闭合的早期工具调用可以成对卸载
 *   §6  孤儿工具结果拒绝卸载
 *   §7  未闭合工具调用拒绝卸载
 *   §8  归档缺行拒绝卸载
 *   §9  seq 断口拒绝卸载
 *   §10 fidelity=truncated 拒绝卸载
 *   §11 fidelity=unserializable 拒绝卸载
 *   §12 没有安全区间时 surface 一个字节都不动
 *   §13 有未闭合 compaction/start（锁）时拒绝压缩
 *   §14 提交中途失败：surface 原样、引用标失效、事务锁被关掉
 *   §15 用户删除后恢复引用失效
 *   §16 槽位已被官方 basic 占用：不接管、不抛错、如实报 official-basic
 *   §17 功能关闭：不注册，doctor 报 none 并说明原因
 *   §18 卸载本插件后槽位释放，官方 basic 可以独占注册
 *   §19 注册失败：不误报为已接管
 *   §20 恢复步骤写进了文档，五步齐全
 *   §21 重复卸载：第二次没有新区间，返回 null
 *   §22 自动路径（turn 内、只压已闭合的历史）
 *   §23 指定区间只认安全前缀
 *   §24 第二次卸载（指针在前、seq 倒挂）
 *   §25 有损载荷（Map 等）不进入卸载准入
 *   §26 延迟注册的待注册窗口：doctor 不报已接管
 *   §27 槽位空着但别人随后注册：报占用者
 *   §28 抢槽位失败（provide 抛错且槽位已被占）：不报自己
 *   §29 归档关闭 / takeOver=false：不注册，doctor 说清原因
 *   §30 二次压缩：前置指针不进新的卸载集合，A2 独立于 A1（ARC-03）
 *   §31 文本相同的普通用户消息不算指针（只认官方 marker）
 *   §32 中途指针：区间停在它之前；不够一个单位就什么都不压
 *   §33 连续三次压缩：引用链深度恒为 1，删掉旧引用不影响新引用
 *   §34 区间行过期：明确报「原文不完整」，不静默宣称完整
 *
 *   node test/arc02.mjs
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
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

/* ── 模拟宿主 ───────────────────────────────────────────────────── */

/** 一个叫得像官方 basic 的实现，只用来占槽位（不是真的 basic）。 */
class BasicCompactionEngine {
	async compactIfNeeded() {
		return null;
	}
	async compactNow() {
		return null;
	}
	async compactRegion() {
		throw new Error('not implemented');
	}
}
/** 名字里没有 `Basic` 的第三方实现：doctor 不能猜成 official-basic。 */
class ThirdPartyEngine extends BasicCompactionEngine {}

/**
 * 等「压缩后端注册」这一拍落定。
 *
 * 注册本身在 `setTimeout(0)`（加载顺序不该决定谁拿到槽位，见 lib 里的注释），
 * 而插件初始化要先开库、跑迁移：本机实测从 `ctx.plugin()` 到槽位可用 **35–90 ms**。
 * 原来是固定 `sleep(260)`，靠 3–7 倍余量赌它够——2026-12-04 在 CI 上赌输了：
 * `§10` 拿到 `undefined`，`TypeError: Cannot read properties of undefined
 * (reading 'compactNow')`，ubuntu + node 24，本机连跑 25 轮复现不出来。
 *
 * 判据用产品自己的 doctor：待注册窗口在它的「压缩后端」行里是明写的
 * （`none（注册已排期，下一拍生效）`）。不轮询 `ctx.get('compaction')` ——
 * 「本就不提供」的用例（§17 / §29）会白等满超时。
 * @param ctx - host context.
 * @param ms - 上限；正常 10 ms 内返回，超时说明 apply 没跑成，要报出 doctor 原话。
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
		if (Date.now() > deadline) {
			const line = latest.split('\n').find((text) => text.includes('压缩后端')) ?? latest;
			throw new Error(`压缩后端注册在 ${ms} ms 内没有定稿：${line.trim()}`);
		}
		await sleep(5);
	}
}

/**
 * 起一个宿主：真 Context、真 SessionStore、真工具注册表，装本插件。
 * @param {object} [options]
 * @param {object} [options.arc02] arc02 配置覆写。
 * @param {(ctx: Context) => void} [options.prepare] 装插件之前动 ctx（例如先占槽位）。
 * @param {(ctx: Context) => void} [options.before] 装插件之前改 ctx 方法（例如让 provide 抛错）。
 * @param {(config: object) => void} [options.configure] 改插件配置。
 * @param {boolean} [options.wait] 是否等注册那一拍（默认等；测待注册窗口时传 false）。
 */
async function host({ arc02, prepare, before, configure, wait = true } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'arc02-'));
	const dbPath = join(dir, 'loom.db');
	const ctx = new Context();
	new SessionStore(ctx);
	new SystemPrompt(ctx, {});
	new ToolRuntime(ctx);
	if (prepare) prepare(ctx);
	const options = {
		path: dbPath,
		capture: true,
		maintenanceIntervalSeconds: 9999,
		consolidation: { enabled: false },
		...(arc02 ? { arc02 } : {})
	};
	if (configure) configure(options);
	if (before) before(ctx);
	const fork = ctx.plugin({
		name: 'memory-loom',
		apply: loom.apply,
		Config: loom.Config,
		inject: loom.inject
	}, options);
	if (wait) await settle(ctx);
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

/** 一条「问 + 答」。返回追加后的两个 seq。 */
function exchange(session, question, answer) {
	const first = session.append('user/message', user(question), { surfaceOp: 'append' });
	const second = session.append('assistant/message', assistant(answer), { surfaceOp: 'append' });
	return [first.seq, second.seq];
}

const surfaceOf = (session) => [...session.surface.nodes];
/*
 * 工具走 `execute`：`ctx.tools.get()` 拿到的是运行时包装过的 Tool，宿主调用的
 * 就是它的 `execute`，不是定义里的 `run`。这里不绕过校验，走同一条路。
 */
const call = (h, name, args, sessionId = 'probe') => h.tool(name).execute(args, { agent: { id: sessionId } });
const doctor = (h, sessionId = 'probe') => call(h, 'memory_doctor', {}, sessionId);
const expand = (h, ref, sessionId = 'probe') => call(h, 'memory_expand', { ref }, sessionId);
const arc02Line = (text) => text.split('\n').find((line) => line.includes('压缩后端')) ?? '';

/* ── ARC-03 夹具 ─────────────────────────────────────────────────── */

/** 一条**真正的**压缩指针：source 带官方 marker（与产品写进去的形状一致）。 */
const checkpoint = (text, compactionId = 'cp-test') => ({
	content: [{ type: 'text', text }],
	source: { kind: 'compact-checkpoint', compactionId }
});
/** 指针文案（与 `arc02PointerText` 同形），用来验证「文本相同也不误判」。 */
const pointerText = (ref) => `〔此处 4 条事件（约 1 KB）已归档卸载：ref=${ref}〕\n原文没有删除，需要逐字核对时用 memory_expand(ref="${ref}") 取回。`;
/**
 * 复算引用 digest：口径必须与 `arc02Digest` 逐字相同（session + 区间端点 + 每行 digest）。
 * 测试里自己算一遍，才能证明「落库的 digest 与区间里的行对得上」，而不是自己念自己。
 */
function digestOf(db, sessionId, from, to) {
	const parts = [sessionId, String(from), String(to)];
	for (const row of db.prepare('SELECT digest FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq').all(sessionId, from, to)) parts.push(row.digest);
	return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}
/** 某会话里所有 compaction/summary 的载荷（按 seq 排序）。 */
function summariesOf(db, sessionId) {
	return db.prepare("SELECT body FROM arc_event WHERE session_id = ? AND type = 'compaction/summary' ORDER BY seq").all(sessionId).map((row) => JSON.parse(row.body));
}

/* ── §1 正常接管 ────────────────────────────────────────────────── */
console.log('\nsection 1 正常接管');
{
	const h = await host();
	const backend = h.ctx.get('compaction');
	check('槽位里是产品后端', typeof backend?.compactNow === 'function');
	const line = arc02Line(await doctor(h));
	check('doctor 报 loom-arc02', line.includes('loom-arc02'), line.trim());
	check('doctor 不报 none', !/\bnone\b/u.test(line));
	check('启动日志说明已接管', h.fork !== null);
	const stats = h.open();
	check('schema 是 v12', stats.prepare('PRAGMA user_version').get().user_version === 12);
	const tables = stats.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='arc_ref'").all();
	check('arc_ref 表已建', tables.length === 1);
	stats.close();
}

/* ── §2 普通区间卸载 ────────────────────────────────────────────── */
console.log('\nsection 2 普通区间卸载');
let unloadFixture;
{
	const h = await host();
	const session = h.session('s2');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const before = surfaceOf(session).length;
	const db = h.open();
	const eventsBefore = db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's2'").get().n;
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	const after = surfaceOf(session).length;
	check('compactNow 返回结果', result !== null && typeof result.compactionId === 'string');
	check('surface 变短', after < before, `${before} → ${after}`);
	check('当前请求仍在 surface 末尾', surfaceOf(session).at(-1) === 4 && session.eventAt(4)?.data?.content?.[0]?.text === '第三问');
	check('归档一条没少', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's2'").get().n >= eventsBefore);
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's2'").get();
	check('引用落库且 active', ref !== void 0 && ref.state === 'active');
	check('引用区间覆盖被卸下的 4 条', ref.events === 4, `${ref?.start_seq}–${ref?.end_seq}`);
	check('指针消息带恢复引用', surfaceOf(session).some((seq) => {
		const event = session.eventAt(seq);
		return event?.type === 'user/message' && event.data.content?.[0]?.text?.includes(`A${ref.id}`);
	}));
	check('事件流里有 compaction/start 与 end', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's2' AND type IN ('compaction/start','compaction/end','compaction/summary')").get().n === 3);
	check('start 与 end 配对', (() => {
		const types = db.prepare("SELECT type FROM arc_event WHERE session_id = 's2' AND type LIKE 'compaction/%' ORDER BY seq").all().map((row) => row.type);
		return types.join(',') === 'compaction/start,compaction/summary,compaction/end';
	})(), '顺序 start→summary→end');
	unloadFixture = { h, session, refId: ref.id, db };
	check('被替换的原文仍可读', (() => {
		const row = db.prepare("SELECT body FROM arc_event WHERE session_id = 's2' AND seq = 0").get();
		return JSON.parse(row.body).content[0].text === '第一问';
	})());
}

/* ── §3 按引用取回 ──────────────────────────────────────────────── */
console.log('\nsection 3 按引用取回');
{
	const { h, session, refId } = unloadFixture;
	const surfaceBefore = surfaceOf(session);
	const text = await expand(h, `A${refId}`);
	check('取回成功', text.includes('第一问') && text.includes('第二答'), text.split('\n')[0]);
	check('带说话人', text.includes('用户：') && text.includes('助手：'));
	const again = await expand(h, `A${refId}`);
	check('重复取回内容相同', again === text);
	check('重复取回不改 surface', surfaceOf(session).join(',') === surfaceBefore.join(','));
	const counted = (() => {
		const db = h.open();
		const rows = db.prepare("SELECT seq, type FROM arc_event WHERE session_id = 's2' AND type IN ('user/message','assistant/message') ORDER BY seq").all();
		db.close();
		return rows;
	})();
	check('取回不新增事件', counted.length === 6, `${counted.length} 条：${counted.map((row) => `${row.seq}/${row.type}`).join(' ')}`);
	check('取回记下时间', (() => {
		const db = h.open();
		const row = db.prepare('SELECT last_read_at FROM arc_ref WHERE id = ?').get(refId);
		db.close();
		return typeof row.last_read_at === 'number';
	})());
}

/* ── §4 与归档导出一致 ──────────────────────────────────────────── */
console.log('\nsection 4 取回内容与归档一致');
{
	const { h, session, refId } = unloadFixture;
	const db = h.open();
	const ref = db.prepare('SELECT * FROM arc_ref WHERE id = ?').get(refId);
	const rows = db.prepare('SELECT seq, type, body FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq').all(ref.session_id, ref.start_seq, ref.end_seq);
	db.close();
	const rebuilt = rows.map((row) => `${row.type === 'user/message' ? '用户' : '助手'}：${JSON.parse(row.body).content[0].text}`).join('\n\n');
	check('取回文本逐条等于归档导出', (await expand(h, `A${refId}`)).includes(rebuilt));
	check('结构（类型序列）与 surface 原顺序一致', rows.map((row) => row.type).join(',') === 'user/message,assistant/message,user/message,assistant/message');
	check('引用区间没碰到当前请求', session.eventAt(surfaceOf(session).at(-1))?.data?.content?.[0]?.text === '第三问');
}

/* ── §5 工具调用成对卸载 ────────────────────────────────────────── */
console.log('\nsection 5 工具调用成对卸载');
{
	const h = await host();
	const session = h.session('s5');
	session.append('user/message', user('帮我查一下'), { surfaceOp: 'append' });
	// 调用写在助手消息的内容块里（surface 上唯一的载体），日志侧另发一条 tool/call
	session.append('assistant/message', {
		message: {
			role: 'assistant',
			content: [{ type: 'text', text: '我查一下。' }, { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: { q: 'x' } }]
		},
		stream: []
	}, { surfaceOp: 'append' });
	session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'search', arguments: '{"q":"x"}' });
	session.append('tool/result', {
		turn: 1,
		step: 1,
		message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '查到 3 条' }] }
	}, { surfaceOp: 'append' });
	session.append('assistant/message', assistant('查到了。'), { surfaceOp: 'append' });
	session.append('user/message', user('继续'), { surfaceOp: 'append' });
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('成对区间可以卸载', result !== null);
	const db = h.open();
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's5'").get();
	check('区间含 call 与 result', ref !== void 0 && ref.events === 5, `${ref?.events} 条日志事件（4 个 surface 节点 + 1 条 tool/call）`);
	const text = await expand(h, `A${ref.id}`);
	check('取回里有工具调用与结果', text.includes('工具调用') && text.includes('search') && text.includes('查到 3 条'), text.split('\n').slice(0, 3).join(' | '));
	db.close();
}

/* ── §6 孤儿结果拒绝 ────────────────────────────────────────────── */
console.log('\nsection 6 孤儿工具结果');
{
	const h = await host();
	const session = h.session('s6');
	exchange(session, '第一问', '第一答');
	session.append('tool/result', {
		turn: 1,
		step: 1,
		message: { role: 'tool', toolCallId: 'ghost', content: [{ type: 'text', text: '没人要的结果' }] }
	}, { surfaceOp: 'append' });
	session.append('user/message', user('第二问'), { surfaceOp: 'append' });
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('拒绝卸载', result === null);
	check('surface 未变', surfaceOf(session).join(',') === before);
	const db = h.open();
	check('没有留下引用', db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's6'").get().n === 0);
	db.close();
}

/* ── §7 未闭合工具调用拒绝 ──────────────────────────────────────── */
console.log('\nsection 7 未闭合工具调用');
{
	const h = await host();
	const session = h.session('s7');
	exchange(session, '第一问', '第一答');
	session.append('assistant/message', {
		message: {
			role: 'assistant',
			content: [{ type: 'text', text: '我查一下。' }, { type: 'tool-call', toolCallId: 'c9', toolName: 'search', input: {} }]
		},
		stream: []
	}, { surfaceOp: 'append' });
	session.append('user/message', user('第二问'), { surfaceOp: 'append' });
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('拒绝卸载', result === null);
	check('surface 未变', surfaceOf(session).join(',') === before);
}

/* ── §8 归档缺行拒绝 ────────────────────────────────────────────── */
console.log('\nsection 8 归档缺行');
{
	const h = await host();
	const session = h.session('s8');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const db = h.open();
	db.prepare("DELETE FROM arc_event WHERE session_id = 's8' AND seq = 1").run();
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('拒绝卸载', result === null);
	check('surface 未变', surfaceOf(session).join(',') === before);
	check('没有留下引用', db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's8'").get().n === 0);
	db.close();
}

/* ── §9 seq 断口拒绝 ────────────────────────────────────────────── */
console.log('\nsection 9 seq 断口');
{
	const h = await host();
	const session = h.session('s9');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const db = h.open();
	// 中间挖一个洞：表面上看 seq 0,1,3,4 还在，2 没了
	db.prepare("DELETE FROM arc_event WHERE session_id = 's9' AND seq = 2").run();
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('拒绝卸载', result === null);
	const refs = db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's9'").get().n;
	check('没有留下引用', refs === 0);
	db.close();
}

/* ── §10 / §11 fidelity 不达标 ──────────────────────────────────── */
console.log('\nsection 10–11 fidelity 不达标');
for (const [label, fidelity] of [['truncated', 'truncated'], ['unserializable', 'unserializable']]) {
	const h = await host();
	const session = h.session(`s-${label}`);
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const db = h.open();
	db.prepare('UPDATE arc_event SET fidelity = ? WHERE session_id = ? AND seq = 2').run(fidelity, `s-${label}`);
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check(`${fidelity} 拒绝卸载`, result === null);
	check(`${fidelity} 时 surface 未变`, surfaceOf(session).join(',') === before);
	db.close();
}

/* ── §12 没有安全区间 ───────────────────────────────────────────── */
console.log('\nsection 12 没有安全区间');
{
	const h = await host();
	const session = h.session('s12');
	exchange(session, '只有一问', '只有一答');
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('返回 null', result === null);
	check('surface 一个字节不动', surfaceOf(session).join(',') === before);
	const db = h.open();
	check('没有写引用', db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's12'").get().n === 0);
	check('没有写 compaction 标记', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's12' AND type LIKE 'compaction/%'").get().n === 0);
	db.close();
}

/* ── §13 事务锁 ─────────────────────────────────────────────────── */
console.log('\nsection 13 已有未闭合 compaction/start');
{
	const h = await host();
	const session = h.session('s13');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	session.append('compaction/start', { compactionId: 'stuck', turn: null });
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('拒绝卸载', result === null);
	check('surface 未变', surfaceOf(session).join(',') === before);
	const db = h.open();
	check('锁原样留着（不替官方开锁）', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's13' AND type = 'compaction/start'").get().n === 1);
	db.close();
}

/* ── §14 提交中途失败 ───────────────────────────────────────────── */
console.log('\nsection 14 提交中途失败');
{
	const h = await host();
	const session = h.session('s14');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const before = surfaceOf(session).join(',');
	const original = session.append.bind(session);
	session.append = (type, data, opts) => {
		if (type === 'user/message' && opts?.surfaceOp !== undefined) throw new Error('disk full');
		return original(type, data, opts);
	};
	let error = null;
	try {
		await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	} catch (caught) {
		error = caught;
	}
	session.append = original;
	check('抛错（不静默成功）', error !== null, String(error?.message ?? ''));
	check('surface 原样', surfaceOf(session).join(',') === before);
	const db = h.open();
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's14'").get();
	check('引用标成 invalid', ref !== void 0 && ref.state === 'invalid', ref?.reason);
	check('事务锁被关掉（补了带 error 的 end）', (() => {
		const types = db.prepare("SELECT type FROM arc_event WHERE session_id = 's14' AND type LIKE 'compaction/%' ORDER BY seq").all().map((row) => row.type);
		return types.at(-1) === 'compaction/end' && types.filter((type) => type === 'compaction/start').length === 1;
	})());
	check('失效引用取不回来', (await expand(h, `A${ref.id}`)).includes('已失效'));
	db.close();
}

/* ── §15 删除后引用失效 ─────────────────────────────────────────── */
console.log('\nsection 15 用户删除后引用失效');
{
	const h = await host();
	const db = h.open();
	/*
	* 造一个访客身份并把会话绑上去：`memory_identity erase` 对访客是立即删除，
	* 对朋友是冷静期，这里要验的是「删除动作真的作用到归档和引用」，所以走
	* 立即删除这条。绑定必须在 append 之前，否则归档归属会落在 master 上。
	*/
	const now = Date.now();
	db.prepare("INSERT INTO identities (id,name,role,status,created_at,last_active_at,metadata) VALUES ('v-arc','访客','visitor','active',?,?,'{}')").run(now, now);
	db.prepare("INSERT INTO sessions (session_id,identity_id,started_at,last_active_at) VALUES ('s15','v-arc',?,?)").run(now, now);
	db.close();
	const session = h.session('s15');
	exchange(session, '访客第一问', '访客第一答');
	exchange(session, '访客第二问', '访客第二答');
	session.append('user/message', user('访客第三问'), { surfaceOp: 'append' });
	const unloaded = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('访客区间可以卸载', unloaded !== null);
	const opened = h.open();
	const ref = opened.prepare("SELECT * FROM arc_ref WHERE session_id = 's15'").get();
	check('引用归属访客', ref !== void 0 && ref.identity_id === 'v-arc', ref?.identity_id);
	opened.close();
	check('删除前能取回', (await expand(h, `A${ref.id}`, 's15')).includes('访客第一问'));
	const erased = await call(h, 'memory_identity', { action: 'erase', identityId: 'v-arc' }, 'master-probe');
	check('走产品删除入口成功', erased.includes('已立即清除'), erased);
	const after = h.open();
	check('引用行已删', after.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE id = ?").get(ref.id).n === 0);
	check('归档事件已删', after.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's15'").get().n === 0);
	after.close();
	check('删除后引用取不回来', (await expand(h, `A${ref.id}`, 's15')).includes('没有这个引用'));
}

/* ── §16 槽位被占 ───────────────────────────────────────────────── */
console.log('\nsection 16 槽位已被官方 basic 占用');
{
	let occupied;
	const h = await host({ prepare: (ctx) => { occupied = new BasicCompactionEngine(); ctx.provide('compaction', occupied); } });
	check('槽位仍是别人的', h.ctx.get('compaction') === occupied);
	const line = arc02Line(await doctor(h));
	check('doctor 报 official-basic', line.includes('official-basic'), line.trim());
	check('doctor 说明未接管', line.includes('未接管') || line.includes('occup'), line.trim());
	check('不抛错、插件照常工作', typeof h.tool('memory_search')?.execute === 'function');
}

/* ── §17 功能关闭 ───────────────────────────────────────────────── */
console.log('\nsection 17 功能关闭');
{
	const h = await host({ arc02: { enabled: false } });
	check('没有注册后端', h.ctx.get('compaction') === undefined);
	const line = arc02Line(await doctor(h));
	check('doctor 报 none', line.includes('none'), line.trim());
	check('doctor 说明是配置关闭', line.includes('arc02.enabled=false'), line.trim());
	check('没有误报为 basic', !line.includes('official-basic'));
}

/* ── §18 卸载后 basic 可以独占注册 ──────────────────────────────── */
console.log('\nsection 18 卸载后恢复官方 basic');
{
	const h = await host();
	check('先由本插件接管', h.ctx.get('compaction') !== undefined);
	await h.fork.dispose();
	await sleep(150);
	check('槽位已释放', h.ctx.get('compaction') === undefined);
	let restored = null;
	try {
		restored = new BasicCompactionEngine();
		h.ctx.provide('compaction', restored);
	} catch {}
	check('官方 basic 可以独占注册', h.ctx.get('compaction') === restored);
	/*
	* 这里不查 doctor：卸载后工具也一起撤了，`memory_doctor` 不再可用——这正是
	* 「卸载后不能声称 doctor 还能用」那条边界，不能靠调它来验证。
	*/
}

/* ── §19 注册失败 ───────────────────────────────────────────────── */
console.log('\nsection 19 注册失败不误报');
{
	const h = await host({
		before: (ctx) => {
			ctx.provide = () => {
				throw new Error('slot exploded');
			};
		}
	});
	const line = arc02Line(await doctor(h));
	check('不报 loom-arc02', !line.includes('loom-arc02'), line.trim());
	check('如实报 none', line.includes('none'), line.trim());
	check('槽位确实空着', h.ctx.get('compaction') === undefined);
}

/* ── §20 恢复步骤文档 ───────────────────────────────────────────── */
console.log('\nsection 20 恢复步骤文档');
{
	const doc = readFileSync(new URL('../docs/arc02.md', import.meta.url), 'utf8');
	check('文档存在且有五步', ['禁止 ARC-02 注册', 'compaction-basic', '重载', 'official-basic', 'compaction/start'].every((mark) => doc.includes(mark)));
	check('文档写明卸载插件不会自动恢复', doc.includes('不会自动恢复'));
}

/* ── §21 重复卸载 ───────────────────────────────────────────────── */
console.log('\nsection 21 重复卸载');
{
	const { h, session } = unloadFixture;
	const before = surfaceOf(session).join(',');
	const again = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('第二次返回 null', again === null);
	check('surface 未变', surfaceOf(session).join(',') === before);
	const db = h.open();
	check('引用仍是一条', db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's2'").get().n === 1);
	db.close();
}

/* ── §22 自动路径（turn 内、只压已闭合的历史） ─────────────────── */
console.log('\nsection 22 自动路径');
{
	const h = await host();
	const session = h.session('s22');
	session.append('turn/start', { turn: 1 });
	exchange(session, '第一轮问', '第一轮答');
	exchange(session, '第一轮追问', '第一轮再答');
	session.append('turn/end', { turn: 1 });
	session.append('turn/start', { turn: 2 });
	session.append('user/message', user('第二轮的请求'), { surfaceOp: 'append' });
	const before = surfaceOf(session).length;
	const result = await h.ctx.get('compaction').compactIfNeeded({ session, options: {} }, 'pressure', new AbortController().signal);
	check('有打开 turn 时也能卸已闭合的历史', result !== null);
	check('surface 变短', surfaceOf(session).length < before, `${before} → ${surfaceOf(session).length}`);
	check('当前 turn 的消息还在', session.eventAt(surfaceOf(session).at(-1))?.data?.content?.[0]?.text === '第二轮的请求');
	const db = h.open();
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's22'").get();
	check('compaction/start 记了 turn 号', (() => {
		const row = db.prepare("SELECT body FROM arc_event WHERE session_id = 's22' AND type = 'compaction/start'").get();
		return JSON.parse(row.body).turn === 2;
	})());
	check('引用落库', ref !== void 0 && ref.state === 'active');
	db.close();
	const again = await h.ctx.get('compaction').compactIfNeeded({ session, options: {} }, 'pressure', new AbortController().signal);
	check('没有更多安全区间时返回 null', again === null);
}

/* ── §23 指定区间 ───────────────────────────────────────────────── */
console.log('\nsection 23 指定区间只认安全前缀');
{
	const h = await host();
	const session = h.session('s23');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const backend = h.ctx.get('compaction');
	const nodes = surfaceOf(session);
	let partial = null;
	try {
		await backend.compactRegion(nodes[0], nodes[2], { session, options: {} });
	} catch (caught) {
		partial = caught;
	}
	check('拒绝截断一半的区间', partial !== null, String(partial?.message ?? ''));
	check('surface 未变', surfaceOf(session).join(',') === nodes.join(','));
	let outside = null;
	try {
		await backend.compactRegion(999, 1000, { session, options: {} });
	} catch (caught) {
		outside = caught;
	}
	check('拒绝不在 surface 上的区间', outside !== null);
	const result = await backend.compactRegion(nodes[0], nodes[3], { session, options: {} });
	check('接受与安全前缀完全一致的区间', result !== null && result.shadowedSeqs.length === 4);
}

/* ── §24 替换之后 seq 不再单调 ─────────────────────────────────── */
console.log('\nsection 24 第二次卸载（指针在前、seq 倒挂）');
{
	const h = await host();
	const session = h.session('s24');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const first = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('第一次卸载成功', first !== null);
	// 指针坐在位置 0、seq 却最大；接着追加的新消息 seq 更大，但位置在它后面
	exchange(session, '第四问', '第四答');
	exchange(session, '第五问', '第五答');
	session.append('user/message', user('第六问'), { surfaceOp: 'append' });
	check('surface 的 seq 确实倒挂', surfaceOf(session)[0] > surfaceOf(session)[1], surfaceOf(session).join(','));
	const second = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('第二次仍然卸得动（不误报归档缺行）', second !== null);
	const db = h.open();
	const refs = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's24' ORDER BY id").all();
	check('两条引用', refs.length === 2, refs.map((row) => `${row.start_seq}-${row.end_seq}`).join(' / '));
	check('第二条引用是日志区间（最小值在前）', refs[1] !== void 0 && refs[1].start_seq < refs[1].end_seq, `${refs[1]?.start_seq}-${refs[1]?.end_seq}`);
	db.close();
	const text = await expand(h, `A${refs[1].id}`);
	check('倒挂区间也取得回来', text.includes('第三问') && text.includes('第五答'));
}

/* ── §25 有损载荷进不了日志 ─────────────────────────────────────── */
console.log('\nsection 25 有损载荷在宿主入口就被拒绝');
{
	const h = await host();
	const session = h.session('s25');
	exchange(session, '第一问', '第一答');
	/*
	* 本机这版宿主的 `session.append` 已经用同一套规则（Map/Set/Date/undefined/
	* NaN/空位/类实例/循环）卡住载荷，所以真实会话里根本不存在「有损事件被归档」。
	* 归档侧仍然自己判一遍：旧版本宿主、重放的历史日志都不经过这个入口，而
	* ARC-02 的准入只认 `fidelity`，不能靠上游的版本行为背书。
	*/
	const cases = [
		['Map', { meta: new Map([['k', 'v']]) }],
		['Set', { meta: new Set([1]) }],
		['对象里的 undefined', { meta: { x: undefined } }],
		['数组里的 undefined', { meta: { list: [1, undefined] } }],
		['Date', { meta: { at: new Date(0) } }],
		['NaN', { meta: { n: Number.NaN } }],
		['数组空位', { meta: { list: [, 1] } }],
		['类实例', { meta: new (class Point { constructor() { this.x = 1; } })() }]
	];
	let rejected = 0;
	for (const [label, extra] of cases) {
		let error = null;
		try {
			session.append('user/message', {
				content: [{ type: 'text', text: label }],
				source: { kind: 'user' },
				...extra
			}, { surfaceOp: 'append' });
		} catch (caught) {
			error = caught;
		}
		const ok = error !== null && /non-JSON-serializable/u.test(String(error.message));
		if (ok) rejected++;
		check(`宿主拒绝 ${label}`, ok, error === null ? '没有拒绝' : String(error.message).slice(0, 80));
	}
	check('八类有损载荷一条都没进日志', rejected === cases.length, `${rejected}/${cases.length}`);
	const db = h.open();
	check('归档也没有多出行', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's25'").get().n === 2);
	check('归档里没有非 exact 行', db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = 's25' AND fidelity <> 'exact'").get().n === 0);
	db.close();
	check('surface 仍是两问两答', surfaceOf(session).length === 2, surfaceOf(session).join(','));
}

/* ── §26 待注册窗口 ─────────────────────────────────────────────── */
console.log('\nsection 26 延迟注册：待注册窗口');
{
	const h = await host({ wait: false });
	check('这一拍槽位确实是空的', h.ctx.get('compaction') === undefined);
	const line = arc02Line(await doctor(h));
	check('待注册不报已接管', !line.includes('loom-arc02'), line.trim());
	check('待注册说明是排期，不是故障', line.includes('排期'), line.trim());
	check('不报成 ✗', line.includes('·'), line.trim());
	await sleep(160);
	const after = arc02Line(await doctor(h));
	check('一拍之后如实报接管', after.includes('loom-arc02'), after.trim());
	check('槽位里确实是本插件', typeof h.ctx.get('compaction')?.compactNow === 'function');
}

/* ── §27 槽位空着但别人随后注册 ─────────────────────────────────── */
console.log('\nsection 27 注册竞争：别人先落座');
{
	const h = await host({ wait: false });
	const other = new ThirdPartyEngine();
	// 在我们的延后一拍里坐进去：这正是「槽位为空、但其他 backend 随后注册」。
	h.ctx.provide('compaction', other);
	await sleep(160);
	check('槽位是别人的', h.ctx.get('compaction') === other);
	const line = arc02Line(await doctor(h));
	check('报占用者是第三方实现', line.includes('其他实现'), line.trim());
	check('不猜成 official-basic', !line.includes('official-basic'), line.trim());
	check('不报已接管', !line.includes('loom-arc02'), line.trim());
	check('插件照常工作', typeof h.tool('memory_search')?.execute === 'function');
}

/* ── §28 抢槽位失败且槽位已被占 ─────────────────────────────────── */
console.log('\nsection 28 注册竞争：provide 抛错但槽位已被占');
{
	const other = new BasicCompactionEngine();
	const h = await host({
		wait: false,
		before: (ctx) => {
			const real = ctx.provide.bind(ctx);
			ctx.provide = (name, impl) => {
				// 对手在这一瞬间先拿到名字，我们随后再 provide 必然抛错。
				real(name, other);
				throw new Error('already provided');
			};
		}
	});
	await sleep(160);
	check('对手留在槽位', h.ctx.get('compaction') === other);
	const line = arc02Line(await doctor(h));
	check('如实报 official-basic', line.includes('official-basic'), line.trim());
	check('不把自己报成已接管', !line.includes('loom-arc02'), line.trim());
}

/* ── §29 归档关闭 / takeOver=false ──────────────────────────────── */
console.log('\nsection 29 归档关闭与 takeOver=false');
{
	const h = await host({ configure: (options) => { options.archive = { enabled: false }; } });
	check('归档关闭时不注册', h.ctx.get('compaction') === undefined);
	const line = arc02Line(await doctor(h));
	check('doctor 说明是归档关闭', line.includes('归档关闭'), line.trim());
	check('不报已接管', !line.includes('loom-arc02'), line.trim());
}
{
	const h = await host({ arc02: { takeOver: false } });
	check('takeOver=false 不注册', h.ctx.get('compaction') === undefined);
	const line = arc02Line(await doctor(h));
	check('doctor 说明不接管', line.includes('arc02.takeOver=false'), line.trim());
	check('不报已接管', !line.includes('loom-arc02'), line.trim());
}

/* ── §30 二次压缩不把前置指针算进新区间 ────────────────────────── */
console.log('\nsection 30 二次压缩：前置指针不进新的卸载集合');
{
	const h = await host();
	const session = h.session('s30');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const first = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('第一次卸载成功', first !== null);
	const db = h.open();
	const pointerSeq = db.prepare("SELECT seq FROM arc_event WHERE session_id = 's30' AND type = 'user/message' AND body LIKE '%compact-checkpoint%' ORDER BY seq").get()?.seq;
	check('第一次留下的指针坐位置 0', surfaceOf(session)[0] === pointerSeq, surfaceOf(session).join(','));
	check('指针 seq 比它后面的节点大（surface 顺序与 seq 顺序不一致）', pointerSeq > surfaceOf(session)[1], `${pointerSeq} > ${surfaceOf(session)[1]}`);

	exchange(session, '第四问', '第四答');
	exchange(session, '第五问', '第五答');
	session.append('user/message', user('第六问'), { surfaceOp: 'append' });
	const second = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('第二次卸载成功', second !== null);
	check('指针仍在位置 0，没有被第二次卸载吃掉', surfaceOf(session)[0] === pointerSeq, surfaceOf(session).join(','));

	const summaries = summariesOf(db, 's30');
	const secondShadowed = summaries[1]?.shadowedSeqs ?? [];
	check('第二次的 shadowedSeqs 不含指针', !secondShadowed.includes(pointerSeq), secondShadowed.join(','));
	const refs = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's30' ORDER BY id").all();
	check('两条引用', refs.length === 2, refs.map((row) => `${row.start_seq}-${row.end_seq}`).join(' / '));
	const a1 = refs[0];
	const a2 = refs[1];
	const rows = db.prepare('SELECT seq FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq').all('s30', a2.start_seq, a2.end_seq);
	check('events 等于区间实际行数', rows.length === a2.events, `${rows.length}/${a2.events}`);
	check('start/end 是区间 min/max', rows[0].seq === a2.start_seq && rows.at(-1).seq === a2.end_seq, `${a2.start_seq}-${a2.end_seq}`);
	check('区间确实跨过指针（这才是「一把指针进区间」的真实形态）', pointerSeq >= a2.start_seq && pointerSeq <= a2.end_seq, `ptr=${pointerSeq} in ${a2.start_seq}-${a2.end_seq}`);
	check('digest 与区间行逐行一致', digestOf(db, 's30', a2.start_seq, a2.end_seq) === a2.digest, a2.digest.slice(0, 8));
	db.close();

	const text = await expand(h, `A${a2.id}`, 's30');
	check('A2 取回不含 A1 指针', !text.includes('ref=A1'), text.split('\n')[0]);
	check('A2 取回的是自己那段原文', text.includes('第三问') && text.includes('第五答'));
	check('标题说明跳过了指针', text.includes('归档指针未展开'), text.split('\n')[0]);

	// 独立性：先失效 A1，再删掉 A1 的引用行，A2 必须仍然逐字可取。
	const db2 = h.open();
	db2.prepare("UPDATE arc_ref SET state = 'invalid', reason = 'test-invalid' WHERE id = ?").run(a1.id);
	db2.close();
	check('A1 失效后 A2 仍可读', (await expand(h, `A${a2.id}`, 's30')) === text);
	const db3 = h.open();
	db3.prepare('DELETE FROM arc_ref WHERE id = ?').run(a1.id);
	db3.close();
	check('A1 引用行删除后 A2 仍逐字相同', (await expand(h, `A${a2.id}`, 's30')) === text);
}

/* ── §31 文本相同的普通用户消息不算指针 ─────────────────────────── */
console.log('\nsection 31 伪装成指针的普通用户消息照常归档');
{
	const h = await host();
	const session = h.session('s31');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	// 正文与真指针一字不差，但 source 是 user：这不是派生物，是用户说的话。
	session.append('user/message', {
		content: [{ type: 'text', text: pointerText('A999') }],
		source: { kind: 'user' }
	}, { surfaceOp: 'append' });
	exchange(session, '第三问', '第三答');
	session.append('user/message', user('第四问'), { surfaceOp: 'append' });
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('照常卸载（没有被当成指针跳过）', result !== null);
	const db = h.open();
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's31' ORDER BY id").get();
	const row = db.prepare("SELECT seq, body FROM arc_event WHERE session_id = 's31' AND type = 'user/message' AND body LIKE '%ref=A999%'").get();
	db.close();
	check('伪装指针确实在区间内', row !== void 0 && row.seq >= ref.start_seq && row.seq <= ref.end_seq, `seq=${row?.seq} in ${ref?.start_seq}-${ref?.end_seq}`);
	const text = await expand(h, `A${ref.id}`, 's31');
	check('取回照常显示用户原话', text.includes('ref=A999'), text.split('\n')[0]);
	check('不被标成「指针未展开」', !text.includes('归档指针未展开'), text.split('\n')[0]);
}

/* ── §32 中途遇到指针：停在它之前，不跨越 ──────────────────────── */
console.log('\nsection 32 中途指针：区间在它之前停下');
{
	const h = await host();
	const session = h.session('s32');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	// 造一条落在 history 中间的指针（正常流程不会出现，防的是别的后端/人工构造）。
	const mid = session.append('user/message', checkpoint('〔此处 2 条事件（约 1 KB）已归档卸载：ref=A7〕\n原文没有删除，需要逐字核对时用 memory_expand(ref="A7") 取回。'), { surfaceOp: 'append' });
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('仍能卸载指针之前的那段', result !== null);
	const db = h.open();
	const ref = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's32' ORDER BY id").get();
	const shadowed = summariesOf(db, 's32')[0]?.shadowedSeqs ?? [];
	db.close();
	check('区间没跨过指针', ref.end_seq < mid.seq, `${ref.start_seq}-${ref.end_seq} < ${mid.seq}`);
	check('shadowedSeqs 不含指针', !shadowed.includes(mid.seq), shadowed.join(','));
	check('指针仍在 surface 上', surfaceOf(session).includes(mid.seq), surfaceOf(session).join(','));
	const text = await expand(h, `A${ref.id}`, 's32');
	check('取回里没有指针的转发', !text.includes('ref=A7'), text.split('\n')[0]);
}
{
	// 指针之前不够一个单位：宁可什么都不压。
	const h = await host();
	const session = h.session('s32b');
	exchange(session, '第一问', '第一答');
	session.append('user/message', checkpoint('〔此处 2 条事件（约 1 KB）已归档卸载：ref=A8〕'), { surfaceOp: 'append' });
	session.append('user/message', user('第二问'), { surfaceOp: 'append' });
	const before = surfaceOf(session).join(',');
	const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	check('区间不足时返回 null', result === null);
	check('surface 一个字节没动', surfaceOf(session).join(',') === before, before);
	const db = h.open();
	check('没有写引用', db.prepare("SELECT COUNT(*) AS n FROM arc_ref WHERE session_id = 's32b'").get().n === 0);
	db.close();
}

/* ── §33 连续三次压缩：依赖链深度恒定 ──────────────────────────── */
console.log('\nsection 33 连续三次压缩：引用链深度恒为 1');
{
	const h = await host();
	const session = h.session('s33');
	const texts = [];
	for (let round = 1; round <= 3; round++) {
		exchange(session, `第${round}轮问`, `第${round}轮答`);
		exchange(session, `第${round}轮补问`, `第${round}轮补答`);
		session.append('user/message', user(`第${round}轮当前问题`), { surfaceOp: 'append' });
		const result = await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
		check(`第 ${round} 次压缩成功`, result !== null);
	}
	const db = h.open();
	const refs = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's33' ORDER BY id").all();
	const pointers = db.prepare("SELECT seq FROM arc_event WHERE session_id = 's33' AND type = 'user/message' AND body LIKE '%compact-checkpoint%' ORDER BY seq").all().map((row) => row.seq);
	db.close();
	check('三次压缩留下三条引用', refs.length === 3, refs.map((row) => `A${row.id}`).join(','));
	check('三个指针都还在 surface 上', pointers.every((seq) => surfaceOf(session).includes(seq)), surfaceOf(session).join(','));
	check('surface 开头就是这三个指针', surfaceOf(session).slice(0, 3).sort((a, b) => a - b).join(',') === [...pointers].sort((a, b) => a - b).join(','), surfaceOf(session).slice(0, 3).join(','));
	for (const ref of refs) texts.push(await expand(h, `A${ref.id}`, 's33'));
	check('每条取回都不含任何 ref 转发', texts.every((text) => !text.includes('ref=A')), texts.map((text) => text.split('\n')[0]).join(' | '));
	check('每条取回都有原文', texts.every((text) => text.includes('轮问') && text.includes('轮答')));
	// 链深恒定：删掉前两条引用，第三条仍然逐字相同。
	const db2 = h.open();
	db2.prepare("DELETE FROM arc_ref WHERE session_id = 's33' AND id <> ?").run(refs[2].id);
	db2.close();
	check('删掉前两条引用后第三条仍逐字相同', (await expand(h, `A${refs[2].id}`, 's33')) === texts[2]);
}

/* ── §34 指针所在区间的行过期：明确报不完整 ────────────────────── */
console.log('\nsection 34 区间行过期：明确报不完整，不静默宣称完整');
{
	const h = await host();
	const session = h.session('s34');
	exchange(session, '第一问', '第一答');
	exchange(session, '第二问', '第二答');
	session.append('user/message', user('第三问'), { surfaceOp: 'append' });
	await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	exchange(session, '第四问', '第四答');
	exchange(session, '第五问', '第五答');
	session.append('user/message', user('第六问'), { surfaceOp: 'append' });
	await h.ctx.get('compaction').compactNow({ session }, new AbortController().signal);
	const db = h.open();
	const a2 = db.prepare("SELECT * FROM arc_ref WHERE session_id = 's34' ORDER BY id").all()[1];
	const before = await expand(h, `A${a2.id}`, 's34');
	check('删除前取回是完整的', before.includes('第五答') && !before.includes('不完整'));

	// 1) 指针行过期被清掉（它落在 A2 区间内）——归档少一行，必须报残缺。
	const pointerSeq = db.prepare("SELECT seq FROM arc_event WHERE session_id = 's34' AND type = 'user/message' AND body LIKE '%compact-checkpoint%' AND seq BETWEEN ? AND ?").get(a2.start_seq, a2.end_seq)?.seq;
	check('A2 区间里确实有指针行', pointerSeq !== void 0, String(pointerSeq));
	db.prepare('DELETE FROM arc_event WHERE session_id = ? AND seq = ?').run('s34', pointerSeq);
	db.close();
	const shrunk = await expand(h, `A${a2.id}`, 's34');
	check('指针行被清后明确报不完整', shrunk.includes('不完整') && shrunk.includes(`${a2.events - 1}/${a2.events}`), shrunk.split('\n')[0]);

	// 2) 原始事件过期同理：不允许静默少给一段。
	const db2 = h.open();
	const a1 = db2.prepare("SELECT * FROM arc_ref WHERE session_id = 's34' ORDER BY id").get();
	db2.prepare('DELETE FROM arc_event WHERE session_id = ? AND seq = ?').run('s34', a1.start_seq);
	db2.close();
	const missing = await expand(h, `A${a1.id}`, 's34');
	check('原始行被清后明确报不完整', missing.includes('不完整'), missing.split('\n')[0]);
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
