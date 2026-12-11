/**
 * testMode 的行为测试。
 *
 * 这个开关的价值有两条，测试也按这两条切：
 *
 *   ① 产品常态不受影响 —— `enabled: false` 时读写、整合、工具全部照旧。
 *      只读是**评测阶段**的语义，不是插件的行为。
 *   ② 建库与评测分开 —— `ingest` 只写隔离库且允许写入；`eval` 必须指向一份
 *      已有的库，把它复制出来再工作，源库在整场评测里一个字节都不变。
 *
 * 每节都验证一件能被破坏的事，而不是只验证「配置被读进来了」。
 *
 *   node test/testmode.mjs
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let pass = 0;
let fail = 0;
function check(label, condition, detail = '') {
	if (condition) {
		pass += 1;
		console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
	}
}

let createLoom, Config;
try {
	({ createLoom } = await import('../loom-e2e/harness.mjs'));
	({ Config } = await import('../lib/index.js'));
} catch (error) {
	if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
	console.error([
		'',
		'这个测试需要 node_modules（DSH 运行时依赖）：',
		'',
		'  npm install && node test/testmode.mjs',
		'',
		`缺少的模块：${String(error.message).split('\n')[0]}`,
		''
	].join('\n'));
	process.exit(1);
}

const base = join(tmpdir(), `testmode-suite-${process.pid}-${Date.now().toString(36)}`);
const realPath = join(base, 'real', 'loom.db');

/** sha256 of a file, so "the source did not change" is a byte fact, not a claim. */
function sha256(path) {
	return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : '';
}

/** Row counts read out-of-band, so the plugin's own reporting cannot hide a write. */
function counts(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const one = (sql) => Number(db.prepare(sql).get().n);
		return {
			facts: one('SELECT count(*) AS n FROM facts'),
			events: one('SELECT count(*) AS n FROM events'),
			l0: one('SELECT count(*) AS n FROM l0')
		};
	} finally {
		db.close();
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** eval 工作目录由本进程创建，名字里带 pid；用它核对「失败有没有留下半截目录」。 */
function evalDirs() {
	return readdirSync(tmpdir()).filter((name) => name.startsWith(`memory-loom-eval-${process.pid}-`));
}

/** 一个能通过 SQLite 打开的最小源库：给路径别名测试用，不参与插件逻辑。 */
function makeSource(path) {
	mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path);
	try {
		db.exec('PRAGMA journal_mode=WAL');
		db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
		db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, v TEXT)');
		db.exec("INSERT INTO probe (v) VALUES ('anchor')");
	} finally {
		db.close();
	}
	return path;
}

/**
 * loom_hooks / loom_docs / loom_links 的完整指纹。
 *
 * `updated_at` 与 resident 都进签名：rebuild 会 upsert 这些行，即使行数不变，
 * 签名也必须变——只数行数抓不住「重建了但结果一样」。
 */
function indexState(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const one = (sql) => Number(db.prepare(sql).get().n);
		const rows = db.prepare('SELECT identity_id, ref, score, resident, cold_until, updated_at FROM loom_hooks ORDER BY identity_id, ref').all();
		return {
			hooks: rows.length,
			resident: rows.filter((row) => row.resident === 1).length,
			docs: one('SELECT count(*) AS n FROM loom_docs'),
			links: one('SELECT count(*) AS n FROM loom_links'),
			signature: JSON.stringify(rows)
		};
	} finally {
		db.close();
	}
}

/** 读会话对应的身份和钩子；与工具里 `actorOf` 的解析口径一致。 */
function hooksOf(path, sessionId = 's1') {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const session = db.prepare('SELECT identity_id FROM sessions WHERE session_id = ?').get(sessionId);
		const identityId = session?.identity_id ?? db.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
		const rows = db.prepare('SELECT ref, label, resident FROM loom_hooks WHERE identity_id = ? ORDER BY score DESC').all(identityId);
		return { identityId, rows };
	} finally {
		db.close();
	}
}

/* ── §1 默认值 ──────────────────────────────────────────────────── */
console.log('\nsection 1 默认配置');
{
	const settings = Config({ path: realPath });
	/*
	* 这条不是 testMode 的一部分，是**移植边界的证据**：bench 线把默认改成了 0，
	* 那是建库侧的另一个改动，这次没有带过来。默认值被动过，就必须在这里红。
	*/
	check('triggerTokens 默认仍是 20000（未随 testMode 移植改动）', settings.consolidation.triggerTokens === 2e4, String(settings.consolidation.triggerTokens));
	check('testMode 默认关闭', settings.testMode.enabled === false);
	check('mode 默认 auto', settings.testMode.mode === 'auto');
	check('path 默认空', settings.testMode.path === '');
}

/* ── §2 关掉时不改变任何行为（产品常态） ────────────────────────── */
console.log('\nsection 2 testMode 关闭：产品常态');
{
	/* 单独一个路径：`realPath` 在整份测试里必须始终不存在，那才是「没被碰过」的证据。 */
	const productPath = join(base, 'product', 'loom.db');
	const loom = createLoom({ dbPath: productPath, settleRounds: 1, config: { testMode: { enabled: false } } });
	check('库落在给定路径', loom.settings.path === productPath, loom.settings.path);
	check('库文件真的建了', existsSync(productPath));
	const out = await loom.call('memory_write', { text: '记住：默认关闭时写入照常' }, 's1');
	check('写入工具可用', !String(out).includes('测试评测模式'), String(out).slice(0, 60));
	check('整合没被关掉', loom.settings.consolidation.enabled === true);
	loom.dispose();
	check('产品路径之外的真实库没被创建', !existsSync(realPath));
}

/* ── §3 eval 的守卫：不许静默新建空库 ──────────────────────────── */
console.log('\nsection 3 eval 必须指向已有库');
{
	const config = (path) => ({ testMode: { enabled: true, mode: 'eval', path } });
	const expectThrow = (label, path, needle) => {
		let message = '';
		try {
			createLoom({ dbPath: realPath, settleRounds: 0, config: config(path) }).dispose();
		} catch (error) {
			message = String(error?.message ?? error);
		}
		check(label, message.includes(needle), message.slice(0, 80) || '没有抛错');
	};
	expectThrow('path 为空时拒绝', '', '需要 testMode.path');
	expectThrow(':memory: 被拒绝', ':memory:', '需要 testMode.path');
	expectThrow('文件不存在时拒绝', join(base, 'nope', 'loom.db'), '不存在');
	check('真实库没有被顺手建出来', !existsSync(realPath));
}

/* ── §4 ingest：建库可写，落在隔离路径 ─────────────────────────── */
const sourcePath = join(base, 'built', 'loom.db');
console.log('\nsection 4 ingest：建库');
{
	const built = createLoom({
		dbPath: realPath,
		settleRounds: 4,
		/*
		* `triggerTokens: 0` 是**测试本地**的覆写，不是产品默认值（§1 钉着默认 20000）。
		* 不覆写的话，这个短库永远到不了整合门槛，就验不了「建库相整合是开的」。
		*/
		config: { testMode: { enabled: true, mode: 'ingest', path: sourcePath }, consolidation: { triggerTokens: 0 } }
	});
	check('库落在隔离路径', built.settings.path === sourcePath, built.settings.path);
	check('产品库没有被创建', !existsSync(realPath));
	check('建库相整合是开的', built.settings.consolidation.enabled === true);
	const out = String(await built.call('memory_write', { text: '用户叫林舟，在杭州做后端' }, 's1'));
	check('写入工具可用', !out.includes('测试评测模式'), out.slice(0, 60));
	await built.turn('s1', '我下周三要去杭州出差，记得提醒我带充电器', '记下了：下周三杭州，带充电器。', { at: Date.parse('2026-05-01T09:00:00+08:00') });
	await built.turn('s1', '我偏好靠窗的座位', '记下了：靠窗。', { at: Date.parse('2026-05-01T09:20:00+08:00') });
	check('整合照常跑（facts > 0）', counts(sourcePath).facts > 0, JSON.stringify(counts(sourcePath)));
	/* 索引里也要有钩子：§15 的 action 断言需要真实数据，不能让前提为空。 */
	await built.call('memory_index', { action: 'rebuild' }, 's1');
	check('建库相钩子索引已建立', hooksOf(sourcePath).rows.length > 0, `${hooksOf(sourcePath).rows.length} 条`);
	built.dispose();
}

/* ── §5 ingest 不许写产品的库 ───────────────────────────────────── */
console.log('\nsection 5 ingest 与产品路径重合时拒绝');
{
	let message = '';
	try {
		createLoom({ dbPath: realPath, settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: realPath } } }).dispose();
	} catch (error) {
		message = String(error?.message ?? error);
	}
	check('同一文件被拒绝', message.includes('同一个文件'), message.slice(0, 80) || '没有抛错');
	check('产品库仍然没有被创建', !existsSync(realPath));
}

/* ── §6 eval：复制后工作，源库字节不变 ─────────────────────────── */
console.log('\nsection 6 eval：源库只读');
const before = { sha: sha256(sourcePath), rows: counts(sourcePath) };
let workingPath = '';
{
	const evaluated = createLoom({
		dbPath: realPath,
		settleRounds: 4,
		config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } }
	});
	workingPath = evaluated.settings.path;
	check('工作副本不是源库', workingPath !== sourcePath, workingPath);
	check('工作副本在临时目录', workingPath.toLowerCase().startsWith(tmpdir().toLowerCase()), workingPath);
	check('副本文件存在', existsSync(workingPath));
	check('settings 记住源库', evaluated.settings.testMode.sourcePath === sourcePath);
	check('产品库没有被打开', !existsSync(realPath));
	check('整合被关掉', evaluated.settings.consolidation.enabled === false);

	/*
	* 十个会被拒的工具：八个写入 + `demo` + `handoff`。
	* 后两个 README 没有点名，但白名单之外就一律拒绝——这条断言就是防止有人
	* 把它改成黑名单（黑名单会漏掉「下一个加进来的工具」）。
	*/
	const writes = ['memory_write', 'memory_forget', 'memory_settle', 'memory_resolve', 'memory_import', 'memory_persona', 'memory_identity', 'memory_profile', 'memory_demo', 'memory_handoff'];
	for (const name of writes) {
		const out = String(await evaluated.call(name, {}, 's1'));
		check(`${name} 被拒绝`, out.includes('测试评测模式'), out.slice(0, 40));
	}

	/*
	* 七个仍然可用：六个读取 + `attribution`。
	* `memory_attribution` 是只读自检（v12 的第 17 个工具），漏掉它会让评测连
	* 「库里有多少条不知道是谁说的」都问不出来，而且拒绝文案还会说它「会改动记忆」。
	*/
	const reads = ['memory_search', 'memory_expand', 'memory_episodes', 'memory_index', 'memory_doctor', 'memory_pack', 'memory_attribution'];
	for (const name of reads) {
		const args = name === 'memory_expand' ? { ref: 'E1' } : name === 'memory_index' ? { action: 'view' } : {};
		let out = '';
		try {
			out = String(await evaluated.call(name, args, 's1'));
		} catch (error) {
			out = String(error?.message ?? error);
		}
		check(`${name} 仍然可用`, !out.includes('测试评测模式'), out.slice(0, 40));
	}

	/* 评测里照常提问：L0 要能记下当前问句，否则 lastUserText 拿不到检索 query。 */
	await evaluated.turn('s1', '我下周三去哪出差？', '杭州。', { at: Date.parse('2026-05-02T10:00:00+08:00') });
	const block = String(evaluated.memoryBlock('s1'));
	check('常驻块非空（读的是已有库）', block.trim().length > 0, `${block.length} 字符`);
	check('块里看得到已有记忆', block.includes('杭州') || block.includes('靠窗'), block.slice(0, 80));

	/*
	* 工作副本的断言必须赶在 dispose 之前：默认清理会把它删掉（§7 核对删除本身）。
	* 副本里整合是关的：评测自己的提问不许变成新事实；capture 仍然开着，要看得到新轮次。
	*/
	const workingRows = counts(workingPath);
	check('工作副本的 facts 与源库一致（整合没跑）', workingRows.facts === before.rows.facts, `${before.rows.facts} → ${workingRows.facts}`);
	check('工作副本收了评测轮次（capture 开）', workingRows.l0 > before.rows.l0, `${before.rows.l0} → ${workingRows.l0}`);
	const workingDir = dirname(workingPath);
	evaluated.dispose();
	let secondDisposeThrew = false;
	try {
		evaluated.dispose();
	} catch {
		secondDisposeThrew = true;
	}
	check('重复 dispose 不抛错', !secondDisposeThrew);
	check('dispose 后工作副本已删除', !existsSync(workingPath));
	check('dispose 后 -wal / -shm 也不在', !existsSync(`${workingPath}-wal`) && !existsSync(`${workingPath}-shm`));
	check('dispose 后实例自己的工作目录已删除', !existsSync(workingDir));
}

/* ── §7 评测跑完：源库逐字节相同，facts/events 没动 ────────────── */
console.log('\nsection 7 评测后源库不变');
{
	check('源库 sha256 未变', sha256(sourcePath) === before.sha, `${before.sha.slice(0, 12)} → ${sha256(sourcePath).slice(0, 12)}`);
	const after = counts(sourcePath);
	check('facts 未变', after.facts === before.rows.facts, `${before.rows.facts} → ${after.facts}`);
	check('events 未变', after.events === before.rows.events, `${before.rows.events} → ${after.events}`);
	check('l0 未变', after.l0 === before.rows.l0, `${before.rows.l0} → ${after.l0}`);
}

/* ── §8 可复现：同一份库评测两次，起点相同 ─────────────────────── */
console.log('\nsection 8 同一份库可重复评测');
{
	const runs = [];
	for (let i = 0; i < 2; i++) {
		const loom = createLoom({
			dbPath: realPath,
			settleRounds: 2,
			config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } }
		});
		await loom.turn('s1', '我下周三去哪出差？', '杭州。', { at: Date.parse('2026-05-02T10:00:00+08:00') });
		runs.push(counts(loom.settings.path));
		loom.dispose();
	}
	check('两次的 facts 起点相同', runs[0].facts === runs[1].facts, `${runs[0].facts} / ${runs[1].facts}`);
	check('两次的 events 起点相同', runs[0].events === runs[1].events, `${runs[0].events} / ${runs[1].events}`);
}

/* ── §9 doctor 说出自己在哪一相 ─────────────────────────────────── */
console.log('\nsection 9 doctor 自报');
{
	const evalLoom = createLoom({
		dbPath: realPath,
		settleRounds: 0,
		config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } }
	});
	const evalText = String(await evalLoom.call('memory_doctor', {}, 's1'));
	check('报告「评测」', evalText.includes('评测'), evalText.split('\n').find((line) => line.includes('测试模式')) ?? '');
	check('报告源库', evalText.includes(sourcePath));
	check('报告写入被拒', evalText.includes('写入类工具已拒绝'));
	check('报告整合已关闭', evalText.includes('整合已关闭'));
	evalLoom.dispose();

	const ingestLoom = createLoom({
		dbPath: realPath,
		settleRounds: 0,
		config: { testMode: { enabled: true, mode: 'ingest', path: join(base, 'doctor', 'loom.db') } }
	});
	const ingestText = String(await ingestLoom.call('memory_doctor', {}, 's1'));
	check('报告「建库」', ingestText.includes('建库'), ingestText.split('\n').find((line) => line.includes('测试模式')) ?? '');
	ingestLoom.dispose();
}

/* ── §10 兼容 bench.1 的 readOnly ──────────────────────────────── */
console.log('\nsection 10 readOnly 兼容');
{
	const loom = createLoom({
		dbPath: realPath,
		settleRounds: 0,
		config: { testMode: { enabled: true, readOnly: false, path: join(base, 'compat', 'loom.db') } }
	});
	const out = String(await loom.call('memory_write', { text: '兼容路径可写' }, 's1'));
	check('readOnly=false 等价 ingest（写入不被拒）', !out.includes('测试评测模式'), out.slice(0, 40));
	loom.dispose();
}

/* ── §11 自定义前缀：拒绝文案也得跟着改 ────────────────────────── */
console.log('\nsection 11 toolPrefix 下的拒绝文案');
{
	/*
	* 只读包装换掉的是 `execute`，`defineLoomTool` 那层统一改名不经过它。
	* 不自己再过一次，`toolPrefix: loom_` 时文案会指着一个不存在的 `memory_search`。
	*/
	const loom = createLoom({
		dbPath: realPath,
		settleRounds: 0,
		config: { toolPrefix: 'loom_', testMode: { enabled: true, mode: 'eval', path: sourcePath } }
	});
	const out = String(await loom.call('loom_write', {}, 's1'));
	check('拒绝文案用注册名', out.includes('loom_write'), out.slice(0, 60));
	check('文案里的读取工具也用新前缀', out.includes('loom_search') && !out.includes('memory_search'), out.slice(0, 120));
	const attribution = String(await loom.call('loom_attribution', {}, 's1'));
	check('新前缀下 attribution 仍然可用', !attribution.includes('测试评测模式'), attribution.slice(0, 40));
	loom.dispose();
}

/* ── §12 路径别名：任何落到产品库上的写法都必须拒绝 ────────────── */
console.log('\nsection 12 路径身份：别名、相对路径、硬链接');
{
	const aliasDir = join(base, 'alias');
	const srcA = makeSource(join(aliasDir, 'a.db'));
	const srcB = makeSource(join(aliasDir, 'b.db'));
	const evalOf = (product, target) => {
		let message = '';
		try {
			createLoom({ dbPath: product, settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: target } } }).dispose();
		} catch (error) {
			message = String(error?.message ?? error);
		}
		return message;
	};

	check('绝对路径完全相同：拒绝', evalOf(srcA, srcA).includes('同一个文件'));

	/*
	* 相对路径按运行时 cwd 解析：换进目录再用相对写法指回同一个库，也必须认出。
	* 产品的 dbPath 保持绝对，正好复现「绝对 / 相对混写」的绕过。
	*/
	const savedCwd = process.cwd();
	process.chdir(base);
	let relativeMessage = '';
	try {
		relativeMessage = evalOf(srcA, relative(base, srcA));
	} finally {
		process.chdir(savedCwd);
	}
	check('产品的绝对路径 vs 评测的相对路径：拒绝', relativeMessage.includes('同一个文件'), relativeMessage.slice(0, 80) || '没有抛错');

	const linkPath = join(aliasDir, 'link.db');
	let symlinkOk = true;
	try {
		symlinkSync(srcA, linkPath, 'file');
	} catch {
		symlinkOk = false;
	}
	check('平台支持 symlink', symlinkOk);
	if (symlinkOk) check('符号链接别名：拒绝', evalOf(srcA, linkPath).includes('同一个文件'));

	const hardPath = join(aliasDir, 'hard.db');
	let hardlinkOk = true;
	try {
		linkSync(srcA, hardPath);
	} catch {
		hardlinkOk = false;
	}
	check('平台支持 hardlink', hardlinkOk);
	if (hardlinkOk) check('硬链接别名：拒绝（dev/ino 判定）', evalOf(srcA, hardPath).includes('同一个文件'));

	const other = createLoom({ dbPath: srcA, settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: srcB } } });
	const otherWorking = other.settings.path;
	check('两个独立库：允许评测', otherWorking !== srcB && existsSync(otherWorking), otherWorking);
	other.dispose();
	check('独立库的副本也默认清理', !existsSync(otherWorking));

	/* `:memory:` 是唯一不需要文件身份的路径，不能被误伤。 */
	const mem = createLoom({ dbPath: join(base, 'mem', 'unused.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: ':memory:' } } });
	check(':memory: ingest 照常可用', mem.settings.path === ':memory:', mem.settings.path);
	const memOut = String(await mem.call('memory_write', { text: '内存库可写' }, 's1'));
	check(':memory: ingest 不被误拒', !memOut.includes('测试评测模式'), memOut.slice(0, 40));
	mem.dispose();
	check(':memory: 不落盘', !existsSync(join(base, 'mem', 'unused.db')));

	/*
	* 都还不存在的路径：父目录 realpath + 剩余段规范化后仍然相同，ingest 必须拒绝。
	* 产品库在首次启动时才创建，这条分支正是「还没建出来」的现场。
	*/
	const normProduct = join(base, 'norm', 'product.db');
	const normIngest = join(base, 'norm', 'child', '..', 'product.db');
	let normMessage = '';
	try {
		createLoom({ dbPath: normProduct, settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: normIngest } } }).dispose();
	} catch (error) {
		normMessage = String(error?.message ?? error);
	}
	check('尚不存在的路径经父目录规范化后仍能认出', normMessage.includes('同一个文件'), normMessage.slice(0, 80) || '没有抛错');
}

/* ── §13 快照一致性：未 checkpoint 的 WAL、并发写、失败清理 ─────── */
console.log('\nsection 13 一致性快照');
{
	/*
	* 未 checkpoint 的 WAL：另开写连接提交一行后保持连接开着。逐文件复制会漏掉
	* 这一行（或拿到撕裂的 main / -wal 组合），SQLite 快照必须能看见它。
	*/
	const walSource = makeSource(join(base, 'wal', 'loom.db'));
	const writer = new DatabaseSync(walSource);
	writer.exec('PRAGMA busy_timeout = 5000');
	writer.exec("INSERT INTO meta (key, value) VALUES ('probe.wal', 'uncheckpointed')");
	const mainBefore = sha256(walSource);
	const walBefore = sha256(`${walSource}-wal`);
	const snapshotLoom = createLoom({ dbPath: join(base, 'wal', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: walSource } } });
	const snapPath = snapshotLoom.settings.path;
	const snapMeta = (() => {
		const db = new DatabaseSync(snapPath, { readOnly: true });
		try {
			return { integrity: db.prepare('PRAGMA integrity_check').get().integrity_check, value: db.prepare("SELECT value FROM meta WHERE key = 'probe.wal'").get()?.value };
		} finally {
			db.close();
		}
	})();
	check('快照包含尚未 checkpoint 的 WAL 提交', snapMeta.value === 'uncheckpointed', String(snapMeta.value));
	check('快照完整性通过', snapMeta.integrity === 'ok');
	check('取快照不改源库主文件字节', sha256(walSource) === mainBefore);
	check('取快照不改源库 -wal 字节', sha256(`${walSource}-wal`) === walBefore);
	check('产品库没有被创建', !existsSync(join(base, 'wal', 'product.db')));
	snapshotLoom.dispose();
	writer.close();

	/*
	* 并发提交：子进程每 5 ms 提交一行，父进程在写入期间取快照。
	* 覆盖边界：这里证明「写入并发时取到的快照完整且不空」；更细的多次快照
	* 单调性由驱动探针单独验证，不在本套件里做时序断言。
	*/
	const liveSource = makeSource(join(base, 'live', 'loom.db'));
	const childScript = `
		const { DatabaseSync } = require('node:sqlite');
		const db = new DatabaseSync(process.env.LIVE_DB);
		db.exec('PRAGMA busy_timeout = 5000');
		let i = 0;
		const timer = setInterval(() => {
			db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('live.' + i, String(i));
			i += 1;
			if (i >= 200) { clearInterval(timer); db.close(); }
		}, 5);
	`;
	const child = spawn(process.execPath, ['-e', childScript], { env: { ...process.env, LIVE_DB: liveSource }, stdio: 'ignore' });
	await sleep(150);
	const concurrentLoom = createLoom({ dbPath: join(base, 'live', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: liveSource } } });
	const concurrentSnap = concurrentLoom.settings.path;
	const concurrentCheck = (() => {
		const db = new DatabaseSync(concurrentSnap, { readOnly: true });
		try {
			return { integrity: db.prepare('PRAGMA integrity_check').get().integrity_check, rows: Number(db.prepare('SELECT count(*) AS n FROM meta').get().n) };
		} finally {
			db.close();
		}
	})();
	check('并发提交期间取到的快照完整性通过', concurrentCheck.integrity === 'ok');
	check('并发快照不是空库', concurrentCheck.rows > 0, String(concurrentCheck.rows));
	check('并发取快照后源库仍可读', (() => {
		const db = new DatabaseSync(liveSource, { readOnly: true });
		try {
			return db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
		} finally {
			db.close();
		}
	})());
	concurrentLoom.dispose();
	child.kill();
	await new Promise((resolve) => {
		if (child.exitCode !== null) resolve();
		else child.once('exit', resolve);
	});

	/* 源库损坏：安全失败（说明原因、不退回复制），且不留半截工作目录。 */
	const badSource = join(base, 'bad', 'garbage.db');
	mkdirSync(dirname(badSource), { recursive: true });
	writeFileSync(badSource, 'not a database');
	const dirsBefore = evalDirs().length;
	let badMessage = '';
	let badThrew = false;
	try {
		createLoom({ dbPath: join(base, 'bad', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: badSource } } });
	} catch (error) {
		badThrew = true;
		badMessage = String(error?.message ?? error);
	}
	check('损坏源库：启动失败', badThrew);
	check('错误说明快照与「不退回文件复制」', badMessage.includes('一致性快照') && badMessage.includes('不会退回'), badMessage.slice(0, 100));
	check('失败后没有遗留工作目录', evalDirs().length === dirsBefore, `${dirsBefore} → ${evalDirs().length}`);
}

/* ── §14 生命周期：多实例隔离、清理失败可观测、产品库不被删 ─────── */
console.log('\nsection 14 生命周期');
{
	const a = createLoom({ dbPath: join(base, 'multi', 'product-a.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const b = createLoom({ dbPath: join(base, 'multi', 'product-b.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const aPath = a.settings.path;
	const bPath = b.settings.path;
	check('两个实例拿到不同目录', dirname(aPath) !== dirname(bPath));
	a.dispose();
	check('dispose A 只删 A 自己的目录', !existsSync(aPath) && existsSync(bPath));
	check('B 仍然可读', Number.isFinite(counts(bPath).facts), String(counts(bPath).facts));
	b.dispose();
	check('B 随后也被清理', !existsSync(bPath));

	/* 删除失败：外部连接占着副本。必须 warn、保留现场，不能静默当作成功。 */
	const held = createLoom({ dbPath: join(base, 'held', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const heldDir = dirname(held.settings.path);
	const keeper = new DatabaseSync(held.settings.path, { readOnly: true });
	held.dispose();
	const warns = held.logs().filter((line) => line.level === 'warn' && line.message.includes('清理'));
	check('删不掉时留下 warn', warns.length > 0, warns[0]?.message.slice(0, 100) ?? '没有 warn');
	check('删不掉时目录原样保留', existsSync(heldDir));
	keeper.close();
	rmSync(heldDir, { recursive: true, force: true });
	check('外部连接关闭后可人工收尾', !existsSync(heldDir));

	/* 产品库自身：正常创建后，eval 跑完仍然在、字节不变。 */
	const productOnly = join(base, 'product-keep', 'loom.db');
	const plain = createLoom({ dbPath: productOnly, settleRounds: 1, config: { testMode: { enabled: false } } });
	await plain.call('memory_write', { text: '产品库自身' }, 's1');
	plain.dispose();
	const productSha = sha256(productOnly);
	const evaluated = createLoom({ dbPath: productOnly, settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	evaluated.dispose();
	check('eval 之后产品库仍在且字节未变', existsSync(productOnly) && sha256(productOnly) === productSha);
}

/* ── §15 memory_index：action 级只读闸门，按库状态验证 ──────────── */
console.log('\nsection 15 memory_index 的 action 闸门');
{
	const loom = createLoom({ dbPath: join(base, 'index', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const working = loom.settings.path;
	const { rows, identityId } = hooksOf(working);
	check('源库里有钩子可查（前提）', rows.length > 0, `${rows.length} 条`);
	const anchor = rows[0];
	const query = anchor.label.slice(0, 2);
	/*
	* 造一格真实驻留：源库 rebuild 之后 resident 可能全是 0，直接 view 只会走
	* 「索引为空」那条分支，渲染驻留的路径就没人验证。先只留 anchor 一条驻留，
	* 再取签名；后面的「无驻留」用例仍然把整列清零。
	*/
	const seed = new DatabaseSync(working);
	seed.exec('PRAGMA busy_timeout = 5000');
	seed.prepare('UPDATE loom_hooks SET resident = 0').run();
	seed.prepare('UPDATE loom_hooks SET resident = 1 WHERE identity_id = ? AND ref = ?').run(identityId, anchor.ref);
	seed.close();
	const state = indexState(working);

	const searched = String(await loom.call('memory_index', { action: 'search', query }, 's1'));
	check('search 可用且能命中', searched.includes(anchor.ref), searched.slice(0, 80));
	check('search 不改索引', indexState(working).signature === state.signature);

	let viewed = '';
	try {
		viewed = String(await loom.call('memory_index', { action: 'view' }, 's1'));
	} catch (error) {
		viewed = String(error?.message ?? error);
	}
	check('view 可用（有驻留时渲染驻留）', viewed.includes('驻留') && viewed.includes(anchor.ref), viewed.slice(0, 60));
	check('view 不改索引', indexState(working).signature === state.signature);

	for (const [action, extra] of [['promote', { ref: anchor.ref }], ['rebuild', {}], ['gc', {}]]) {
		const out = String(await loom.call('memory_index', { action, ...extra }, 's1'));
		check(`${action} 被拒绝`, out.includes('测试评测模式'), out.slice(0, 50));
		check(`${action} 不改索引`, indexState(working).signature === state.signature);
	}

	/* 缺失 / 未知 / 大小写不对：都不能掉进「默认 view 顺便 rebuild」的写路径。 */
	for (const [label, args] of [['action 缺失', {}], ['未知 action', { action: 'purge' }], ['大小写不对', { action: 'SEARCH' }]]) {
		let message = '';
		try {
			message = String(await loom.call('memory_index', args, 's1'));
		} catch (error) {
			message = String(error?.message ?? error);
		}
		check(`${label} 不落入写分支`, message.includes('invalid arguments') || message.includes('测试评测模式'), message.slice(0, 60));
		check(`${label} 不改索引`, indexState(working).signature === state.signature);
	}

	/*
	* 无驻留时 view 必须跳过自动 rebuild：清零 resident 后，view 只该报空，
	* loom_hooks 的行数、resident、updated_at 全部原样（rebuild 会 upsert）。
	*/
	const rw = new DatabaseSync(working);
	rw.exec('PRAGMA busy_timeout = 5000');
	rw.prepare('UPDATE loom_hooks SET resident = 0').run();
	rw.close();
	const emptyState = indexState(working);
	const emptyView = String(await loom.call('memory_index', { action: 'view' }, 's1'));
	check('无驻留时 view 报空而不是重建', emptyView === '索引为空。', emptyView.slice(0, 50));
	check('无驻留时 view 不重建（签名不变）', indexState(working).signature === emptyState.signature);
	check('无驻留时 view 不动 docs / links', indexState(working).docs === emptyState.docs && indexState(working).links === emptyState.links);
	loom.dispose();
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
rmSync(base, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
