/**
 * D1-F2：三条**真实读取路径** + 块渲染 + 逾期计数 + `nudged_at` 保护
 * （真实引擎、临时库、真实产品入口）。
 *
 * 与 `test/d1-promisor.mjs` 的分工：那个文件从源码里逐字取 SQL，验的是**判据本身**；
 * 这个文件走产品的公开入口——`apply()` 装上插件，然后调注册出来的工具与
 * `systemPrompt.context` 的 `text()`——验的是**真实调用里执行了带过滤的 SQL、
 * 返回了符合口径的行、写没写 `nudged_at`**。
 *
 * 不新增公开导出：`MemoryStore` / `MemoryEngine` 仍然不导出，测试通过宿主桩
 * （logger / tools / systemPrompt / effect）拿到插件注册的对象。
 *
 * SQL 观测靠包装 `DatabaseSync.prototype.prepare` 与 `StatementSync.prototype.all`，
 * 记下「哪条 SQL 被真实执行、返回了哪些行」。这是观测量具，不改产品代码路径。
 *
 *   node test/d1f1-real.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

let failures = 0;
const check = (label, ok, detail = '') => {
	if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
	else {
		failures++;
		console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
	}
};

/* ── 0. 真实执行记录 ─────────────────────────────────────────────── */

const trace = [];
const sqlOfStmt = new WeakMap();
const origPrepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function prepare(sql) {
	const stmt = origPrepare.call(this, sql);
	sqlOfStmt.set(stmt, sql);
	return stmt;
};
const origAll = StatementSync.prototype.all;
StatementSync.prototype.all = function all(...args) {
	const rows = origAll.apply(this, args);
	trace.push({ sql: sqlOfStmt.get(this) ?? '', rows });
	return rows;
};

const { Config, apply } = await import(new URL('../lib/index.js', import.meta.url));

/* ── 1. 宿主桩 + 安装 ────────────────────────────────────────────── */

const dir = mkdtempSync(join(tmpdir(), 'd1f2-real-'));
const dbPath = join(dir, 'loom.db');

const tools = new Map();
const handlers = new Map();
const disposers = [];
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
		if (typeof dispose === 'function') disposers.push(dispose);
		return noop;
	},
	get: () => undefined
};

const config = Config({ path: dbPath });
/* 名额放到 12：逾期配额 6 = 1 条 user + 5 条未确认，刚好让五种未确认输入都进块，
   同时计划区还有空位（中性栏的 room 才不为 0）。 */
config.retrieval.maxPlans = 12;
config.retrieval.planNudgeDays = 0;

apply(ctx, config);

/* ── 2. 数据（identity = master，与无 session 时的身份回落一致） ──── */

const db = new DatabaseSync(dbPath);
const now = Date.now();
const ins = db.prepare(`INSERT INTO facts
  (identity_id, text, tokens, kind, source, base, stability, stability_max,
   last_access_at, created_at, updated_at, expires_at, status, evidence)
  VALUES ('master', ?, ?, 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, ?, ?)`);
const add = (text, evidence, expires, created = expires, status = 'active') =>
	ins.run(text, text, now, created, created, expires, status, evidence);
const EV = (p) => JSON.stringify({ promisor: p });

/* 逾期：助手/双方/不明/坏 JSON/非法 的期限都排在用户行前面。 */
add('A1 助手承诺-逾期', EV('assistant'), now - 5000);
add('B1 双方义务-逾期', EV('both'), now - 4900);
add('N1 主体不明-逾期', EV('unknown'), now - 4800);
add('X1 坏JSON-逾期', '{broken', now - 4700);
add('T1 非法team-逾期', EV('team'), now - 4600);
add('T2 非法123-逾期', JSON.stringify({ promisor: 123 }), now - 4500);
add('T3 大写USER-逾期', EV('USER'), now - 4400);
add('U1 用户计划-逾期', EV('user'), now - 4000);
add('M1 无promisor-逾期', '{}', now - 3900);
/* disputed：同样是 user、同样过期，但不在 active 范围 ⇒ 不进列表、不进计数。 */
add('D1 用户-disputed', EV('user'), now - 3000, now - 3000, 'disputed');
/* 未到期 */
add('A2 助手承诺-未到期', EV('assistant'), now + 1000, now - 3000);
add('U2 用户计划-未到期', EV('user'), now + 2000, now - 2000);

const TOTAL_PLANS = db.prepare("SELECT COUNT(*) AS n FROM facts WHERE kind = 'plan'").get().n;
const NEUTRAL = ['X1 坏JSON-逾期', 'T1 非法team-逾期', 'T2 非法123-逾期', 'T3 大写USER-逾期', 'M1 无promisor-逾期'];

const nudgeSnapshot = () =>
	new Map(db.prepare('SELECT text, nudged_at FROM facts').all().map((r) => [r.text, r.nudged_at]));
const nudgedBefore = nudgeSnapshot();

/* ── 3. 真实块渲染（overduePlans + openPlans + 中性栏） ───────────── */

const agentContexts = [];
const agent = {
	id: 's1',
	ctx: {
		systemPrompt: {
			section: () => noop,
			context: (descriptor) => {
				agentContexts.push(descriptor);
				return noop;
			}
		}
	}
};
for (const fn of handlers.get('agent/created') ?? []) fn({ agent });

const memoryBlock = agentContexts.find((c) => c.name.startsWith('memory-loom:memory:'));
if (memoryBlock === undefined) throw new Error('没有拿到 memory 块');
const blockText = memoryBlock.text();
const nudgedAfter = nudgeSnapshot();

const section = (title) => {
	const m = new RegExp(`【${title}】\\n([\\s\\S]*?)(?:\\n【|$)`).exec(blockText);
	return m === null ? '' : m[1];
};
const planSection = section('你说过要做的事');
const neutralSection = section('有记录但责任主体未确认');

console.log('D1-F2：真实读取路径、中性栏与 nudged_at 保护\n');
console.log(`sqlite ${db.prepare('SELECT sqlite_version() AS v').get().v} · 计划 ${TOTAL_PLANS} 条\n`);

console.log('1：块渲染——用户计划区只放 user');
check('用户逾期计划在「你说过要做的事」里', planSection.includes('U1 用户计划-逾期'), planSection.slice(0, 60));
check('用户未到期计划仍在（没有整体消失）', planSection.includes('U2 用户计划-未到期'));
check(
	'助手/双方/不明三种主体哪个区都不进',
	!blockText.includes('A1 助手承诺-逾期') && !blockText.includes('A2 助手承诺-未到期') &&
		!blockText.includes('B1 双方义务-逾期') && !blockText.includes('N1 主体不明-逾期')
);
check(
	'未确认行不在「你说过要做的事」里',
	!['X1', 'T1', 'T2', 'T3', 'M1'].some((t) => planSection.includes(t)) && !planSection.includes('D1'),
	planSection.slice(0, 80)
);

console.log('\n2：块渲染——中性栏');
check('中性栏存在', neutralSection !== '', neutralSection.split('\n')[0] ?? '(空)');
check(
	'五条未确认行都在中性栏',
	NEUTRAL.every((t) => neutralSection.includes(t)),
	JSON.stringify(NEUTRAL.filter((t) => !neutralSection.includes(t)))
);
check(
	'中性行写明「记录存在，责任主体未确认」',
	neutralSection.split('\n').filter((l) => l.startsWith('- ')).every((l) => l.includes('记录存在，责任主体未确认')),
	neutralSection.split('\n')[0]
);
check(
	'中性栏不出现「已到期」与追问指令',
	!neutralSection.includes('已到期') && !neutralSection.includes('后来成了吗') && !neutralSection.includes('memory_resolve'),
	neutralSection.split('\n').filter((l) => l.includes('已到期') || l.includes('memory_resolve')).join(' | ') || '(无)'
);
check(
	'中性栏不出现用户计划行（不把 user 行错放进未确认）',
	!neutralSection.includes('U1 用户计划-逾期') && !neutralSection.includes('U2 用户计划-未到期')
);

console.log('\n3：SQL 真的被 prepare + all 执行了，且两段都跑过');
const planRuns = () => {
	const rows = trace
		.filter((e) => e.sql.includes('SELECT * FROM facts') && e.sql.includes("kind = 'plan'"))
		.filter((e) => e.sql.includes("json_type(evidence, '$.promisor')"));
	return {
		all: rows,
		overdue: rows.filter((e) => e.sql.includes('COALESCE(nudged_at, 0) ASC')),
		open: rows.filter((e) => e.sql.includes('ORDER BY expires_at IS NULL, expires_at ASC')),
		recent: rows.filter((e) => e.sql.includes('ORDER BY created_at DESC, id DESC'))
	};
};
const first = planRuns();
const pass1Runs = first.overdue.filter((e) => e.sql.includes(`= 'user' THEN 1`));
const pass2Runs = first.overdue.filter((e) => e.sql.includes(`IN ('user', 'assistant', 'both', 'unknown') THEN 0`));
check('overduePlans 的 SQL 执行过', first.overdue.length > 0, `${first.overdue.length} 次`);
check('openPlans 的 SQL 执行过', first.open.length > 0, `${first.open.length} 次`);
check(
	'两段都真的跑过（正向判据 + 未确认判据各至少一次）',
	pass1Runs.length > 0 && pass2Runs.length > 0,
	`PASS1 ${pass1Runs.length} 次 / PASS2 ${pass2Runs.length} 次`
);
check(
	'每条计划 SQL 都带 CASE 顺序分支（没有裸 json_extract）',
	first.all.every((e) => e.sql.includes('CASE') && e.sql.includes('json_valid(evidence) = 0')),
	`${first.all.length} 条`
);
check(
	'PASS1 真实返回的只有 user 行',
	pass1Runs.flatMap((e) => e.rows).every((r) => {
		try {
			return JSON.parse(r.evidence).promisor === 'user';
		} catch {
			return false;
		}
	}),
	JSON.stringify([...new Set(pass1Runs.flatMap((e) => e.rows.map((r) => r.text)))])
);
check(
	'PASS2 真实返回的全是未确认行（不含三种硬排除）',
	pass2Runs.flatMap((e) => e.rows).every((r) => !['A1 助手承诺-逾期', 'B1 双方义务-逾期', 'N1 主体不明-逾期'].includes(r.text)),
	JSON.stringify([...new Set(pass2Runs.flatMap((e) => e.rows.map((r) => r.text)))])
);

console.log('\n4：nudged_at 写入保护');
check(
	'块渲染前所有行都没有 nudged_at',
	[...nudgedBefore.values()].every((v) => v === null),
	`${nudgedBefore.size} 行`
);
check(
	'user 逾期行被打了戳（追问入口仍然工作）',
	nudgedAfter.get('U1 用户计划-逾期') !== null,
	String(nudgedAfter.get('U1 用户计划-逾期'))
);
for (const t of NEUTRAL) {
	check(`${t}：nudged_at 未变化`, nudgedAfter.get(t) === nudgedBefore.get(t), `${nudgedBefore.get(t)} → ${nudgedAfter.get(t)}`);
}
check(
	'助手/双方/不明/disputed 四种行也未被写戳',
	['A1 助手承诺-逾期', 'A2 助手承诺-未到期', 'B1 双方义务-逾期', 'N1 主体不明-逾期', 'D1 用户-disputed'].every(
		(t) => nudgedAfter.get(t) === null
	)
);
check(
	'evidence 一行未改（读侧不写库）',
	db.prepare("SELECT text, evidence FROM facts WHERE text IN ('X1 坏JSON-逾期','M1 无promisor-逾期','T1 非法team-逾期')").all()
		.every((r) => ['{broken', '{}', EV('team')].includes(r.evidence))
);

/* ── 5. memory_search 的进度分支（顺带跑 recentPlans） ────────────── */

const search = tools.get('memory_search');
console.log('\n5：进度分支（recentPlans）与三条路径齐全');
check('memory_search 已注册', search !== undefined);
if (search !== undefined) {
	await search.execute({ query: '用户计划逾期那件事后来办成了吗' }, { agent });
	const after = planRuns();
	check('recentPlans 的 SQL 执行过（进度分支 planOutcomesOf）', after.recent.length > 0, `${after.recent.length} 次`);
	check(
		'三条路径都被真实调用过一遍',
		after.overdue.length > 0 && after.open.length > 0 && after.recent.length > 0,
		`overdue ${after.overdue.length} / open ${after.open.length} / recent ${after.recent.length}`
	);
	const recentTexts = after.recent.flatMap((e) => e.rows.map((r) => r.text));
	check(
		'recentPlans 真实返回的行不含助手/双方/不明',
		recentTexts.every((t) => !['A1 助手承诺-逾期', 'A2 助手承诺-未到期', 'B1 双方义务-逾期', 'N1 主体不明-逾期'].includes(t)),
		JSON.stringify([...new Set(recentTexts)])
	);
	check(
		'recentPlans 的 user 段里没有未确认行（否则进度会被算到判不出主体的记录上）',
		after.recent
			.filter((e) => e.sql.includes(`= 'user' THEN 1`))
			.flatMap((e) => e.rows)
			.every((r) => {
				try {
					return JSON.parse(r.evidence).promisor === 'user';
				} catch {
					return false;
				}
			}),
		'PASS1 只返回 user'
	);
}

/* ── 6. 逾期数量提示（memory_doctor） ─────────────────────────────── */

console.log('\n6：逾期数量提示与列表同口径（active + user）');
const doctor = tools.get('memory_doctor');
check('memory_doctor 已注册', doctor !== undefined);
const doctorText = String(await doctor.execute({}, { agent }));
const planLine = /(\d+) 条计划（(\d+) 条已到期/.exec(doctorText);
check('doctor 输出了「计划与矛盾」行', planLine !== null, planLine?.[0] ?? doctorText.slice(0, 80));
if (planLine !== null) {
	const [, plans, overdue] = planLine.map(Number);
	check('计划总数仍是库存口径（含助手/双方/不明/disputed）', plans === TOTAL_PLANS, `${plans}/${TOTAL_PLANS}`);
	check('已到期数只算 active + user（1 条）', overdue === 1, `已到期 ${overdue}`);
}

/* 独立写的查询（不走产物的 CASE），点名具体行 —— 让「1」不是自证。 */
const named = db.prepare(`SELECT text FROM facts WHERE status = 'active'
  AND kind = 'plan' AND resolved_at IS NULL
  AND (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))
  AND json_valid(evidence) AND json_type(evidence, '$.promisor') = 'text'
  AND json_extract(evidence, '$.promisor') = 'user'
  ORDER BY text`).all(now).map((r) => r.text);
check(
	'doctor 的数字与独立列出的行数一致',
	planLine !== null && Number(planLine[2]) === named.length,
	`${named.length} 行：${named.join('、')}`
);
check('被数进去的只有 U1 一条 user 行', JSON.stringify(named) === JSON.stringify(['U1 用户计划-逾期']), JSON.stringify(named));
check(
	'disputed 的 user 行不在计数里（状态范围与列表一致）',
	!named.includes('D1 用户-disputed')
);
check(
	'缺省/非法/坏 JSON 都不在计数里',
	!named.some((x) => ['X1 坏JSON-逾期', 'T1 非法team-逾期', 'T2 非法123-逾期', 'T3 大写USER-逾期', 'M1 无promisor-逾期'].includes(x)),
	JSON.stringify(named)
);
/* 对照：旧口径（live 状态 + 缺省放行）在这一批数据上是 10 条（12 条计划里 2 条未到期），
   证明数字真的动了，而不是本来就只有一个。 */
const before = db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE status IN ('active','disputed')
  AND kind = 'plan' AND resolved_at IS NULL
  AND (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))`).get(now).n;
check(
	'对照：无过滤旧口径为 10 条，当前只报 1 条',
	before === TOTAL_PLANS - 2 && planLine !== null && Number(planLine[2]) === 1,
	`旧 ${before} / 新 ${planLine?.[2]}`
);

/* ── 7. 收尾 ─────────────────────────────────────────────────────── */

for (const dispose of disposers.reverse()) {
	try {
		dispose();
	} catch {}
}
db.close();
rmSync(dir, { recursive: true, force: true });

DatabaseSync.prototype.prepare = origPrepare;
StatementSync.prototype.all = origAll;

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
