#!/usr/bin/env node
/**
 * Benchmark 2.2 的 Node 侧常驻桥。
 *
 * 评测程序是 Python（`harness/bench22`），产品是 Node（`lib/index.js`）。
 * 这里把产品包成一个**行协议**进程：stdin 一行一个 JSON 请求，stdout 一行一个
 * JSON 回复。Python 侧 `loom_system.py` 是唯一的客户。
 *
 *   {"id":1,"op":"open","db":"/tmp/loom.db","config":{...}}
 *   {"id":2,"op":"turn","sid":"M01","user":"...","assistant":"...","at":1694000000000}
 *   {"id":3,"op":"block","sid":"M01","now":1694000000000}
 *   {"id":4,"op":"search","sid":"M01","query":"...","limit":10,"now":...}
 *   {"id":5,"op":"expand","sid":"M01","ref":"#F12"}
 *   {"id":6,"op":"mark","sid":"M01"}          -> {"token":1}
 *   {"id":7,"op":"rewind","sid":"M01","token":1}
 *   {"id":8,"op":"close"}
 *
 * ## 回退为什么用快照，而不是「删掉尾巴」
 *
 * 官方的 `rewind(token)` 只要一个语义：**回到 mark 那一刻的状态**。两类实现：
 *
 * 1. 增量删除：删 `l0.id > token` 的行，再删引用这些行的 facts / events。
 *    但派生层（narrative / impressions / preferences / persona_zones）按
 *    identity 聚合，**不记来源轮次**——尾巴一旦触发了合并，就没有坐标可以删。
 *    库在，脏数据就在，下一题的检索会把上一题的尾巴端出来，判污染。
 * 2. 快照恢复：mark 时把整个库复制一份，rewind 时整库替换。
 *    代价是每次 mark 一次 30 MB 的写，收益是**不依赖任何删除规则的正确性**。
 *
 * 选 2。规则 §6 也允许「不能回退的系统从头重放历史」，说明评测方对回退的
 * 要求是**结果等价**，不是某种特定做法；快照恢复比从头重放快两个数量级
 * （重放 5000 轮要十几秒，恢复一次 30 ms）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { createLoom } from '../loom-e2e/harness.mjs';

/* 自建临时目录：与 `loom_system.py` 同一套规则。
 *
 * 原来这里是 `fs.mkdtempSync(os.tmpdir() + 'loom22-')`，建完没人删——六天在
 * `%LOCALAPPDATA%\Temp` 留了 215 个目录、72 GB。现在落在一个固定根下、每任务一个
 * 子目录，**目录里的标记文件是清理的唯一凭据**：没有它、或 owner 不对，一律不删。
 */
const TMP_ROOT = process.env.LOOM_TMP_ROOT ?? path.join(os.tmpdir(), 'loom22-tasks');
const TMP_KEEP = (process.env.LOOM_TMP_KEEP ?? '') !== '' && process.env.LOOM_TMP_KEEP !== '0';
const TASK_MARKER = '.loom-task.json';
const TASK_OWNER = 'dsh-memory-loom/bench-22';
let ownsWorkDir = false;

function makeTaskDir() {
	fs.mkdirSync(TMP_ROOT, { recursive: true });
	const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 14);
	const dir = path.join(TMP_ROOT, `task-${stamp}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
	fs.mkdirSync(dir);
	fs.writeFileSync(
		path.join(dir, TASK_MARKER),
		JSON.stringify({ owner: TASK_OWNER, created: new Date().toISOString(), pid: process.pid, argv: process.argv.slice(0, 2) }),
	);
	return dir;
}

function cleanupTaskDir(dir) {
	let info;
	try {
		info = JSON.parse(fs.readFileSync(path.join(dir, TASK_MARKER), 'utf8'));
	} catch {
		return;
	}
	if (info.owner !== TASK_OWNER || TMP_KEEP) return;
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {}
}

process.on('exit', () => {
	if (ownsWorkDir && workDir) cleanupTaskDir(workDir);
});

/* stdout 是协议，产品内部任何 console 输出都必须赶到 stderr，否则一个
 * `console.warn` 就能把一整行 JSON 撕成两半，Python 侧解析直接崩。 */
const stdout = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const toStderr = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);
for (const key of ['log', 'info', 'warn', 'error', 'debug', 'trace']) console[key] = toStderr;

/* 产品用 `Date.now()` 判断「现在几点」（时段规矩、到期、「今天」）。评测的每道题
 * 有自己的 `now`，整卷重放时真实时钟毫无意义，所以这里把它换成可拨的。 */
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

let loom = null;
let dbPath = '';
let snapSeq = 0;
const TRACE = process.env.LOOM_TRACE === '1';
let trace = { n: 0, ms: 0, max: 0 };

/* `LOOM_TRACE_SQL=1`：按 SQL 模板聚合**执行**时间，随每 100 轮的 trace 一起
 * 打到 stderr。`probe-hot-path.mjs` 里同一套打点，这里只是搬到真正慢的那条
 * 进程里——同进程复刻量不出台阶，就只能问桥自己「慢在哪个语句」。 */
const SQL_TRACE = process.env.LOOM_TRACE_SQL === '1';
let sqlBucket = SQL_TRACE ? new Map() : null;
if (SQL_TRACE) {
	for (const name of ['run', 'all', 'get']) {
		const orig = StatementSync.prototype[name];
		StatementSync.prototype[name] = function (...a) {
			if (sqlBucket === null) return orig.apply(this, a);
			const began = performance.now();
			try {
				return orig.apply(this, a);
			} finally {
				const key = String(this.sourceSQL ?? '?').replace(/\s+/g, ' ').trim().slice(0, 100);
				const one = sqlBucket.get(key) ?? { n: 0, ms: 0 };
				one.n += 1;
				one.ms += performance.now() - began;
				sqlBucket.set(key, one);
			}
		};
	}
	const prepare = DatabaseSync.prototype.prepare;
	DatabaseSync.prototype.prepare = function (sql, ...rest) {
		const stmt = prepare.call(this, sql, ...rest);
		try {
			Object.defineProperty(stmt, 'sourceSQL', { value: String(sql), enumerable: false });
		} catch {
			/* 不可写就算了 */
		}
		return stmt;
	};
	/* `exec` 也要打点：第一版只包了 run/all/get，慢的那个窗口里六条语句加起来
	 * 才 8 ms，而每轮 140 ms——剩下的钱在没被包住的那条路上。 */
	const exec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (sql) {
		if (sqlBucket === null) return exec.call(this, sql);
		const began = performance.now();
		try {
			return exec.call(this, sql);
		} finally {
			const key = `EXEC ${String(sql).replace(/\s+/g, ' ').trim().slice(0, 90)}`;
			const one = sqlBucket.get(key) ?? { n: 0, ms: 0 };
			one.n += 1;
			one.ms += performance.now() - began;
			sqlBucket.set(key, one);
		}
	};
}
/** 已灌入的轮数。`mark()` 对外报的就是它——**幂等**，rewind 之后还是同一个数。 */
let fed = 0;
/**
 * 每个会话灌到第几轮，回退后拿它给新的实例当起点。
 *
 * 不传这个种子，`rewind` 重建出来的实例会把编号从 1 重新数起：库里已有的
 * 「第 5 轮」和新灌的「第 5 轮」同号，而 `turnSpan` 取 `MIN(id)..MAX(id)`，
 * 于是一轮的区间横跨整段历史——2026-11-12 自然榜的 9672 token 中位、单个指针
 * 吐出 10 万字，全是这一个重号引起的（`probe-rewind-turns.mjs` 有断言）。
 */
const fedOf = new Map();
/** 快照序号 → { file, fed }。rewind 只认序号。 */
const snaps = new Map();
let workDir = '';
/**
 * 基准跑批时的产品配置。
 *
 * `LOOM_CONFIG` 是一个 JSON，深一层合并进来，用来**在不改产品默认值的前提下**
 * 打开某一条通道做 A/B。默认值是要给真实用户看的，不能因为一次实验就翻——上一版
 * 就是先翻了默认再量，量完还得翻回去，中间任何一次跑批都是在测一个假的产品。
 */
const CONFIG = () => {
	const base = { consolidation: { triggerTokens: 0 } };
	if (!process.env.LOOM_CONFIG) return base;
	const extra = JSON.parse(process.env.LOOM_CONFIG);
	return {
		...base,
		...extra,
		retrieval: { ...(base.retrieval ?? {}), ...(extra.retrieval ?? {}) },
		consolidation: { ...base.consolidation, ...(extra.consolidation ?? {}) },
	};
};
/**
 * 每轮之后等几个 15 ms 的 macrotask。harness 缺省 4（60 ms），重放一万两千轮
 * 就是 **十二分钟纯睡眠**——2026-11-12 自然榜跑 43 分钟，77% 在这里。
 *
 * 降到 1 是量出来的：120 轮上 78→31 ms，而 `memoryBlock` 与 `memory_search`
 * **逐字相同**、`pend/facts/events` 三个计数也相同（`probe-ingest-cost.mjs`）。
 * 不能降到 0：那时整合跟不上，`consolidated = 0` 的行会积到上百条，取到的
 * 是另一份记忆。
 */
const SETTLE_ROUNDS = Number(process.env.LOOM_SETTLE_ROUNDS ?? 1);

/**
 * 把当前库冻结成一个快照文件。
 *
 * `VACUUM INTO` 不能跑在正在写的连接上（会读到半页），所以另开一条只读连接。
 * 先 checkpoint 一次 WAL，否则 VACUUM 出来的快照可能缺最近的提交。
 */
function snapshot() {
	const seq = (snapSeq += 1);
	const target = path.join(workDir, `snap-${seq}.db`);
	fs.rmSync(target, { force: true });
	const side = new DatabaseSync(dbPath);
	try {
		side.exec('PRAGMA busy_timeout = 8000');
		state(() => side.exec('PRAGMA wal_checkpoint(TRUNCATE)'));
		side.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
	} finally {
		side.close();
	}
	snaps.set(seq, { file: target, fed, fedOf: new Map(fedOf) });
	/* 只留最近两个：评测程序总是「mark → 灌尾巴 → rewind 回刚那个 token」的
	 * 单调流程，更早的快照不会再被点名，留着就是每题 12 MB 的堆积
	 * （自然榜 536 题就是 6 GB）。留两个是为了 mark 被重复调用时不至于把
	 * 正要回退的那份删掉。 */
	for (const [old, other] of [...snaps]) {
		if (old <= seq - 2) {
			fs.rmSync(other.file, { force: true });
			snaps.delete(old);
		}
	}
	return seq;
}

/** `PRAGMA wal_checkpoint` 返回一行结果集，`exec` 会因为它抛错，用 prepare 兜住。 */
function state(fn) {
	try {
		fn();
	} catch {
		// 没有 WAL 或者没有未提交页：都是正常情况
	}
}

async function restore(token) {
	const entry = snaps.get(token);
	if (entry === undefined) throw new Error(`没有快照 ${token}`);
	if (!fs.existsSync(entry.file)) throw new Error(`快照 ${token} 的文件已经没了`);
	const target = path.join(workDir, `work-${token}.db`);
	/* 先关连接再删文件：同一道题连续 rewind 到同一个 token 时目标文件就是当前在用的
	 * 那个，Windows 上会 EBUSY（unlink 不放行打开中的句柄）。第一次跑自然榜就是这么
	 * 挂的——`work-4.db` 还被 loom 开着，`rmSync` 直接抛。 */
	loom?.dispose?.();
	loom = null;
	for (let attempt = 0; attempt < 20; attempt += 1) {
		try {
			fs.rmSync(target, { force: true });
			break;
		} catch (error) {
			if (error?.code !== 'EBUSY' && error?.code !== 'EPERM') throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	fs.copyFileSync(entry.file, target);
	dbPath = target;
	/* 轮次计数器必须跟着快照一起回退：库回到 mark 那一刻，编号也得回到那一刻。
	 * 少做这一步，之后每一轮都会和库里的旧轮次同号（见 `fedOf` 的注释）。 */
	fedOf.clear();
	for (const [id, n] of entry.fedOf ?? []) fedOf.set(id, n);
	loom = createLoom({ dbPath, config: CONFIG(), startTurns: Object.fromEntries(fedOf), settleRounds: SETTLE_ROUNDS });
	fed = entry.fed;
	/* 比这个快照更新的快照全部作废：它们记录的是一个已经被我们扔掉的状态。 */
	for (const [seq, other] of [...snaps]) {
		if (seq > token) {
			fs.rmSync(other.file, { force: true });
			snaps.delete(seq);
		}
	}
}

const ops = {
	open(msg) {
		dbPath = msg.db;
		const nextDir = msg.workDir ?? makeTaskDir();
		/* 换目录前先把上一个自己建的收掉，避免「open 两次」漏一个。 */
		if (ownsWorkDir && workDir && workDir !== nextDir) cleanupTaskDir(workDir);
		ownsWorkDir = msg.workDir === undefined;
		workDir = nextDir;
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		/* 库可能已经有内容（重开一份旧库做复算）。轮次计数从库里接上，
		 * 否则 `mark()` 报的已灌轮数和库里的实际轮数对不上。 */
		fedOf.clear();
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			try {
				for (const row of db.prepare('SELECT session_id AS sid, MAX(turn) AS n FROM l0 GROUP BY session_id').all()) {
					fedOf.set(String(row.sid), Number(row.n));
				}
			} finally {
				db.close();
			}
		} catch {
			// 新库：文件还不存在，从 0 开始
		}
		fed = [...fedOf.values()].reduce((sum, n) => sum + n, 0);
		loom = createLoom({
			dbPath,
			config: { ...CONFIG(), ...(msg.config ?? {}) },
			startTurns: Object.fromEntries(fedOf),
			settleRounds: SETTLE_ROUNDS,
		});
		return { db: dbPath, dir: workDir };
	},
	async turn(msg) {
		clock = Number(msg.at);
		/* `LOOM_TRACE=1` 把服务端每轮耗时打到 stderr（stdout 是协议，不能碰）。
		 * 用来分开「产品真的变慢」和「RPC/进程这一层变慢」——两边读数长得一样。 */
		const began = TRACE ? performance.now() : 0;
		await loom.turn(msg.sid, msg.user, msg.assistant, { at: Number(msg.at) });
		if (TRACE) {
			const ms = performance.now() - began;
			trace.n += 1;
			trace.ms += ms;
			trace.max = Math.max(trace.max, ms);
			if (trace.n % 100 === 0) {
				console.error(`[trace] 第 ${fed + 1} 轮  均 ${(trace.ms / trace.n).toFixed(1)} ms  峰 ${trace.max.toFixed(0)} ms`);
				for (const [sql, one] of [...(sqlBucket ?? new Map()).entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 6)) {
					console.error(`    ${(one.ms / 1000).toFixed(2).padStart(6)}s ${String(one.n).padStart(5)}次 ${(one.ms / one.n).toFixed(2).padStart(7)}ms/次  ${sql}`);
				}
				trace = { n: 0, ms: 0, max: 0 };
				if (SQL_TRACE) sqlBucket = new Map();
			}
		}
		fed += 1;
		fedOf.set(String(msg.sid), (fedOf.get(String(msg.sid)) ?? 0) + 1);
		return {};
	},
	block(msg) {
		if (msg.now !== undefined) clock = Number(msg.now);
		return { text: String(loom.memoryBlock(msg.sid)) };
	},
	async search(msg) {
		if (msg.now !== undefined) clock = Number(msg.now);
		const text = await loom.call('memory_search', { query: msg.query, limit: msg.limit ?? 10 }, msg.sid);
		return { text: String(text) };
	},
	async expand(msg) {
		const text = await loom.call('memory_expand', { ref: msg.ref }, msg.sid);
		return { text: String(text) };
	},
	mark() {
		/* `token` 是已灌轮数，不是快照号：`natural.py` 在 rewind 之后会再调一次
		 * `mark()` 并要求它等于原来的 token（`assert system.mark() == tok`），
		 * 所以对外只能报一个**幂等**的量。快照号留在 `snap` 里给 rewind 用。 */
		return { token: fed, snap: snapshot() };
	},
	async rewind(msg) {
		await restore(Number(msg.snap));
		return { token: fed };
	},
	/**
	 * 把 `#L<起始>(-<结束>)?` 的行号区间翻成轮次号。
	 *
	 * 评测程序用 `used_turns` 判泄漏（出现截止轮之后的轮次即判失败），所以这个
	 * 映射必须回库算，不能拿行号直接当轮次：一轮两行（用户、助手），行号大约是
	 * 轮次的两倍，直接比会放过一半的越界（`surface-21.mjs` 第一版就是这么错的）。
	 *
	 * **读的就是 `l0.turn` 列**。早先这里用的是「本行之前有多少条用户消息」，
	 * 理由是回退走「整库快照 → 重建实例」时产品内部的轮次计数器会从 1 重新数，
	 * 库里已有的 1..N 就不再等于真实轮次。那个理由现在已经不成立：
	 * `createLoom({ startTurns })` 会把计数器按会话接上（`loom-e2e/harness.mjs`），
	 * 桥的 `open`（按 `MAX(turn) GROUP BY session_id` 取种子）与 `restore`
	 * （用快照里的 `fedOf`）两处都传了它，所以重建之后 `l0.turn` 仍等于真实轮次。
	 *
	 * 别照旧说法把这条查询换回相关子查询：那是 O(区间 × 全表)，一个覆盖 3000 行的
	 * `#L` 指针实测跑 **145 秒**（2026-11-12 自然榜第 24 题）。
	 */
	usedTurns(msg) {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			/* 直接读 `l0.turn`，不要用「数前面有多少条 user 行」那个相关子查询：
			 * 它是 O(区间 × 全表)，一个覆盖 3000 行的 `#L` 指针能跑 **145 秒**
			 * （2026-11-12 自然榜跑到第 24 题时的实测）。两种写法在同一批行上
			 * 逐值相同（拿 12 轮的干净库对过三分区间），所以换掉是纯提速。 */
			const stmt = db.prepare('SELECT DISTINCT turn FROM l0 WHERE id >= ? AND id <= ?');
			const out = new Set();
			for (const span of msg.spans ?? []) {
				const [from, to] = span;
				for (const row of stmt.all(Number(from), Number(to ?? from))) out.add(Number(row.turn));
			}
			return { turns: [...out].sort((a, b) => a - b) };
		} finally {
			db.close();
		}
	},
	/**
	 * `#F12` / `#E34` / `#P3` / `#L120-121` → 它们指向的轮次。
	 *
	 * 检索段里的每一行只有编号，没有轮次；而 `usedTurns` 只认 `#L` 区间，所以那些
	 * 行**即使正文就在提示词里**，也不会被算进 `used_turns`。§113.2 把这个漏记量
	 * 到了 13.4 pt：10 条检索结果里最多 2 条（被展开成原话的那两条）算数。
	 *
	 * 这里按产品的**来源列**解回轮次，与 `sources` 走同一批列（`facts.source_ids` /
	 * `events.l0_from..l0_to` / `preferences.source_l0`），不做文本猜。实测两套库的
	 * `source_ids` 跨轮数全部等于 1（M01 806 条、M02 5,402 条），所以这种解回不是
	 * 「一条事实代表十轮」的放大。
	 *
	 * 返回的是**轮次**，不是行号：行号一轮两行，拿它当轮次会少算一半（`surface-21`
	 * 第一版就这么错过）。
	 */
	turnsOfRefs(msg) {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const turns = new Set();
			const byRange = db.prepare('SELECT DISTINCT turn FROM l0 WHERE id >= ? AND id <= ?');
			const byId = db.prepare('SELECT turn FROM l0 WHERE id = ?');
			const addRange = (from, to) => {
				for (const row of byRange.all(Number(from), Number(to))) turns.add(Number(row.turn));
			};
			const addIds = (ids) => {
				for (const id of ids) {
					const row = byId.get(Number(id));
					if (row !== undefined) turns.add(Number(row.turn));
				}
			};
			for (const raw of msg.refs ?? []) {
				const ref = String(raw).replace(/^#/u, '');
				const kind = ref[0];
				const body = ref.slice(1);
				const [lo, hi] = body.split('-');
				if (kind === 'L') {
					addRange(Number(lo), Number(hi ?? lo));
				} else if (kind === 'E') {
					const row = db.prepare('SELECT l0_from, l0_to FROM events WHERE id = ?').get(Number(lo));
					if (row !== undefined) addRange(row.l0_from, row.l0_to);
				} else if (kind === 'F') {
					const row = db.prepare('SELECT source_ids FROM facts WHERE id = ?').get(Number(lo));
					if (row !== undefined) {
						try {
							addIds(JSON.parse(row.source_ids ?? '[]'));
						} catch {
							// 坏 JSON：这一条不计，宁可少记，不可错记
						}
					}
				} else if (kind === 'P') {
					const row = db.prepare('SELECT source_l0 FROM preferences WHERE id = ?').get(Number(lo));
					if (row !== undefined && row.source_l0 !== null) addIds([row.source_l0]);
				}
			}
			return { turns: [...turns].sort((a, b) => a - b) };
		} finally {
			db.close();
		}
	},
	/**
	 * 注入块里的一行文字 → 它来自哪些 l0 行。
	 *
	 * 常驻块是**没有引用标记的纯文本**（`- [09-01 · 事实] 我养了只猫`），但它的
	 * 每一行都躺在 `facts.text`、`events.title/summary` 或 `preferences.text` 里，
	 * 这三张表都记着来源（`source_ids` / `l0_from..l0_to` / `source_l0`）。
	 * 检索行（`memory_search`）自己带 `#L`，只有块需要这样反查一次。
	 *
	 * 查不到就跳过，不做模糊猜测：漏报只是让诊断偏低，错报会让评测判泄漏。
	 */
	sources(msg) {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			/* 身份必须由**本请求的会话**决定，不能从 `events` 里抓一行猜。
			 *
			 * 旧写法是 `SELECT identity_id FROM events LIMIT 1`：没有 `ORDER BY`，取到哪行
			 * 由索引决定（实测走 `events_identity` 覆盖索引，恒取 `identity_id` 字典序最小的
			 * 那个）。多身份库里这就成了「当前会话是谁」与「查询用哪个身份」无关——反向补充
			 * 了 `ORDER BY` 也只让错得稳定，不会让它对。
			 *
			 * 而上游**已经把 `sid` 发过来了**（`bench-22/loom_system.py:702`
			 * `rpc("sources", sid=self.sid, …)`，`rpc()` 把 `**kw` 直接并入 payload），
			 * 只是这里没读。所以按会话查 `sessions` 即可，`sessions.session_id` 是主键。
			 * 查不到（会话未绑定 / 无 sid）回退 `master`，与产品「未绑会话归 master」一致。
			 */
			const sessionRow = db.prepare('SELECT identity_id FROM sessions WHERE session_id = ?').get(String(msg.sid ?? ''));
			const who = (sessionRow ?? {}).identity_id ?? 'master';
			const byFact = db.prepare(
				'SELECT source_ids FROM facts WHERE identity_id = ? AND (instr(text, ?) > 0 OR instr(?, text) > 0) LIMIT 1',
			);
			const byEvent = db.prepare(
				'SELECT l0_from, l0_to FROM events WHERE identity_id = ? AND (instr(title, ?) > 0 OR instr(?, title) > 0) LIMIT 1',
			);
			/* 偏好只活在 `preferences` 表里：产品的写入路径命中 instruction/preference 就
			 * `insertPreference` 并直接 return，不写 `facts`（`lib/index.js:7789-7796`）。
			 * 只查 facts/events 的话，常驻块里那行偏好永远查不到来源——块里明明印着它，
			 * `used_turns` 却少记一轮。
			 *
			 * **必须精确相等**，不能照抄上面 facts 的双向子串：偏好都是短句，
			 * 「不吃香菜」与「不吃香菜叶」互相包含，子串匹配会互相污染来源。
			 * 排序与产品的 `recentPreferences` 一致（`created_at DESC, id DESC`），
			 * 同文本多条时取块里实际会渲染的那条。
			 */
			const byPref = db.prepare(
				'SELECT source_l0 FROM preferences WHERE identity_id = ? AND active = 1 AND text = ? ORDER BY created_at DESC, id DESC LIMIT 1',
			);
			/* 块里的偏好行在 `content_lines` 里被 `LINE_NOTE` 剥过行尾括号，
			 * 而偏好原文可以自己就以括号结尾（「我不吃香菜（闻到就难受）」）。
			 * 剥过的正文与 `preferences.text` 不等 → 精确匹配落空 → 漏记。
			 * 上游因此把同一批行的**未剥版本**逐行对齐地一并送来（`rawLines`）；
			 * 偏好先按未剥原文查，查不到再退回剥过的正文（真存在渲染注记时）。
			 * facts/events 不吃这一份：它们的清理语义不归这个改动管。
			 */
			const spans = [];
			const lines = msg.lines ?? [];
			const rawLines = msg.rawLines ?? [];
			for (let i = 0; i < lines.length; i += 1) {
				const line = String(lines[i]).trim();
				const verbatim = i < rawLines.length ? String(rawLines[i]).trim() : line;
				if (line.length < 4) continue;
				const fact = byFact.get(who, line, line);
				if (fact !== undefined) {
					try {
						const range = JSON.parse(fact.source_ids ?? '[]');
						if (range.length >= 2) spans.push([Number(range[0]), Number(range[range.length - 1])]);
						continue;
					} catch {
						// 坏 JSON：当没找到，继续看事件表
					}
				}
				/* `source_l0` 可以是 NULL——`memory_write` 与导入这两条路径就是这么写的
				 * （`lib/index.js:12863` / `14105`）。没有来源就不记，绝不拿相邻轮次顶替：
				 * 错记比漏记更糟，它会把「没端出来」算成「端出来了」。
				 *
				 * 命中偏好就**到此为止**，不许落到下面的 events 分支：events 用的是双向
				 * 子串（`instr(title, ?) > 0 OR instr(?, title) > 0`），而一条偏好原话
				 * 往往是某个对话事件标题的一截，回退过去就会把那个事件的
				 * `l0_from..l0_to` 记成这条偏好的来源。偏好自己的来源列说了算，
				 * NULL 就是「没有来源」，不是「换张表再猜一次」。
				 */
				const pref = byPref.get(who, verbatim) ?? (verbatim === line ? undefined : byPref.get(who, line));
				if (pref !== undefined) {
					if (pref.source_l0 !== null) {
						spans.push([Number(pref.source_l0), Number(pref.source_l0)]);
					}
					continue;
				}
				const event = byEvent.get(who, line, line);
				if (event !== undefined) spans.push([Number(event.l0_from), Number(event.l0_to)]);
			}
			return { spans };
		} finally {
			db.close();
		}
	},
	/** 诊断用：库里最大的 l0 行号与行数，确认 rewind 真的把尾巴丢了。 */
	stat() {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS top FROM l0').get();
			/* `db` 也一起报：`rewind` 之后当前库换成了 `work-<n>.db`，
			 * 外部拿原来的路径读会读到一个已经被扔掉的状态（差一整个尾巴）。 */
			return { rows: row.n, top: row.top, db: dbPath };
		} finally {
			db.close();
		}
	},
	close() {
		loom?.dispose?.();
		loom = null;
		return {};
	},
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
	const text = line.trim();
	if (text === '') return;
	let msg;
	try {
		msg = JSON.parse(text);
	} catch (error) {
		stdout({ id: null, ok: false, error: `请求不是 JSON：${String(error?.message ?? error)}` });
		return;
	}
	const handler = ops[msg.op];
	if (handler === undefined) {
		stdout({ id: msg.id, ok: false, error: `没有这个 op：${msg.op}` });
		return;
	}
	Promise.resolve()
		.then(() => handler(msg))
		.then((payload) => stdout({ id: msg.id, ok: true, ...payload }))
		.catch((error) => stdout({ id: msg.id, ok: false, error: String(error?.stack ?? error) }));
});

rl.on('close', () => {
	loom?.dispose?.();
	Date.now = realNow;
	process.exit(0);
});
