/**
 * D1-F2：用户计划的**正向归属**（读点级测试，隔离临时库）。
 *
 * 测的是产品源码里的三段 SQL 与 `planRows` 的两桶装配：SQL 从 `lib/index.js`
 * 逐字取出，取不到就报错退出——不手抄、不改写。库是临时目录里的空库，schema
 * 取自产品建表语句原文；不打开产品库、不碰 `~/.dsh`、不跑抽取、不调模型。
 *
 * 与 D1-F1 的差别：`promisor` 缺省不再放行，只认显式 `user`；未确认行单独成桶，
 * 不再与用户计划拼成一个数组。
 *
 *   node test/d1-promisor.mjs
 */

import { readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BUNDLE = process.env.LOOM_BUNDLE ?? fileURLToPath(new URL('../lib/index.js', import.meta.url));
/* 归一化行尾再比对：仓库里工作区是 CRLF、blob 是 LF，断言不该因为检出方式变红
   （同一个字节差异在 `git diff` 里本来也是等价的）。 */
const src = readFileSync(BUNDLE, 'utf8').replace(/\r\n/g, '\n');

let failures = 0;
const check = (label, ok, detail = '') => {
	if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
	else {
		failures++;
		console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
	}
};

/* ── 1. 从源码逐字取出过滤片段与三条 SQL ───────────────────────────── */

const constOf = (name) => {
	const m = new RegExp(`const ${name} = \`([^\`]*)\`;`).exec(src);
	if (m === null) throw new Error(`找不到常量 ${name}`);
	return m[1];
};
const sqlOf = (name) => {
	const at = src.indexOf(`\t${name}(identityId, limit`);
	if (at < 0) throw new Error(`找不到方法 ${name}`);
	const mark = '(filter) => `';
	const start = src.indexOf(mark, at);
	if (start < 0) throw new Error(`${name} 没有走 planRows 的过滤注入`);
	const open = start + mark.length;
	const close = src.indexOf('`', open);
	if (close < 0) throw new Error(`${name} 的模板字符串没有闭合`);
	return src.slice(open, close);
};

const PASS1 = constOf('PLAN_PASS1');
const PASS2 = constOf('PLAN_PASS2');
const PATHS = ['overduePlans', 'openPlans', 'recentPlans'];
const sqlPass = (name, filter) => sqlOf(name).replace('${filter}', filter);

/* ── 2. 临时库：schema 取产品原文 ──────────────────────────────────── */

const schemaMatch = /const SCHEMA = `([\s\S]*?)`;/.exec(src);
if (schemaMatch === null) throw new Error('could not extract SCHEMA from the bundle');
const expand = (text) =>
	text.replace(/\$\{(\w+)\}/gu, (whole, name) => {
		const found = new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`).exec(src);
		return found === null ? whole : found[1];
	});

const dir = mkdtempSync(join(tmpdir(), 'd1f2-promisor-'));
const db = new DatabaseSync(join(dir, 't.db'));
db.exec(expand(schemaMatch[1]));

const NOW = 1700000000000;
const ins = db.prepare(`INSERT INTO facts
  (identity_id, text, tokens, kind, source, base, stability, stability_max,
   last_access_at, created_at, updated_at, expires_at, nudged_at, resolved_at, status, evidence)
  VALUES (?, ?, ?, 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, ?, NULL, ?, ?)`);
const add = (text, { created, expires, nudged = null, evidence, identity = 'u1', status = 'active' }) =>
	ins.run(identity, text, text, NOW, created ?? NOW - 10000, created ?? NOW - 10000, expires, nudged, status, evidence);

const EV = (promisor) => JSON.stringify({ promisor });

/* u1：逾期组。助手/双方/不明/坏 JSON 的期限都比用户行早——改动前它们占满名额。 */
add('A1 助手-逾期-最早', { expires: NOW - 3500, evidence: EV('assistant') });
add('A2 助手-逾期-次早', { expires: NOW - 3400, evidence: EV('assistant') });
add('A3 助手-逾期-第三', { expires: NOW - 3300, evidence: EV('assistant') });
add('X1 坏JSON-逾期', { expires: NOW - 3600, evidence: 'not json' });
add('U1 用户-逾期', { expires: NOW - 3000, evidence: EV('user') });
add('U7 无promisor-逾期', { expires: NOW - 2500, evidence: '{}' });
add('BO 双方-逾期', { expires: NOW - 900, evidence: EV('both') });
add('UN 主体不明-逾期', { expires: NOW - 800, evidence: EV('unknown') });
add('U2 用户-逾期-较晚', { expires: NOW - 500, evidence: EV('user') });

/* u1：未到期组 */
add('OA 助手-未到期', { expires: NOW + 500, evidence: EV('assistant') });
add('OX 坏JSON-未到期', { expires: NOW + 200, evidence: 'oops' });
add('OU 用户-未到期', { expires: NOW + 100, evidence: EV('user') });

/* u1：最近组（按 created_at 倒序，助手那条最新） */
add('RA 助手-最近', { created: NOW - 100, expires: NOW + 9000, evidence: EV('assistant') });
add('RX 坏JSON-最近', { created: NOW - 150, expires: NOW + 9500, evidence: '[1,2' });
add('RU 用户-最近', { created: NOW - 200, expires: NOW + 9800, evidence: EV('user') });

/* u3：值域外与非法值（单独身份，避免扰动 u1 的名额断言） */
add('V1 num', { expires: NOW - 5000, evidence: JSON.stringify({ promisor: 123 }), identity: 'u3' });
add('V2 obj', { expires: NOW - 4900, evidence: JSON.stringify({ promisor: { a: 1 } }), identity: 'u3' });
add('V3 team', { expires: NOW - 4800, evidence: EV('team'), identity: 'u3' });
add('V3b USER', { expires: NOW - 4700, evidence: EV('USER'), identity: 'u3' });
add('V3c 前导空格', { expires: NOW - 4600, evidence: EV(' user'), identity: 'u3' });
add('V4 array', { expires: NOW - 4500, evidence: '[]', identity: 'u3' });
add('V5 scalar', { expires: NOW - 4400, evidence: '"x"', identity: 'u3' });
add('V6 empty', { expires: NOW - 4300, evidence: '', identity: 'u3' });
add('V7 unknown', { expires: NOW - 4200, evidence: EV('unknown'), identity: 'u3' });
add('V8 assistant', { expires: NOW - 4100, evidence: EV('assistant'), identity: 'u3' });
add('V9 both', { expires: NOW - 4000, evidence: EV('both'), identity: 'u3' });
add('V10 null', { expires: NOW - 3900, evidence: JSON.stringify({ promisor: null }), identity: 'u3' });
add('V11 空串', { expires: NOW - 3800, evidence: JSON.stringify({ promisor: '' }), identity: 'u3' });

/* uD：状态范围（disputed 不进列表、不进计数） */
add('DA 用户-逾期-disputed', { expires: NOW - 3600, evidence: EV('user'), identity: 'uD', status: 'disputed' });
add('DB 用户-逾期-active', { expires: NOW - 3000, evidence: EV('user'), identity: 'uD' });

/* ── 3. 两桶读取（与 `planRows` 同构，逐字对齐源码结构） ───────────── */

const read = (name, params, limit) => {
	if (limit <= 0) return { user: [], unconfirmed: [] };
	const user = db.prepare(sqlPass(name, PASS1)).all(...params, limit);
	const unconfirmed = user.length >= limit ? [] : db.prepare(sqlPass(name, PASS2)).all(...params, limit - user.length);
	return { user, unconfirmed };
};
const texts = (rows) => rows.map((r) => r.text);

/* 精确标签，不按首字母猜（`RU 用户-最近` 会被前缀启发式误判）。 */
const ASSISTANT = ['A1 助手-逾期-最早', 'A2 助手-逾期-次早', 'A3 助手-逾期-第三', 'OA 助手-未到期', 'RA 助手-最近'];
const HARD_OUT = [...ASSISTANT, 'BO 双方-逾期', 'UN 主体不明-逾期', 'V7 unknown', 'V8 assistant', 'V9 both'];
const inAny = (bucket, t) => bucket.user.some((r) => r.text === t) || bucket.unconfirmed.some((r) => r.text === t);

/* ── 4. 断言 ──────────────────────────────────────────────────────── */

console.log('D1-F2：主体正向归属与未确认桶\n');

console.log('结构：过滤在 LIMIT 之前');
for (const name of PATHS) {
	const sql = sqlOf(name);
	const iFilter = sql.indexOf('${filter}');
	const iOrder = sql.indexOf('ORDER BY');
	const iLimit = sql.lastIndexOf('LIMIT ?');
	check(
		`${name}：filter 位于 ORDER BY 与 LIMIT 之前`,
		iFilter > 0 && iFilter < iOrder && iOrder < iLimit,
		`filter@${iFilter} < order@${iOrder} < limit@${iLimit}`
	);
}

console.log('\n判据：只认显式 user');
check('PLAN_PASS1 用 json_valid 兜底', PASS1.includes('json_valid(evidence)'));
check(
	'PLAN_PASS1 是正向判据（= user），不是黑名单也不是白名单加缺省',
	PASS1.includes(`json_extract(evidence, '$.promisor') = 'user'`) &&
		!PASS1.includes(`<> 'assistant'`) &&
		!PASS1.includes(`IN ('user', '')`),
	PASS1.trim().split('\n').slice(-3).join(' ')
);
check(
	'PLAN_PASS1 不给缺省留门（没有 COALESCE 兜底、没有 IS NULL THEN 1）',
	!PASS1.includes('COALESCE(') && !PASS1.includes('IS NULL THEN 1'),
	'缺省/非法/坏 JSON 一律落在 ELSE 0'
);
check(
	'PLAN_PASS1 的 ELSE 是 0（默认不归给用户）',
	PASS1.trim().endsWith('ELSE 0\n    END = 1`;') || /\n\s*ELSE 0\n\s*END = 1/.test(PASS1),
	PASS1.trim().split('\n').slice(-2).join(' ')
);
/* SQLite 不承诺 AND 的求值顺序：json_extract 必须落在 CASE 的顺序分支里。 */
check(
	'PLAN_PASS1 用 CASE 顺序分支保护 json_extract（不依赖 AND 短路）',
	PASS1.includes('CASE') &&
		PASS1.indexOf('json_valid(evidence) = 0 THEN 0') > 0 &&
		PASS1.indexOf('json_valid(evidence) = 0 THEN 0') < PASS1.indexOf('json_extract('),
	PASS1.trim().split('\n')[0]
);
check(
	'PLAN_PASS2 也把 json_extract 放在 json_valid 之后',
	PASS2.indexOf('json_valid(evidence) = 0 THEN 1') < PASS2.indexOf('json_extract(')
);
check(
	'PLAN_PASS2 明确排除三种非用户主体与 user（划分不重叠）',
	["'user'", "'assistant'", "'both'", "'unknown'"].every((s) => PASS2.includes(s)),
	PASS2.trim().split('\n').slice(-3).join(' ')
);

const planRowsAt = src.indexOf('\tplanRows(sqlWithFilter');
const planRowsBody = src.slice(planRowsAt, planRowsAt + 1400);
check(
	'planRows：先 PASS1、名额不足才 PASS2',
	planRowsBody.indexOf('PLAN_PASS1') < planRowsBody.indexOf('PLAN_PASS2') &&
		planRowsBody.includes('user.length >= limit') &&
		planRowsBody.includes('limit - user.length')
);
check(
	'planRows 返回两个桶，不再拼成一个数组',
	/return\s*\{\s*user,\s*unconfirmed\s*\}/.test(planRowsBody) && !/return\s*\[\.\.\.user/.test(planRowsBody),
	planRowsBody.split('\n').slice(-6).join(' ')
);
for (const name of PATHS) {
	const at = src.indexOf(`\t${name}(identityId, limit`);
	const span = src.slice(at, at + 900);
	check(`${name} 走 planRows（不是自己 prepare）`, span.includes('this.planRows('));
	check(
		`${name} 的 limit<=0 也返回两桶（不留数组出口）`,
		/if \(limit <= 0\)\s*return\s*\{\s*user: \[\],\s*unconfirmed: \[\]/.test(span),
		span.split('\n').slice(0, 6).join(' ')
	);
}

console.log('\n1/2/3/4：只有 user 进用户桶');
const o = read('overduePlans', ['u1', NOW], 20);
const oUser = texts(o.user);
check('用户桶 = 两条 user 行（顺序按到期日）', JSON.stringify(oUser) === JSON.stringify(['U1 用户-逾期', 'U2 用户-逾期-较晚']), JSON.stringify(oUser));
check(
	'助手承诺两桶都不进',
	!inAny(o, 'A1 助手-逾期-最早') && !inAny(o, 'A2 助手-逾期-次早') && !inAny(o, 'A3 助手-逾期-第三'),
	JSON.stringify(texts([...o.user, ...o.unconfirmed]))
);
check('both 两桶都不进', !inAny(o, 'BO 双方-逾期'));
check('unknown 两桶都不进', !inAny(o, 'UN 主体不明-逾期'));

console.log('\n5/6/7/8：缺省与非法值进未确认桶，不进用户桶');
const oUn = texts(o.unconfirmed);
check('无 promisor 进未确认桶', oUn.includes('U7 无promisor-逾期'), JSON.stringify(oUn));
check('坏 JSON 进未确认桶', oUn.includes('X1 坏JSON-逾期'));
check('无 promisor 不在用户桶', !oUser.includes('U7 无promisor-逾期'));

const v = read('overduePlans', ['u3', NOW], 50);
const vUser = texts(v.user);
const vUn = texts(v.unconfirmed);
check('u3 没有 user 行 ⇒ 用户桶为空', vUser.length === 0, JSON.stringify(vUser));
check(
	'八种未确认输入全在未确认桶',
	['V1 num', 'V2 obj', 'V3 team', 'V3b USER', 'V3c 前导空格', 'V4 array', 'V5 scalar', 'V6 empty'].every((t) => vUn.includes(t)),
	JSON.stringify(vUn)
);
check(
	'显式 null 与空串 promisor 也是未确认（不默认 user）',
	vUn.includes('V10 null') && vUn.includes('V11 空串'),
	JSON.stringify(vUn)
);
check(
	'未知/助手/双方三种主体在 u3 上两桶都不进',
	!inAny(v, 'V7 unknown') && !inAny(v, 'V8 assistant') && !inAny(v, 'V9 both'),
	JSON.stringify(texts([...v.user, ...v.unconfirmed]))
);
check(
	'大小写与空格不做归一（USER / " user" 留在未确认）',
	vUn.includes('V3b USER') && vUn.includes('V3c 前导空格')
);

console.log('\n11：混合记录超过 LIMIT 时的筛选顺序');
const l1 = read('overduePlans', ['u1', NOW], 1);
check('名额 1：只取 user，未确认不占位', JSON.stringify(texts(l1.user)) === JSON.stringify(['U1 用户-逾期']) && l1.unconfirmed.length === 0, JSON.stringify(texts(l1.user)));
const l2 = read('overduePlans', ['u1', NOW], 2);
check('名额 2：两条 user 正好占满，未确认无位', JSON.stringify(texts(l2.user)) === JSON.stringify(['U1 用户-逾期', 'U2 用户-逾期-较晚']) && l2.unconfirmed.length === 0, JSON.stringify(l2.unconfirmed.map((r) => r.text)));
const l3 = read('overduePlans', ['u1', NOW], 3);
check(
	'名额 3：user 先占满 2 个，剩 1 个给未确认（最早那条）',
	l3.user.length === 2 && l3.unconfirmed.length === 1 && l3.unconfirmed[0].text === 'X1 坏JSON-逾期',
	JSON.stringify(l3.unconfirmed.map((r) => r.text))
);
check(
	'用户桶不因未确认行提前出现而被挤掉（3 条 user 也拿得到）',
	texts(read('overduePlans', ['u1', NOW], 2).user).includes('U2 用户-逾期-较晚')
);

console.log('\n10：状态范围');
const d = read('overduePlans', ['uD', NOW], 10);
check('disputed 的 user 行不进列表', !texts(d.user).includes('DA 用户-逾期-disputed'), JSON.stringify(texts(d.user)));
check('active 的 user 行正常进列表', texts(d.user).includes('DB 用户-逾期-active'));

console.log('\n12：三条读取路径');
const open10 = read('openPlans', ['u1', NOW], 10);
check(
	'openPlans：用户桶只有 user 行（OU 与未来的 RU），助手不在其中',
	JSON.stringify([...texts(open10.user)].sort()) === JSON.stringify(['OU 用户-未到期', 'RU 用户-最近'].sort()) &&
		!open10.user.some((r) => ASSISTANT.includes(r.text)),
	JSON.stringify(texts(open10.user))
);
check(
	'openPlans：坏 JSON 两条都在未确认桶，助手两条都不进',
	JSON.stringify([...texts(open10.unconfirmed)].sort()) === JSON.stringify(['OX 坏JSON-未到期', 'RX 坏JSON-最近'].sort()) &&
		!inAny(open10, 'OA 助手-未到期') && !inAny(open10, 'RA 助手-最近'),
	JSON.stringify(texts(open10.unconfirmed))
);
const recent10 = read('recentPlans', ['u1'], 10);
check(
	'recentPlans：最新是助手也不进用户桶（首条是用户行）',
	texts(recent10.user)[0] === 'RU 用户-最近' && recent10.user.length === 4,
	JSON.stringify(texts(recent10.user))
);
check('recentPlans：用户桶里没有一行是助手/双方/不明', !recent10.user.some((r) => HARD_OUT.includes(r.text)), JSON.stringify(texts(recent10.user)));
check('recentPlans：坏 JSON 在未确认桶', texts(recent10.unconfirmed).includes('RX 坏JSON-最近'));
check('recentPlans：助手不进任何桶', !inAny(recent10, 'RA 助手-最近'));

console.log('\n13：两桶是划分（无重叠、除硬排除外无遗漏）');
{
	const ids1 = new Set(db.prepare(sqlPass('overduePlans', PASS1)).all('u3', NOW, 100).map((r) => r.id));
	const ids2 = new Set(db.prepare(sqlPass('overduePlans', PASS2)).all('u3', NOW, 100).map((r) => r.id));
	const overlap = [...ids2].filter((id) => ids1.has(id));
	const all = db.prepare("SELECT id, text FROM facts WHERE identity_id = 'u3'").all();
	const missing = all.filter((r) => !ids1.has(r.id) && !ids2.has(r.id)).map((r) => r.text);
	check('两桶无交集', overlap.length === 0, `第一桶 ${ids1.size} / 第二桶 ${ids2.size}`);
	check(
		'未覆盖的只剩三种硬排除（没有行悄悄消失）',
		JSON.stringify(missing.sort()) === JSON.stringify(['V7 unknown', 'V8 assistant', 'V9 both'].sort()),
		JSON.stringify(missing)
	);
}

console.log('\n读路径不写库');
const stored = new Map(db.prepare('SELECT text, evidence, status FROM facts').all().map((r) => [r.text, r]));
check(
	'evidence 与写入值逐行一致',
	[
		['U1 用户-逾期', EV('user')],
		['U7 无promisor-逾期', '{}'],
		['X1 坏JSON-逾期', 'not json'],
		['V3 team', EV('team')],
		['UN 主体不明-逾期', EV('unknown')]
	].every(([t, ev]) => stored.get(t)?.evidence === ev),
	`${stored.size} 行全表比对`
);
check('排除只发生在读取侧：assistant 行仍在库里', stored.has('A1 助手-逾期-最早') && stored.get('A1 助手-逾期-最早').evidence === EV('assistant'));
check('硬排除行也没被改写主体', stored.get('BO 双方-逾期').evidence === EV('both') && stored.get('UN 主体不明-逾期').evidence === EV('unknown'));

console.log('\n14：边界（名额 0／负数不取数）');
for (const limit of [0, -1]) {
	const r = read('overduePlans', ['u1', NOW], limit);
	check(`limit ${limit} ⇒ 两桶都空`, r.user.length === 0 && r.unconfirmed.length === 0);
}

console.log('\n空值：schema 约束');
{
	let rejected = false;
	try {
		db.prepare(`INSERT INTO facts
      (identity_id, text, tokens, kind, source, base, stability, stability_max,
       last_access_at, created_at, updated_at, expires_at, status, evidence)
      VALUES ('u4', 'W1 null-evidence', 'W1', 'plan', 'test', 1, 1, 1, ?, ?, ?, ?, 'active', NULL)`).run(NOW, NOW, NOW, NOW - 100);
	} catch {
		rejected = true;
	}
	check('evidence 列 NOT NULL ⇒ NULL 写不进库（IS NULL 分支仅为防御）', rejected);
}

db.close();
rmSync(dir, { recursive: true, force: true });

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
