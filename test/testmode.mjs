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
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

let createLoom, createLoomWithTimers, Config, runTeardown;
try {
	({ createLoom, createLoomWithTimers } = await import('../loom-e2e/harness.mjs'));
	({ Config, runTeardown } = await import('../lib/index.js'));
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

/** eval 工作目录的名字前缀；mkdtemp 在后面接随机段，所以这里只按前缀观察，不靠它清理。 */
function evalDirs() {
	return readdirSync(tmpdir()).filter((name) => name.startsWith('memory-loom-eval-'));
}

/** ingest 临时目录同理；它没有 dispose 清理，测试自己收尾。 */
function ingestDirs() {
	return readdirSync(tmpdir()).filter((name) => name.startsWith('memory-loom-ingest-'));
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
 * `updated_at`、resident、access_count 都进签名：rebuild 会 upsert 这些行，即使
 * 行数不变，签名也必须变——只数行数抓不住「重建了但结果一样」。access_count 还
 * 单独证明 expand 没有偷偷 noteAccess。
 */
function indexState(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const one = (sql) => Number(db.prepare(sql).get().n);
		const rows = db.prepare('SELECT identity_id, ref, score, resident, access_count, cold_until, updated_at FROM loom_hooks ORDER BY identity_id, ref').all();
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

/** 只取参与评分、与时间无关的列，用来比较两次 rebuild 的结果。 */
function hookScores(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return db.prepare('SELECT identity_id, ref, score, resident, access_count FROM loom_hooks ORDER BY identity_id, ref').all();
	} finally {
		db.close();
	}
}

/** 用 SQLite 自己的快照把一份库复制到新文件（测试里造对照副本）。 */
function snapshotTo(source, target) {
	mkdirSync(dirname(target), { recursive: true });
	const db = new DatabaseSync(source, { readOnly: true });
	try {
		writeFileSync(target, db.serialize(), { flag: 'wx' });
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
		const rows = db.prepare('SELECT ref, label, resident, access_count FROM loom_hooks WHERE identity_id = ? ORDER BY score DESC').all(identityId);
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
	* 十一个会被拒的工具：八个写入 + `demo` + `handoff` + `pack`。
	* `pack` 以前在只读表里，但它会写 `loom_docs` / `loom_links` 并 rebuild；这里
	* 必须给足 title / text，空参数会被 schema 先拒掉，证明不了白名单。
	* 白名单之外一律拒绝——这条断言防止有人把它改成会漏掉新工具的黑名单。
	*/
	const writeState = indexState(workingPath);
	const writeRows = counts(workingPath);
	const writes = [
		['memory_write', { text: '评测写入' }],
		['memory_forget', { ref: 'F1' }],
		['memory_settle', {}],
		['memory_resolve', { ref: 'F1' }],
		['memory_import', {}],
		['memory_persona', {}],
		['memory_identity', {}],
		['memory_profile', {}],
		['memory_demo', {}],
		['memory_handoff', {}],
		['memory_pack', { title: '评测整理', text: '一段正文，用来证明 pack 在评测里不写库。' }]
	];
	for (const [name, args] of writes) {
		const out = String(await evaluated.call(name, args, 's1'));
		check(`${name} 被拒绝`, out.includes('测试评测模式'), out.slice(0, 40));
	}
	check('写入类工具没有改索引（含 docs / links）', indexState(workingPath).signature === writeState.signature);
	check('写入类工具没有改 docs / links 行数', indexState(workingPath).docs === writeState.docs && indexState(workingPath).links === writeState.links);
	check('写入类工具没有改 facts / events / l0', JSON.stringify(counts(workingPath)) === JSON.stringify(writeRows), JSON.stringify(counts(workingPath)));

	/*
	* 六个工具仍然可用：五个读取 + `attribution`。`index` 在 §15 按 action 另测。
	* `memory_attribution` 是只读自检（v12 的第 17 个工具），漏掉它会让评测连
	* 「库里有多少条不知道是谁说的」都问不出来。
	*
	* 「没吐拒绝文案」不等于只读：每种读取连调两次，前后核对索引签名、行数和
	* access_count。expand 的 access_count 也在签名里，schema 报错同样会露出来。
	*/
	const reads = [
		['memory_search', { query: '杭州' }],
		['memory_expand', { ref: 'E1' }],
		['memory_episodes', {}],
		['memory_index', { action: 'search', query: '杭州' }],
		['memory_doctor', {}],
		['memory_attribution', {}]
	];
	const readState = indexState(workingPath);
	const readRows = counts(workingPath);
	for (let round = 0; round < 2; round += 1) {
		for (const [name, args] of reads) {
			let out = '';
			try {
				out = String(await evaluated.call(name, args, 's1'));
			} catch (error) {
				out = String(error?.message ?? error);
			}
			check(`${name} 仍然可用（第 ${round + 1} 次）`, !out.includes('测试评测模式') && !out.includes('invalid arguments'), out.slice(0, 40));
			if (name === 'memory_expand') check('expand 真取到了正文', out.includes('【正文'), out.slice(0, 40));
		}
	}
	const afterReads = indexState(workingPath);
	check('允许的读取连调两次不改索引', afterReads.signature === readState.signature);
	check('允许的读取连调两次不改 docs / links', afterReads.docs === readState.docs && afterReads.links === readState.links);
	check('允许的读取连调两次不改 facts / events / l0', JSON.stringify(counts(workingPath)) === JSON.stringify(readRows));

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

/* ── §16 expand 不写 access_count；重建结果不被读取改变 ─────────── */
console.log('\nsection 16 expand 是纯读');
{
	const loom = createLoom({ dbPath: join(base, 'expand', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const working = loom.settings.path;
	const { rows } = hooksOf(working);
	const target = rows.find((row) => /^E\d+$/u.test(row.ref));
	check('有事件钩子可展开（前提）', target !== undefined, rows.map((row) => row.ref).join(' '));
	const before = rows.find((row) => row.ref === target.ref)?.access_count;
	const expanded = String(await loom.call('memory_expand', { ref: target.ref }, 's1'));
	check('expand 取到正文', expanded.includes('【正文'), expanded.slice(0, 40));
	const after = hooksOf(working).rows.find((row) => row.ref === target.ref)?.access_count;
	check('expand 不改 access_count', after === before, `${before} → ${after}`);

	/*
	* 直接比较「读过」与「没读过」两棵重建结果：如果 expand 留下 access_count
	* （评分里有 .05 * log1p(access)），同源同数据的两次 rebuild 必须分叉。
	* 工作副本里多出评测轮次，所以只比两边共有的 ref；`T` 的分数固定为 .8。
	*/
	const readCopy = join(base, 'expand', 'read.db');
	const pristineCopy = join(base, 'expand', 'pristine.db');
	snapshotTo(working, readCopy);
	snapshotTo(sourcePath, pristineCopy);
	loom.dispose();
	const rebuilt = (path) => createLoom({ dbPath: path, settleRounds: 0, config: { testMode: { enabled: false } } });
	const readLoom = rebuilt(readCopy);
	const pristineLoom = rebuilt(pristineCopy);
	check('对照库读到同一套数据（前提）', hookScores(readCopy).length > 0 && hookScores(pristineCopy).length > 0);
	await readLoom.call('memory_index', { action: 'rebuild' }, 's1');
	await pristineLoom.call('memory_index', { action: 'rebuild' }, 's1');
	const left = new Map(hookScores(readCopy).map((row) => [`${row.identity_id}/${row.ref}`, row]));
	const right = new Map(hookScores(pristineCopy).map((row) => [`${row.identity_id}/${row.ref}`, row]));
	const shared = [...left.keys()].filter((key) => right.has(key));
	check('重建后仍有共有钩子（前提）', shared.length > 0, `${shared.length} 条`);
	const accessDiff = shared.filter((key) => left.get(key).access_count !== right.get(key).access_count);
	const residentDiff = shared.filter((key) => left.get(key).resident !== right.get(key).resident);
	const scoreDiff = shared.filter((key) => Math.abs(left.get(key).score - right.get(key).score) > 1e-9);
	check('读过与没读过的 access_count 相同', accessDiff.length === 0, accessDiff.map((key) => left.get(key).ref).join(' '));
	check('读过与没读过的 resident 相同', residentDiff.length === 0, residentDiff.map((key) => left.get(key).ref).join(' '));
	check('读过与没读过的评分相同', scoreDiff.length === 0, scoreDiff.map((key) => `${left.get(key).ref}:${left.get(key).score}≠${right.get(key).score}`).join(' '));
	check('展开过的 ref 仍在重建结果里', left.has([...left.keys()].find((key) => key.endsWith(`/${target.ref}`))));
	readLoom.dispose();
	pristineLoom.dispose();
}

/* ── §17 启动窗口：每个失败点都要把副本收干净 ──────────────────── */
console.log('\nsection 17 启动失败清理');
{
	const faultBase = join(base, 'faults', 'source.db');
	snapshotTo(sourcePath, faultBase);
	const baseline = evalDirs().length;
	const attempt = (options) => {
		let message = '';
		try {
			createLoom({ dbPath: realPath, settleRounds: 0, ...options }).dispose();
		} catch (error) {
			message = String(error?.message ?? error);
		}
		return message;
	};
	const evalConfig = { testMode: { enabled: true, mode: 'eval', path: faultBase } };

	/* ① 工具名冲突：副本已经建好，引擎还没打开。 */
	const collision = attempt({ presetTools: ['memory_search'], config: evalConfig });
	check('工具名冲突让启动失败', collision.includes('工具名'), collision.slice(0, 60) || '没有抛错');
	check('冲突失败后没有遗留工作目录', evalDirs().length === baseline, `${baseline} → ${evalDirs().length}`);

	/* ② MemoryEngine.open 失败：identities 缺列，ensureMaster 的 INSERT 打不进去。 */
	const engineBad = join(base, 'faults', 'engine-bad.db');
	snapshotTo(faultBase, engineBad);
	const tamper = new DatabaseSync(engineBad);
	tamper.exec('PRAGMA foreign_keys = OFF');
	tamper.exec('DROP TABLE identities');
	tamper.exec('CREATE TABLE identities (id TEXT PRIMARY KEY)');
	tamper.close();
	const engineFailure = attempt({ config: { testMode: { enabled: true, mode: 'eval', path: engineBad } } });
	check('引擎打开失败让启动失败', engineFailure.includes('identities'), engineFailure.slice(0, 80) || '没有抛错');
	check('引擎失败后没有遗留工作目录', evalDirs().length === baseline, `${baseline} → ${evalDirs().length}`);

	/* ③ HookIndex 初始化失败：loom_hooks 是视图，CREATE INDEX ON view 必抛。 */
	const hookBad = join(base, 'faults', 'hook-bad.db');
	snapshotTo(faultBase, hookBad);
	const tamperHook = new DatabaseSync(hookBad);
	tamperHook.exec('DROP TABLE loom_hooks');
	tamperHook.exec(`CREATE VIEW loom_hooks AS SELECT '' AS identity_id, '' AS ref, '' AS kind, 0 AS target, '' AS label, 0 AS score, 0 AS tokens, 0 AS resident, 0 AS access_count, NULL AS cold_until, 0 AS updated_at`);
	tamperHook.close();
	const hookFailure = attempt({ config: { testMode: { enabled: true, mode: 'eval', path: hookBad } } });
	check('索引初始化失败让启动失败', hookFailure.includes('views may not be indexed'), hookFailure.slice(0, 80) || '没有抛错');
	check('索引失败后没有遗留工作目录', evalDirs().length === baseline, `${baseline} → ${evalDirs().length}`);

	/* 失败也不能动源库本身。 */
	check('故障源库仍可读且行数不变', counts(faultBase).facts > 0);
}

/* ── §18 挂载与后台维护不触发自动重建 ──────────────────────────── */
console.log('\nsection 18 挂载与维护的自动重建');
{
	/* 挂载：评测里第一次取索引块不得 rebuild。 */
	const mountBase = join(base, 'mount', 'source.db');
	snapshotTo(sourcePath, mountBase);
	const clearResident = (path) => {
		const db = new DatabaseSync(path);
		db.exec('PRAGMA busy_timeout = 5000');
		db.prepare('UPDATE loom_hooks SET resident = 0').run();
		db.close();
	};

	const evalLoom = createLoom({ dbPath: join(base, 'mount', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: mountBase } } });
	const evalPath = evalLoom.settings.path;
	clearResident(evalPath);
	const mountState = indexState(evalPath);
	const evalBlock = String(evalLoom.indexBlock('s9'));
	check('无驻留时不渲染（前提）', evalBlock === '', evalBlock.slice(0, 40));
	check('评测首次挂载不自动 rebuild', indexState(evalPath).signature === mountState.signature);
	evalLoom.dispose();

	/* 对照：同一份库用常态打开，挂载会 rebuild（updated_at 全部被重写）。 */
	const plainCopy = join(base, 'mount', 'plain.db');
	snapshotTo(mountBase, plainCopy);
	clearResident(plainCopy);
	const plainState = indexState(plainCopy);
	const plainLoom = createLoom({ dbPath: plainCopy, settleRounds: 0, config: { testMode: { enabled: false } } });
	String(plainLoom.indexBlock('s9'));
	check('常态挂载确实 rebuild（签名改变）', indexState(plainCopy).signature !== plainState.signature);
	plainLoom.dispose();

	/* 后台维护：评测里 tick 不得 rebuild；常态里同样的 tick 会。 */
	const tickEval = createLoomWithTimers({ dbPath: join(base, 'tick', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: mountBase } } });
	const evalTickPath = tickEval.loom.settings.path;
	clearResident(evalTickPath);
	const tickState = indexState(evalTickPath);
	check('评测捕获到维护定时器（前提）', tickEval.timers.length > 0, `${tickEval.timers.length} 个`);
	await tickEval.timers[0].callback();
	check('评测维护拍不 rebuild', indexState(evalTickPath).signature === tickState.signature);
	tickEval.loom.dispose();

	const tickPlainPath = join(base, 'tick', 'plain.db');
	snapshotTo(mountBase, tickPlainPath);
	clearResident(tickPlainPath);
	const plainTickState = indexState(tickPlainPath);
	const tickPlain = createLoomWithTimers({ dbPath: tickPlainPath, settleRounds: 0, config: { testMode: { enabled: false } } });
	check('常态捕获到维护定时器（前提）', tickPlain.timers.length > 0, `${tickPlain.timers.length} 个`);
	await tickPlain.timers[0].callback();
	check('常态维护拍会 rebuild', indexState(tickPlainPath).signature !== plainTickState.signature);
	tickPlain.loom.dispose();
}

/* ── §19 工作区原子唯一：同毫秒、并发、失败只清自己 ───────────── */
console.log('\nsection 19 工作区唯一性');
{
	const baseline = new Set(evalDirs());
	const made = (loom) => dirname(loom.settings.path);

	/* 同一毫秒里连开五个：旧命名（pid + Date.now()）在这里必然撞名。 */
	const rapid = [];
	for (let i = 0; i < 5; i += 1) {
		rapid.push(createLoom({ dbPath: join(base, 'unique', `rapid-${i}.db`), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } }));
	}
	const rapidDirs = rapid.map(made);
	check('同毫秒连开五个：目录互不相同', new Set(rapidDirs).size === rapidDirs.length, rapidDirs.map((dir) => dir.split(/[\\/]/u).pop()).join(' '));
	check('五个副本文件都在', rapidDirs.every((dir) => existsSync(join(dir, 'loom.db'))));

	/* dispose A 不影响 B；重复 dispose 安全。 */
	rapid[0].dispose();
	check('dispose 第一个不影响其余四个', !existsSync(rapidDirs[0]) && rapidDirs.slice(1).every((dir) => existsSync(join(dir, 'loom.db'))));
	let repeatThrew = false;
	try {
		rapid[0].dispose();
	} catch {
		repeatThrew = true;
	}
	check('重复 dispose 不抛错', !repeatThrew);

	/*
	* 多实例创建，不是文件系统压力测试：`Promise.all` 只是把创建放到同一批
	* 微任务里，证明的是「并发创建也不会共用目录」，不证明磁盘层面的并行写安全。
	*/
	const concurrent = await Promise.all([0, 1, 2].map((i) => Promise.resolve().then(() => createLoom({ dbPath: join(base, 'unique', `conc-${i}.db`), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } }))));
	const concurrentDirs = concurrent.map(made);
	check('并发创建三个：目录互不相同', new Set(concurrentDirs).size === 3);
	check('并发创建与同毫秒那批也不共用目录', concurrentDirs.every((dir) => !rapidDirs.includes(dir)));
	for (const loom of [...rapid, ...concurrent]) loom.dispose();
	check('全部 dispose 后没有遗留 eval 目录', evalDirs().every((name) => baseline.has(name)), evalDirs().filter((name) => !baseline.has(name)).join(' '));

	/*
	* 第二个实例初始化失败时，只能收它自己的目录：第一个实例的副本必须还在。
	* 用工具名冲突触发——工作区已建、引擎还没开，正好落在清理窗口里。
	*/
	const survivor = createLoom({ dbPath: join(base, 'unique', 'survivor.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const survivorDir = made(survivor);
	let collision = '';
	try {
		createLoom({ dbPath: join(base, 'unique', 'collide.db'), settleRounds: 0, presetTools: ['memory_search'], config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	} catch (error) {
		collision = String(error?.message ?? error);
	}
	check('失败实例报了原始错误', collision.includes('工具名'), collision.slice(0, 40) || '没有抛错');
	check('失败实例没有删掉别人的目录', existsSync(join(survivorDir, 'loom.db')));
	check('失败实例没有留下自己的目录', evalDirs().every((name) => baseline.has(name) || join(tmpdir(), name) === survivorDir));
	survivor.dispose();

	/* ingest 的临时目录同样必须唯一（它没有 dispose 清理，这里自己收尾）。 */
	const ingestBefore = new Set(ingestDirs());
	const ingests = [0, 1].map((i) => createLoom({ dbPath: join(base, 'unique', `ingest-${i}.db`), settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: '' } } }));
	const ingestPaths = ingests.map((loom) => loom.settings.path);
	check('ingest 临时目录互不相同', new Set(ingestPaths.map((path) => dirname(path))).size === 2, ingestPaths.join(' '));
	for (const loom of ingests) loom.dispose();
	for (const path of ingestPaths) rmSync(dirname(path), { recursive: true, force: true });
	check('ingest 临时目录已收尾', ingestDirs().every((name) => ingestBefore.has(name)));
}

/* ── §20 收尾：关闭顺序与错误传播 ──────────────────────────────── */
console.log('\nsection 20 收尾顺序与错误传播');
{
	/*
	* 收尾本身是可注入的纯组合（导出只给测试用）：产品代码里 `engine.close()` 与
	* `releaseTestWorkspace()` 目前都不会抛，所以「close 失败仍清理」在真实运行里
	* 触发不了——这一节验证的是组合的语义，不是端到端能造出来的故障。
	*/
	const order = [];
	const logger = { warn: (message) => order.push(`warn:${message}`), info: () => {} };
	const closeError = new Error('close boom');
	const cleanupError = new Error('cleanup boom');

	let result = runTeardown(() => order.push('close'), () => order.push('cleanup'), logger);
	check('先关引擎、再删工作区', order.join('>') === 'close>cleanup', order.join('>'));
	check('两步都成功时没有错误', result.failed === false && result.error === null);

	order.length = 0;
	result = runTeardown(() => {
		order.push('close');
		throw closeError;
	}, () => order.push('cleanup'), logger);
	check('close 失败仍执行清理', order.includes('cleanup'), order.join('>'));
	check('close 失败返回它自己的错误', result.failed && result.error === closeError);
	check('close 失败留下 warn', order.some((line) => line.includes('关闭引擎')));

	order.length = 0;
	result = runTeardown(() => {
		throw closeError;
	}, () => {
		throw cleanupError;
	}, logger);
	check('清理错误不覆盖更早的关闭错误', result.failed && result.error === closeError);
	check('两步失败各留一条 warn', order.filter((line) => line.startsWith('warn:')).length === 2, order.join(' | '));

	result = runTeardown(() => {}, () => {
		throw cleanupError;
	}, logger);
	check('只有清理失败时返回清理错误', result.failed && result.error === cleanupError);

	result = runTeardown(() => {}, null, logger);
	check('没有工作区时只关引擎', result.failed === false && result.error === null);

	/*
	* 抛出来的值本身可能就是 `null`：有没有出错要看 `failed`，不能看 `error` 是不是
	* null——否则 `throw null` 会被当成「一切正常」，连 warn 之外什么都不留下。
	*/
	order.length = 0;
	result = runTeardown(() => {
		order.push('close');
		throw null;
	}, () => order.push('cleanup'), logger);
	check('close 抛 null 仍算失败', result.failed === true && result.error === null);
	check('close 抛 null 仍执行清理', order.includes('cleanup'), order.join('>'));
	check('close 抛 null 留下 warn', order.some((line) => line.includes('关闭引擎')));

	order.length = 0;
	result = runTeardown(() => {
		throw null;
	}, () => {
		throw cleanupError;
	}, logger);
	check('close 抛 null 时保留最早的 null', result.failed && result.error === null);
	check('close 抛 null 且清理失败仍各留一条 warn', order.filter((line) => line.startsWith('warn:')).length === 2, order.join(' | '));

	order.length = 0;
	result = runTeardown(() => {
		throw closeError;
	}, () => {
		throw null;
	}, logger);
	check('清理抛 null 不覆盖更早的关闭错误', result.failed && result.error === closeError);
	check('清理抛 null 仍留 warn', order.filter((line) => line.startsWith('warn:')).length === 2, order.join(' | '));

	/* 日志自己坏了也不能改变结果：返回值仍是最初的错误，且不抛。 */
	const brokenLogger = {
		warn: () => {
			throw new Error('logger down');
		},
		info: () => {}
	};
	let threw = false;
	try {
		result = runTeardown(() => {
			throw closeError;
		}, () => {
			throw cleanupError;
		}, brokenLogger);
	} catch {
		threw = true;
	}
	check('日志抛错不改变传播结果', !threw && result.failed && result.error === closeError);

	let nullThrew = false;
	try {
		result = runTeardown(() => {
			throw null;
		}, () => {}, brokenLogger);
	} catch {
		nullThrew = true;
	}
	check('日志抛错不吞掉 null 异常', !nullThrew && result.failed === true && result.error === null);

	/* 端到端：正常 dispose 仍然把工作区删干净；清理删不掉时留 warn 且不抛。 */
	const loom = createLoom({ dbPath: join(base, 'teardown', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: sourcePath } } });
	const working = loom.settings.path;
	loom.dispose();
	check('正常 dispose 删掉工作区', !existsSync(working));
}

/* ── §21 备份与日记镜像：eval 不碰外部目录，常态照常 ───────────── */
console.log('\nsection 21 备份与日记镜像的外部目录');
{
	/** 目录的完整指纹：文件名 + 内容哈希。少一个文件、多一个文件、改一个字节都会变。 */
	const dirState = (dir) => readdirSync(dir).sort().map((name) => `${name}:${sha256(join(dir, name))}`).join('|');
	const seedExternal = (dir, files) => {
		mkdirSync(dir, { recursive: true });
		const old = new Date(Date.now() - 30 * 86400000);
		for (const [name, body] of files) {
			const path = join(dir, name);
			writeFileSync(path, body);
			utimesSync(path, old, old);
		}
	};

	const evalBackup = join(base, 'ext-eval', 'backups');
	const evalDiary = join(base, 'ext-eval', 'diary');
	seedExternal(evalBackup, [['loom-2020-01-01-0000.db', 'old-1'], ['loom-2020-01-02-0000.db', 'old-2'], ['keep.txt', 'marker']]);
	seedExternal(evalDiary, [['2020-01-01.md', '# 旧日记'], ['keep.txt', 'marker']]);
	const evalBackupBefore = dirState(evalBackup);
	const evalDiaryBefore = dirState(evalDiary);

	const evaluated = createLoomWithTimers({
		dbPath: join(base, 'ext-eval', 'product.db'),
		settleRounds: 0,
		config: {
			testMode: { enabled: true, mode: 'eval', path: sourcePath },
			backup: { enabled: true, dir: evalBackup, keep: 1, everyHours: 1 },
			diary: { mirror: true, mirrorDir: evalDiary }
		}
	});
	check('eval 关掉了备份', evaluated.loom.settings.backup.enabled === false);
	check('eval 关掉了日记镜像', evaluated.loom.settings.diary.mirror === false);
	await evaluated.timers[0].callback();
	const workingDir = dirname(evaluated.loom.settings.path);
	const inside = readdirSync(workingDir).sort();
	check('工作区里只有副本与它的边车', inside.every((name) => /^loom\.db(-wal|-shm|-journal)?$/u.test(name)), inside.join(' '));
	evaluated.loom.dispose();
	check('外部备份目录：清单与哈希不变（旧快照没被 prune）', dirState(evalBackup) === evalBackupBefore, dirState(evalBackup));
	check('外部日记目录：清单与哈希不变', dirState(evalDiary) === evalDiaryBefore, dirState(evalDiary));

	/* 对照：同样的配置在常态模式下必须照常备份、照常写日记镜像。 */
	const plainBackup = join(base, 'ext-plain', 'backups');
	const plainDiary = join(base, 'ext-plain', 'diary');
	const plainDb = join(base, 'ext-plain', 'product.db');
	seedExternal(plainBackup, [['loom-2020-01-01-0000.db', 'old-1'], ['loom-2020-01-02-0000.db', 'old-2'], ['keep.txt', 'marker']]);
	snapshotTo(sourcePath, plainDb);
	const seed = new DatabaseSync(plainDb);
	seed.exec('PRAGMA busy_timeout = 5000');
	seed.prepare("DELETE FROM meta WHERE key = 'backup.lastAt'").run();
	const masterId = seed.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
	seed.prepare('INSERT INTO diary (identity_id, entry, day_key, created_at) VALUES (?, ?, ?, ?)').run(masterId, '常态日记条目', '2026-05-01', Date.now());
	seed.close();

	const plain = createLoomWithTimers({
		dbPath: plainDb,
		settleRounds: 0,
		config: {
			testMode: { enabled: false },
			backup: { enabled: true, dir: plainBackup, keep: 1, everyHours: 1 },
			diary: { mirror: true, mirrorDir: plainDiary }
		}
	});
	check('常态保留备份开关', plain.loom.settings.backup.enabled === true);
	check('常态保留日记镜像', plain.loom.settings.diary.mirror === true);
	await plain.timers[0].callback();
	const plainSnapshots = readdirSync(plainBackup).filter((name) => /^loom-\d{4}-\d{2}-\d{2}-\d{4}\.db$/u.test(name));
	check('常态写出了新快照', plainSnapshots.length === 1 && !plainSnapshots[0].startsWith('loom-2020-01-0'), plainSnapshots.join(' '));
	check('常态按 keep 裁掉了旧快照', !existsSync(join(plainBackup, 'loom-2020-01-01-0000.db')) && !existsSync(join(plainBackup, 'loom-2020-01-02-0000.db')));
	check('常态没有动目录里的其它文件', existsSync(join(plainBackup, 'keep.txt')));
	check('常态写出了日记镜像', existsSync(join(plainDiary, '2026-05-01.md')), readdirSync(plainDiary).join(' '));
	plain.loom.dispose();
}

/* ── §22 Batch 3A：eval 不跑自动维护，常态与 ingest 照常 ───────── */
console.log('\nsection 22 自动维护：eval 跳过，常态与 ingest 照常');
{
	const DAY = 86400000;
	const now = Date.now();
	const maintBase = join(base, 'maint', 'source.db');
	snapshotTo(sourcePath, maintBase);

	/** 整表指纹：任何一列变了都算变化；ORDER BY 固定，免得行序抖动被当成改动。 */
	const dump = (path, table, order) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all());
		} finally {
			db.close();
		}
	};
	const TABLES = [
		['facts', 'id'],
		['identities', 'id'],
		['audit', 'id'],
		['traces', 'id'],
		['memory_edges', 'from_id, to_id, edge_type'],
		['l0', 'id'],
		['events', 'id']
	];
	const snapshot = (path) => Object.fromEntries(TABLES.map(([table, order]) => [table, dump(path, table, order)]));
	const one = (path, sql, ...params) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare(sql).get(...params);
		} finally {
			db.close();
		}
	};
	const metaMap = (path) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]));
		} finally {
			db.close();
		}
	};
	const OLD_TRACE_AT = now - 30 * DAY;
	const EXPIRED_TEXT = '评测种子：这条计划早就到期了';
	const OLDER_TEXT = '用户住在杭州西湖区 12 号楼';
	const NEWER_TEXT = '用户住在杭州西湖区 15 号楼';

	/*
	* 种子必须真的满足维护的触发条件，否则「评测没变」只是因为什么都没得变。
	* 三条：一条已经到期但还没被标记的事实、一对只差一个数字的同 kind 事实
	* （scanContradictions 要 jaccard ≥ .45 且数字不一致）、一条 30 天前的 trace
	* （保留期 14 天）。
	*/
	const seed = new DatabaseSync(maintBase);
	seed.exec('PRAGMA busy_timeout = 5000');
	const masterId = seed.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
	seed.prepare(`
		INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, ttl, expires_at, status, pinned)
		VALUES (?, ?, '', 'plan', 'seed', 0.9, 1, 4, ?, ?, ?, 'absolute', ?, 'active', 0)
	`).run(masterId, EXPIRED_TEXT, now, now - 20 * DAY, now - 20 * DAY, now - DAY);
	seed.prepare(`
		INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, ttl, expires_at, status, pinned)
		VALUES (?, ?, '', 'fact', 'seed', 0.9, 1, 4, ?, ?, ?, 'none', NULL, 'active', 0)
	`).run(masterId, OLDER_TEXT, now, now - 10 * DAY, now - 10 * DAY);
	seed.prepare(`
		INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, ttl, expires_at, status, pinned)
		VALUES (?, ?, '', 'fact', 'seed', 0.9, 1, 4, ?, ?, ?, 'none', NULL, 'active', 0)
	`).run(masterId, NEWER_TEXT, now, now - 5 * DAY, now - 5 * DAY);
	seed.prepare("INSERT INTO traces (at, session_id, operation, channel, detail) VALUES (?, 'seed', 'seed', 'block', '{}')").run(OLD_TRACE_AT);
	seed.close();

	/* 前提自检：种子的每一条都真的落在维护的触发条件里。 */
	check('种子：到期事实满足 expireDueFacts 条件', one(maintBase, "SELECT count(*) AS n FROM facts WHERE text = ? AND expires_at IS NOT NULL AND expires_at <= ? AND expired_at IS NULL AND resolved_at IS NULL AND status = 'active'", EXPIRED_TEXT, now).n === 1);
	check('种子：冲突对是同 kind、active、未 pinned', one(maintBase, "SELECT count(*) AS n FROM facts WHERE text IN (?, ?) AND kind = 'fact' AND status = 'active' AND pinned = 0", OLDER_TEXT, NEWER_TEXT).n === 2);
	check('种子：存在超过 14 天保留期的 trace', one(maintBase, 'SELECT count(*) AS n FROM traces WHERE operation = ? AND at < ?', 'seed', now - 14 * DAY).n === 1);

	const sourceBefore = { sha: sha256(maintBase), facts: dump(maintBase, 'facts', 'id') };

	/* ① eval：一拍之后，维护相关的持久化状态一个字节都不许变。 */
	const evalTick = createLoomWithTimers({ dbPath: join(base, 'maint', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: maintBase } } });
	const evalPath = evalTick.loom.settings.path;
	check('评测捕获到维护定时器（前提）', evalTick.timers.length > 0, `${evalTick.timers.length} 个`);
	await evalTick.loom.turn('s1', '我住在杭州的哪里', '你住在杭州西湖区。', { at: now - 60000 });
	const evalBlock = String(evalTick.loom.memoryBlock('s1'));
	check('评测渲染出了记忆块（前提：recall 真的跑过）', evalBlock.includes('杭州'), evalBlock.slice(0, 60));

	const evalBefore = snapshot(evalPath);
	const evalMetaBefore = metaMap(evalPath);
	const evalAccessedBefore = one(evalPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n;
	await evalTick.timers[0].callback();
	const evalAfter = snapshot(evalPath);
	const evalMetaAfter = metaMap(evalPath);
	const evalAccessedAfter = one(evalPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n;

	for (const [table] of TABLES) check(`评测维护拍不改 ${table}`, evalAfter[table] === evalBefore[table]);
	check('评测维护拍没有把到期事实标记过期', one(evalPath, 'SELECT expired_at FROM facts WHERE text = ?', EXPIRED_TEXT).expired_at === null);
	check('评测维护拍没有裁掉 30 天前的 trace（诊断保留）', one(evalPath, 'SELECT count(*) AS n FROM traces WHERE operation = ?', 'seed').n === 1);
	check('评测维护拍没有标记冲突', one(evalPath, "SELECT count(*) AS n FROM memory_edges WHERE edge_type = 'CONTRADICTS'").n === 0);
	check('评测维护拍没有落盘访问计数', evalAccessedAfter === evalAccessedBefore, `${evalAccessedBefore} → ${evalAccessedAfter}`);
	/*
	* Batch 3D 之后，评测里这一拍不再有任何可观察的副作用：维护、intake 刷新、备份、
	* 日记镜像、索引重建、整合都各自隔离了。所以这里没有「这一拍确实执行过」的
	* 行为证据——它由下面常态与 ingest 的对照（同一个 tick 回调照常做完所有步骤）和
	* 「只有两个调用点被加了闸门」这一点来保证。meta 现在必须整张不变，intake 也算。
	*/
	check('评测维护拍不改 meta（含 intake.*）', JSON.stringify(evalMetaAfter) === JSON.stringify(evalMetaBefore));
	check('评测这一拍没有报维护失败', !evalTick.loom.logs().some((line) => line.message.includes('maintenance failed')));

	evalTick.loom.dispose();
	check('dispose 后工作副本已删除', !existsSync(evalPath));
	check('dispose 后源库字节不变', sha256(maintBase) === sourceBefore.sha);
	check('dispose 后源库 facts 未被写回访问计数', dump(maintBase, 'facts', 'id') === sourceBefore.facts);

	/* ② 常态对照：同一份种子，维护必须真的改动这些持久化状态。 */
	const plainPath = join(base, 'maint', 'plain.db');
	snapshotTo(maintBase, plainPath);
	const plainTick = createLoomWithTimers({ dbPath: plainPath, settleRounds: 0, config: { testMode: { enabled: false } } });
	await plainTick.loom.turn('s1', '我住在杭州的哪里', '你住在杭州西湖区。', { at: now - 60000 });
	const plainBlock = String(plainTick.loom.memoryBlock('s1'));
	check('常态渲染出了记忆块（前提）', plainBlock.includes('杭州'), plainBlock.slice(0, 60));
	const plainAccessedBefore = one(plainPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n;
	await plainTick.timers[0].callback();
	check('常态维护拍把到期事实标记过期', one(plainPath, 'SELECT expired_at FROM facts WHERE text = ?', EXPIRED_TEXT).expired_at !== null);
	check('常态维护拍裁掉了 30 天前的 trace', one(plainPath, 'SELECT count(*) AS n FROM traces WHERE operation = ?', 'seed').n === 0);
	check('常态维护拍把旧事实标成 disputed', one(plainPath, 'SELECT status FROM facts WHERE text = ?', OLDER_TEXT).status === 'disputed');
	check('常态维护拍写出了 CONTRADICTS 边', one(plainPath, "SELECT count(*) AS n FROM memory_edges WHERE edge_type = 'CONTRADICTS'").n === 1);
	check('常态维护拍落盘了访问计数', one(plainPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n > plainAccessedBefore, `${plainAccessedBefore} → ${one(plainPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n}`);
	check('常态维护拍写了 dedup.sweptAt', metaMap(plainPath)['dedup.sweptAt'] !== undefined);
	plainTick.loom.dispose();

	/* ③ ingest 对照：建库相同样照常维护。 */
	const ingestPath = join(base, 'maint', 'ingest.db');
	snapshotTo(maintBase, ingestPath);
	const ingestTick = createLoomWithTimers({ dbPath: join(base, 'maint', 'ingest-product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: ingestPath } } });
	await ingestTick.loom.turn('s1', '我住在杭州的哪里', '你住在杭州西湖区。', { at: now - 60000 });
	String(ingestTick.loom.memoryBlock('s1'));
	await ingestTick.timers[0].callback();
	check('ingest 维护照常：到期事实被标记过期', one(ingestPath, 'SELECT expired_at FROM facts WHERE text = ?', EXPIRED_TEXT).expired_at !== null);
	check('ingest 维护照常：30 天前的 trace 被裁掉', one(ingestPath, 'SELECT count(*) AS n FROM traces WHERE operation = ?', 'seed').n === 0);
	check('ingest 维护照常：访问计数落盘', one(ingestPath, 'SELECT count(*) AS n FROM facts WHERE access_count > 0').n > 0);
	ingestTick.loom.dispose();
}

/* ── §23 Batch 3D：eval 不自动扫盘，常态与 ingest 照常 ─────────── */
console.log('\nsection 23 自动 Intake 扫描：eval 跳过，常态与 ingest 照常');
{
	const DAY = 86400000;
	const now = Date.now();
	/*
	* 「扫描有没有被调用」用盘上一份**扫得到**的文件来观察：扫描只要跑过，就一定
	* 会把它写进 `intake.scan`。对照组（常态 / ingest）用同一份配置证明这份文件
	* 确实扫得到，所以评测里它没出现，只能是扫描函数根本没被调用——比「meta 没变」
	* 强，因为 meta 没变也可能是「扫了但什么都没找到」。
	*/
	const home = join(base, 'intake-home');
	mkdirSync(join(home, 'storages'), { recursive: true });
	const plantedA = join(home, 'storages', 'memory.json');
	const plantedB = join(home, 'storages', 'memory_project.json');
	const plantedC = join(home, 'storages', 'memory_notes.json');
	const plantedD = join(home, 'storages', 'memory_people.json');
	const writeStore = (path, text) => writeFileSync(path, JSON.stringify([{ text, created_at: now - DAY }]));

	const intakeBase = join(base, 'intake', 'source.db');
	snapshotTo(sourcePath, intakeBase);
	const clean = new DatabaseSync(intakeBase);
	clean.exec('PRAGMA busy_timeout = 5000');
	/* 源库里不留任何 intake meta：评测副本因此从「一条都没有」开始。 */
	clean.prepare("DELETE FROM meta WHERE key LIKE 'intake.%'").run();
	clean.close();

	const metaOf = (path) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]));
		} finally {
			db.close();
		}
	};
	const scannedPaths = (path) => {
		const raw = metaOf(path)['intake.scan'];
		if (typeof raw !== 'string') return [];
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map((entry) => entry?.path).filter((item) => typeof item === 'string') : [];
		} catch {
			return [];
		}
	};
	const rewindScan = (path) => {
		const db = new DatabaseSync(path);
		db.exec('PRAGMA busy_timeout = 5000');
		db.prepare("UPDATE meta SET value = ? WHERE key = 'intake.scanAt'").run(String(now - 7 * DAY));
		db.close();
	};

	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	try {
		writeStore(plantedA, '别人的记忆：评测不该自动扫到这一条');

		/* ① eval：启动那次 force 扫描不能跑。 */
		const evalTick = createLoomWithTimers({ dbPath: join(base, 'intake', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: intakeBase } } });
		const evalPath = evalTick.loom.settings.path;
		const evalStart = metaOf(evalPath);
		check('评测启动没有写 intake.scanAt', evalStart['intake.scanAt'] === undefined, String(evalStart['intake.scanAt']));
		check('评测启动没有写 intake.scan', evalStart['intake.scan'] === undefined);
		check('评测启动没有扫到盘上那份文件', !scannedPaths(evalPath).includes(plantedA));
		check('评测启动后引擎与工具照常（工具都在）', evalTick.loom.toolNames().length > 0, `${evalTick.loom.toolNames().length} 个`);

		/* ② eval：tick 里的定期刷新不能跑。这一拍之前再放一份新的。 */
		writeStore(plantedB, '别人的记忆：第二份，评测的维护拍也不该扫到');
		const evalBlockBefore = String(evalTick.loom.memoryBlock('s1'));
		await evalTick.timers[0].callback();
		const evalTickMeta = metaOf(evalPath);
		check('评测维护拍没有写 intake.scanAt', evalTickMeta['intake.scanAt'] === undefined, String(evalTickMeta['intake.scanAt']));
		check('评测维护拍没有写 intake.scan', evalTickMeta['intake.scan'] === undefined);
		check('评测维护拍没有扫到第二份文件', !scannedPaths(evalPath).includes(plantedB));
		const evalBlockAfter = String(evalTick.loom.memoryBlock('s1'));
		check('评测 prompt 里没有「可导入的记忆」', !evalBlockAfter.includes('可导入的记忆'));
		check('评测 prompt 与这一拍之前逐字相同', evalBlockAfter === evalBlockBefore);
		evalTick.loom.dispose();

		/* ③ 常态对照：启动必须强制扫一次；未到期不重扫；到期必须再扫一次。 */
		const plainPath = join(base, 'intake', 'plain.db');
		snapshotTo(intakeBase, plainPath);
		const plainTick = createLoomWithTimers({ dbPath: plainPath, settleRounds: 0, config: { testMode: { enabled: false } } });
		const plainStart = metaOf(plainPath);
		check('常态启动写了 intake.scanAt', plainStart['intake.scanAt'] !== undefined);
		check('常态启动扫到了盘上那份文件', scannedPaths(plainPath).includes(plantedA), scannedPaths(plainPath).join(' '));
		check('常态 prompt 里出现了「可导入的记忆」', String(plainTick.loom.memoryBlock('s1')).includes('可导入的记忆'));

		const plainScanAt = plainStart['intake.scanAt'];
		/* 启动之后再放一份新的：未到期的那一拍不该看见它，到期的那一拍必须看见。 */
		writeStore(plantedC, '别人的记忆：第三份，常态未到期时不该被扫到');
		await plainTick.timers[0].callback();
		check('常态未到期的维护拍不重扫（6 小时节流不变）', metaOf(plainPath)['intake.scanAt'] === plainScanAt);
		check('常态未到期的维护拍没有扫到新放的文件', !scannedPaths(plainPath).includes(plantedC));

		rewindScan(plainPath);
		await plainTick.timers[0].callback();
		const plainTickMeta = metaOf(plainPath);
		check('常态到期的维护拍重扫了', plainTickMeta['intake.scanAt'] !== String(now - 7 * DAY), String(plainTickMeta['intake.scanAt']));
		check('常态到期的维护拍扫到了新放的文件', scannedPaths(plainPath).includes(plantedC), scannedPaths(plainPath).join(' '));
		/* 手动导入的语义不变：不带参数仍然是列清单，不写库。 */
		const listed = String(await plainTick.loom.call('memory_import', {}, 's1'));
		check('常态手动 memory_import 仍能列出这些文件', listed.includes('memory.json') && listed.includes('memory_notes.json'), listed.slice(0, 60));
		plainTick.loom.dispose();

		/* ④ ingest 对照：启动与到期的 tick 都要扫。 */
		const ingestPath = join(base, 'intake', 'ingest.db');
		snapshotTo(intakeBase, ingestPath);
		const ingestTick = createLoomWithTimers({ dbPath: join(base, 'intake', 'ingest-product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: ingestPath } } });
		check('ingest 启动写了 intake.scanAt', metaOf(ingestPath)['intake.scanAt'] !== undefined);
		check('ingest 启动扫到了盘上那份文件', scannedPaths(ingestPath).includes(plantedA));
		writeStore(plantedD, '别人的记忆：第四份，ingest 到期的维护拍必须扫到');
		rewindScan(ingestPath);
		await ingestTick.timers[0].callback();
		check('ingest 到期的维护拍扫到了新放的文件', scannedPaths(ingestPath).includes(plantedD), scannedPaths(ingestPath).join(' '));
		ingestTick.loom.dispose();
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
	}
}

/* ── §24 Batch 4A：eval 的召回不写 nudged_at，常态与 ingest 照常 ─── */
console.log('\nsection 24 召回只读：eval 不写 nudged_at，常态与 ingest 照常');
{
	const DAY = 86400000;
	const now = Date.now();
	const nudgeBase = join(base, 'nudge', 'source.db');
	snapshotTo(sourcePath, nudgeBase);

	const dump = (path, table, order) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all());
		} finally {
			db.close();
		}
	};
	const one = (path, sql, ...params) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare(sql).get(...params);
		} finally {
			db.close();
		}
	};

	const PLAN_TEXT = '评测种子：说过要去体检';
	const USER_TEXT = '我最近有什么要做的事吗';
	/** 追问那半句只出现在 `planAsk` 里，`planDoneEarly` 没有它，可以当判据。 */
	const ASK = '后来成了吗';
	const planLineOf = (block) => String(block).split('\n').find((line) => line.includes(PLAN_TEXT)) ?? '';
	/*
	* `dueToday: false` 是**测试本地**的覆写（产品默认 true，§1 钉着）：本节只测
	* `nudged_at` 这一条读路径写，`quotesOnDay` 的回填属于 Batch 4B，留着会让两次
	* 渲染的「今天该做的事」区互相干扰。计划区与它无关，照常渲染。
	*/
	const CONFIG = { retrieval: { dueToday: false } };

	/*
	* 种子必须真的会被追问，否则「评测没写」只是因为没什么可写：一条已过期限、
	* 没收尾、主体明确是用户、从未被问过、也没有待确认改期的计划。
	*/
	const seed = new DatabaseSync(nudgeBase);
	seed.exec('PRAGMA busy_timeout = 5000');
	const masterId = seed.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
	seed.prepare(`
		INSERT INTO facts (identity_id, text, tokens, kind, source, base, stability, stability_max, last_access_at, created_at, updated_at, ttl, expires_at, status, pinned, evidence)
		VALUES (?, ?, '', 'plan', 'seed', 0.9, 1, 4, ?, ?, ?, 'absolute', ?, 'active', 0, ?)
	`).run(masterId, PLAN_TEXT, now, now - 20 * DAY, now - 20 * DAY, now - DAY, JSON.stringify({ promisor: 'user', promisorBasis: 'seed', promisorVersion: 1 }));
	seed.close();

	/* 前提自检：种子的每一条都真的落在追问的触发条件里。 */
	check('种子：计划落在 overduePlans 的 user 桶里', one(nudgeBase, `SELECT count(*) AS n FROM facts WHERE text = ? AND kind = 'plan' AND status = 'active' AND resolved_at IS NULL
		AND (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))
		AND json_type(evidence, '$.promisor') = 'text' AND json_extract(evidence, '$.promisor') = 'user'`, PLAN_TEXT, now).n === 1);
	check('种子：从未被问过（nudged_at 为空）', one(nudgeBase, 'SELECT nudged_at FROM facts WHERE text = ?', PLAN_TEXT).nudged_at === null);
	check('种子：没有待确认改期（不会被 pending 关掉追问）', one(nudgeBase, "SELECT count(*) AS n FROM facts WHERE text = ? AND json_type(evidence, '$.pendingDue') IS NOT NULL", PLAN_TEXT).n === 0);

	const sourceBefore = { sha: sha256(nudgeBase), facts: dump(nudgeBase, 'facts', 'id') };

	/* ① eval：渲染照旧，追问照旧，但 nudged_at 一个字节都不许动。 */
	const evalTick = createLoomWithTimers({ dbPath: join(base, 'nudge', 'product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'eval', path: nudgeBase }, ...CONFIG } });
	const evalPath = evalTick.loom.settings.path;
	const evalFactsBefore = dump(evalPath, 'facts', 'id');
	await evalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const evalFirst = String(evalTick.loom.memoryBlock('s1'));
	check('评测第一次渲染带上了这条计划（前提）', planLineOf(evalFirst).length > 0, planLineOf(evalFirst));
	check('评测第一次渲染照常追问', planLineOf(evalFirst).includes(ASK));
	check('评测第一次渲染没有写 nudged_at', one(evalPath, 'SELECT nudged_at FROM facts WHERE text = ?', PLAN_TEXT).nudged_at === null);
	/* 同一句问第二遍：缓存被 recordMessage 清掉，所以这真的是第二次召回。 */
	await evalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const evalSecond = String(evalTick.loom.memoryBlock('s1'));
	check('评测第二次渲染仍然追问', planLineOf(evalSecond).includes(ASK));
	check('评测两次渲染逐字相同', evalSecond === evalFirst);
	check('评测两次渲染没有改 facts 的任何一列', dump(evalPath, 'facts', 'id') === evalFactsBefore);
	evalTick.loom.dispose();
	check('dispose 后工作副本已删除', !existsSync(evalPath));
	check('dispose 后源库字节不变', sha256(nudgeBase) === sourceBefore.sha);
	check('dispose 后源库 facts 未变', dump(nudgeBase, 'facts', 'id') === sourceBefore.facts);

	/* ② 常态对照：同一份种子，落盘必须真的发生，而且要能改变下一轮的渲染。 */
	const plainPath = join(base, 'nudge', 'plain.db');
	snapshotTo(nudgeBase, plainPath);
	const plainTick = createLoomWithTimers({ dbPath: plainPath, settleRounds: 0, config: { testMode: { enabled: false }, ...CONFIG } });
	await plainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const plainFirst = String(plainTick.loom.memoryBlock('s1'));
	check('常态第一次渲染带上了这条计划（前提）', planLineOf(plainFirst).length > 0, planLineOf(plainFirst));
	check('常态第一次渲染追问', planLineOf(plainFirst).includes(ASK));
	check('常态第一次渲染写了 nudged_at', one(plainPath, 'SELECT nudged_at FROM facts WHERE text = ?', PLAN_TEXT).nudged_at !== null);
	await plainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const plainSecond = String(plainTick.loom.memoryBlock('s1'));
	check('常态第二次渲染不再追问（再问间隔未到）', !planLineOf(plainSecond).includes(ASK), planLineOf(plainSecond));
	check('常态与评测的第一次渲染计划行逐字相同（筛选/排序/展示没变）', planLineOf(plainFirst) === planLineOf(evalFirst));
	plainTick.loom.dispose();

	/* ③ ingest 对照：建库相照常落盘。 */
	const ingestPath = join(base, 'nudge', 'ingest.db');
	snapshotTo(nudgeBase, ingestPath);
	const ingestTick = createLoomWithTimers({ dbPath: join(base, 'nudge', 'ingest-product.db'), settleRounds: 0, config: { testMode: { enabled: true, mode: 'ingest', path: ingestPath }, ...CONFIG } });
	await ingestTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const ingestFirst = String(ingestTick.loom.memoryBlock('s1'));
	check('ingest 第一次渲染追问', planLineOf(ingestFirst).includes(ASK), planLineOf(ingestFirst));
	check('ingest 第一次渲染写了 nudged_at', one(ingestPath, 'SELECT nudged_at FROM facts WHERE text = ?', PLAN_TEXT).nudged_at !== null);
	await ingestTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const ingestSecond = String(ingestTick.loom.memoryBlock('s1'));
	check('ingest 第二次渲染不再追问', !planLineOf(ingestSecond).includes(ASK), planLineOf(ingestSecond));
	ingestTick.loom.dispose();
}

/* ── §25 Batch 4B：eval 到期区只读计算（l0_due / due-scan 不落盘） ─── */
console.log('\nsection 25 到期区只读：eval 不写 l0_due 与 due-scan，候选在内存里算');
{
	const { parseDue } = await import('../lib/index.js');
	const DAY = 86400000;
	const now = Date.now();
	/*
	* 时区取机器自己的，再原样喂给 config.timezone——这样无论覆写有没有生效，
	* 引擎用的都是同一个区，下面按日历日构造的「M月D号」才真的落在「今天」。
	*/
	const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	const dayPartsIn = (ts, zone) => {
		const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ts));
		const pick = (type) => Number(parts.find((one) => one.type === type).value);
		return { y: pick('year'), m: pick('month'), d: pick('day') };
	};
	const dayParts = (ts) => dayPartsIn(ts, TZ);
	const dayKey = (day) => `${day.y}-${day.m}-${day.d}`;
	const today = dayParts(now);
	const yesterday = dayParts(now - DAY);
	const phrase = (day, tail) => `${day.m}月${day.d}号${tail}`;
	/* 用产品自己的解析器取窗口，不手算时区边界。 */
	const windowOf = (day, zone = TZ) => {
		const due = parseDue(`${day.m}月${day.d}号`, now - 10 * DAY, zone);
		return { from: due.from, to: due.to };
	};
	const todayWin = windowOf(today);
	const yestWin = windowOf(yesterday);
	/*
	* 另一个时区，两条都满足才用得上：不能等于会话时区（否则没有 stale 行），而且
	* 它那边的「今天」得和会话时区差一天——只有这样，一条按它算出来的窗口才会在
	* 重算之后掉出今天。南北两端各放一个：这两个区彼此必然差一天，所以至少有一个
	* 和 TZ 不同日。
	*/
	const ALT = ['Pacific/Kiritimati', 'Pacific/Niue', 'Etc/GMT+12', 'Etc/GMT-12'].find((zone) => zone !== TZ && dayKey(dayPartsIn(now, zone)) !== dayKey(today)) ?? 'UTC';
	const altToday = dayPartsIn(now, ALT);

	const dump = (path, table, order) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all());
		} finally {
			db.close();
		}
	};
	const one = (path, sql, ...params) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare(sql).get(...params);
		} finally {
			db.close();
		}
	};
	const exec = (path, sql, ...params) => {
		const db = new DatabaseSync(path);
		try {
			db.exec('PRAGMA busy_timeout = 5000');
			return db.prepare(sql).run(...params);
		} finally {
			db.close();
		}
	};
	const all = (path, sql, ...params) => {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare(sql).all(...params);
		} finally {
			db.close();
		}
	};
	const dueScans = (path) => one(path, "SELECT COALESCE(group_concat(key || '=' || value, ';'), '') AS s FROM meta WHERE key LIKE 'due-scan:%'").s;
	const headOf = (path, identityId) => Number(one(path, "SELECT COALESCE(MAX(id), 0) AS id FROM l0 WHERE identity_id = ? AND role = 'user'", identityId).id);
	const DUE_PREFIX = '- [今天] ';
	const dueLines = (block) => String(block).split('\n').filter((line) => line.startsWith(DUE_PREFIX));
	const lineText = (line) => line.slice(DUE_PREFIX.length);
	const USER_TEXT = '我最近有什么安排吗';

	const TEXT_A = phrase(today, '去体检');
	/*
	* 并列的两条原话**文本不同**、四个排序键全等：同一个到期日、同一个 createdAt、
	* 都不是商量句、都不带意图词。文本相同的话，两种模式把先后换了也照样逐字相等，
	* 截断边界上的取舍就测不出来。
	*/
	const TEXT_B1 = phrase(today, '交材料');
	const TEXT_B2 = phrase(today, '去银行');
	const TEXT_C = phrase(today, '取快递');
	const TEXT_ADD = phrase(today, '还图书');
	const TEXT_DROP = phrase(yesterday, '寄信');

	/*
	* 升级前的副本：`l0_due` 清空、`due-scan:*` 删掉，原话里带日子的行一条缓存
	* 都没有——只读表的话到期区会整片变空，这就是本节要防的失败。
	*
	* 另外塞两条**时区对不上**的已有缓存行：它们的原话里没有日子（fresh 的
	* LIKE 粗筛看不到），只有缓存行里有，所以只有 stale 那条路能救它们。
	*/
	const seedDue = (path) => {
		snapshotTo(sourcePath, path);
		const db = new DatabaseSync(path);
		db.exec('PRAGMA busy_timeout = 5000');
		const masterId = db.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
		db.prepare('DELETE FROM l0 WHERE identity_id = ?').run(masterId);
		db.exec('DELETE FROM l0_due');
		db.prepare("DELETE FROM meta WHERE key LIKE 'due-scan:%'").run();
		const insertL0 = db.prepare("INSERT INTO l0 (session_id, identity_id, turn, role, text, tokens, created_at, timezone) VALUES ('seed', ?, 1, 'user', ?, '', ?, ?)");
		const l0 = (text, saidAt) => Number(insertL0.run(masterId, text, saidAt, TZ).lastInsertRowid);
		const ids = {
			a: l0(TEXT_A, now - 20 * DAY),
			b1: l0(TEXT_B1, now - 10 * DAY),
			b2: l0(TEXT_B2, now - 10 * DAY),
			c: l0(TEXT_C, now - 5 * DAY),
			drop: l0('闲聊一句', now - 10 * DAY),
			add: l0('再闲聊一句', now - 10 * DAY)
		};
		const insertDue = db.prepare("INSERT INTO l0_due (l0_id, identity_id, turn, session_id, created_at, tz, due_from, due_to, fest_from, fest_to, text) VALUES (?, ?, 1, 'seed', ?, 'UTC', ?, ?, NULL, NULL, ?)");
		/* 缓存窗口是今天，按当前时区重算出来是昨天 → 必须消失。 */
		insertDue.run(ids.drop, masterId, now - 10 * DAY, todayWin.from, todayWin.to, TEXT_DROP);
		/* 缓存窗口是昨天，重算出来是今天 → 必须出现。 */
		insertDue.run(ids.add, masterId, now - 10 * DAY, yestWin.from, yestWin.to, TEXT_ADD);
		db.close();
		return { masterId, ids };
	};
	/*
	* `dueTodayMax` 抬到 3：并列组是三条（b1 / b2 / add，四个排序键全等），前两条
	* 都要印出来才能比先后，第三条正好卡在截断边界上——只印两条的话，边界上的
	* 取舍只剩一种结果，先后次序反而看不见。
	*/
	const makeLoom = (mode, dbPath, productPath) => createLoomWithTimers({
		dbPath: productPath,
		settleRounds: 0,
		config: {
			timezone: TZ,
			retrieval: { dueTodayMax: 3 },
			testMode: mode === 'plain' ? { enabled: false } : { enabled: true, mode, path: dbPath }
		}
	});
	const inWindowRows = (path, identityId) => Number(one(path, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND due_from IS NOT NULL AND due_from <= ? AND due_to >= ?', identityId, now, now).n);

	/* ① 配对：eval 与常态走完全相同的种子与轮次。 */
	const evalSeed = join(base, 'due', 'eval.db');
	const evalSeeded = seedDue(evalSeed);
	const evalTick = makeLoom('eval', evalSeed, join(base, 'due', 'eval-product.db'));
	const evalPath = evalTick.loom.settings.path;
	const evalBefore = { due: dump(evalPath, 'l0_due', 'l0_id'), scans: dueScans(evalPath) };
	await evalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const evalFirst = dueLines(String(evalTick.loom.memoryBlock('s1')));
	await evalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const evalSecond = dueLines(String(evalTick.loom.memoryBlock('s1')));

	const plainSeed = join(base, 'due', 'plain.db');
	const plainSeeded = seedDue(plainSeed);
	const plainTick = makeLoom('plain', plainSeed, plainSeed);
	const plainBefore = { due: dump(plainSeed, 'l0_due', 'l0_id'), scans: dueScans(plainSeed) };
	await plainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const plainFirst = dueLines(String(plainTick.loom.memoryBlock('s1')));
	const plainAfterFirst = { due: dump(plainSeed, 'l0_due', 'l0_id'), scans: dueScans(plainSeed), head: headOf(plainSeed, plainSeeded.masterId) };
	await plainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const plainSecond = dueLines(String(plainTick.loom.memoryBlock('s1')));
	const plainAfterSecond = { due: dump(plainSeed, 'l0_due', 'l0_id'), scans: dueScans(plainSeed), head: headOf(plainSeed, plainSeeded.masterId) };

	check('评测首次渲染到期区非空（没有被 catch 吞成空区）', evalFirst.length > 0, evalFirst.join(' | '));
	check('评测首次渲染与常态首次回填后的到期区逐字一致', evalFirst.join('\n') === plainFirst.join('\n'), `eval=${evalFirst.join(' | ')} / plain=${plainFirst.join(' | ')}`);
	check('评测第二次渲染与第一次一致', evalSecond.join('\n') === evalFirst.join('\n'));
	check('评测全程 l0_due 全量 dump 不变', dump(evalPath, 'l0_due', 'l0_id') === evalBefore.due);
	check('评测全程 due-scan:* 元数据不变', dueScans(evalPath) === evalBefore.scans, dueScans(evalPath));
	check('到期区按 dueTodayMax 截断（种子 5 条命中，只印 3 条）', evalFirst.length === 3, String(evalFirst.length));
	check('两条文本不同的并列原话都进了到期区（先后可辨）', evalFirst.some((line) => line.includes(TEXT_B1)) && evalFirst.some((line) => line.includes(TEXT_B2)), evalFirst.join(' | '));
	check('截断边界上被切掉的是并列组的第三条', !evalFirst.some((line) => line.includes(TEXT_ADD)) && !plainFirst.some((line) => line.includes(TEXT_ADD)), evalFirst.join(' | '));
	check('常态首次渲染到期区非空', plainFirst.length > 0, plainFirst.join(' | '));
	check('常态首次渲染确实回填了 l0_due', dump(plainSeed, 'l0_due', 'l0_id') !== plainBefore.due);
	check('常态回填后窗口内候选多于 dueTodayMax', inWindowRows(plainSeed, plainSeeded.masterId) === 5, String(inWindowRows(plainSeed, plainSeeded.masterId)));
	check('常态 due-scan 推进到了 head', Number(plainAfterFirst.scans.split('=')[1]) === plainAfterFirst.head, `${plainAfterFirst.scans} / head=${plainAfterFirst.head}`);
	check('常态第二次渲染不重复回填', plainAfterSecond.due === plainAfterFirst.due);
	check('常态第二次渲染 due-scan 仍等于 head', Number(plainAfterSecond.scans.split('=')[1]) === plainAfterSecond.head, `${plainAfterSecond.scans} / head=${plainAfterSecond.head}`);
	check('常态时区不一致的缓存行被重算覆盖', one(plainSeed, "SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = 'UTC'", plainSeeded.masterId).n === 0);
	check('常态第二次渲染与第一次一致', plainSecond.join('\n') === plainFirst.join('\n'));
	check('常态截断后的三条与评测逐字相同（含并列项的取舍）', plainFirst.join('\n') === evalFirst.join('\n'));
	/*
	* 并列项的**先后**单独再比一次：逐字相等已经覆盖了它，但把两条原话的位置
	* 显式拎出来，顺序一旦被换掉，失败信息直接指向问题。
	*/
	const tieOrder = (lines) => [lines.findIndex((line) => line.includes(TEXT_B1)), lines.findIndex((line) => line.includes(TEXT_B2))].join(',');
	check('并列两条的先后次序与常态一致', tieOrder(evalFirst) === tieOrder(plainFirst) && tieOrder(evalFirst) !== '-1,-1', `eval=${tieOrder(evalFirst)} / plain=${tieOrder(plainFirst)}`);
	evalTick.loom.dispose();
	plainTick.loom.dispose();

	/* ② ingest 对照：回填、游标、节流与常态同形。 */
	const ingestSeed = join(base, 'due', 'ingest.db');
	const ingestSeeded = seedDue(ingestSeed);
	const ingestTick = makeLoom('ingest', ingestSeed, join(base, 'due', 'ingest-product.db'));
	await ingestTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const ingestFirst = dueLines(String(ingestTick.loom.memoryBlock('s1')));
	const ingestAfterFirst = { due: dump(ingestSeed, 'l0_due', 'l0_id') };
	await ingestTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const ingestSecond = dueLines(String(ingestTick.loom.memoryBlock('s1')));
	check('ingest 首次渲染与常态逐字一致', ingestFirst.join('\n') === plainFirst.join('\n'), ingestFirst.join(' | '));
	check('ingest 确实回填了 l0_due', ingestAfterFirst.due !== dump(ingestSeed, 'l0_due', 'l0_id') || inWindowRows(ingestSeed, ingestSeeded.masterId) === 5, String(inWindowRows(ingestSeed, ingestSeeded.masterId)));
	check('ingest due-scan 推进到了 head', Number(dueScans(ingestSeed).split('=')[1]) === headOf(ingestSeed, ingestSeeded.masterId), dueScans(ingestSeed));
	check('ingest 第二次渲染与第一次一致', ingestSecond.join('\n') === ingestFirst.join('\n'));
	ingestTick.loom.dispose();

	/* ③ 评测内部不变量：不重扫、删除可见、新追加可见且不落盘。 */
	const eval2Seed = join(base, 'due', 'eval2.db');
	const eval2Seeded = seedDue(eval2Seed);
	const eval2Tick = makeLoom('eval', eval2Seed, join(base, 'due', 'eval2-product.db'));
	const eval2Path = eval2Tick.loom.settings.path;
	const eval2Before = { due: dump(eval2Path, 'l0_due', 'l0_id'), scans: dueScans(eval2Path) };
	await eval2Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const first2 = dueLines(String(eval2Tick.loom.memoryBlock('s1')));
	check('评测（第二组）首次渲染带上了提前量最大的那条', first2.some((line) => line.includes(TEXT_A)), first2.join(' | '));
	/*
	* 把已经算过的那一行原话改成不含日子的句子：重扫会把它算没，用叠加层缓存
	* 则照样出现——这就是「第二次渲染不重复扫描已计算区间」的可观测判据。
	*/
	exec(eval2Path, 'UPDATE l0 SET text = ? WHERE id = ?', '今天天气不错', eval2Seeded.ids.a);
	await eval2Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const second2 = dueLines(String(eval2Tick.loom.memoryBlock('s1')));
	check('第二次渲染没有重扫已计算区间（被改掉原话的那条仍在）', second2.some((line) => line.includes(TEXT_A)), second2.join(' | '));
	/* 删掉那一行：head 不变（它不是最大行号），所以只能靠存在性检查把它挡掉。 */
	exec(eval2Path, 'DELETE FROM l0 WHERE id = ?', eval2Seeded.ids.a);
	await eval2Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 15000 });
	const third2 = dueLines(String(eval2Tick.loom.memoryBlock('s1')));
	check('被删除的原话不再从叠加层出现', !third2.some((line) => line.includes(TEXT_A)), third2.join(' | '));
	/* 评测自己新说的日期原话：提前量最大，一定进前两条。 */
	const NEW_TEXT = phrase(today, '新加的事');
	await eval2Tick.loom.turn('s1', NEW_TEXT, '好。', { at: now - 30 * DAY });
	const fourth2 = dueLines(String(eval2Tick.loom.memoryBlock('s1')));
	check('评测新追加的日期原话进入到期区', fourth2.some((line) => line.includes(NEW_TEXT)), fourth2.join(' | '));
	check('新追加原话没有产生 l0_due 持久化记录', dump(eval2Path, 'l0_due', 'l0_id') === eval2Before.due);
	check('新追加原话没有推进 due-scan 游标', dueScans(eval2Path) === eval2Before.scans, dueScans(eval2Path));
	eval2Tick.loom.dispose();

	/* ④ 时区变化：会话时区改成 UTC，评测必须重算而不是靠落盘。 */
	const eval3Seed = join(base, 'due', 'eval3.db');
	seedDue(eval3Seed);
	const eval3Tick = makeLoom('eval', eval3Seed, join(base, 'due', 'eval3-product.db'));
	const eval3Path = eval3Tick.loom.settings.path;
	const eval3Before = { due: dump(eval3Path, 'l0_due', 'l0_id'), scans: dueScans(eval3Path) };
	await eval3Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	exec(eval3Path, "UPDATE sessions SET timezone = 'UTC' WHERE session_id = 's1'");
	await eval3Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const eval3 = dueLines(String(eval3Tick.loom.memoryBlock('s1')));
	const plain3Seed = join(base, 'due', 'plain3.db');
	seedDue(plain3Seed);
	const plain3Tick = makeLoom('plain', plain3Seed, plain3Seed);
	await plain3Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	exec(plain3Seed, "UPDATE sessions SET timezone = 'UTC' WHERE session_id = 's1'");
	await plain3Tick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 30000 });
	const plain3 = dueLines(String(plain3Tick.loom.memoryBlock('s1')));
	check('时区变化后评测到期区非空', eval3.length > 0, eval3.join(' | '));
	check('时区变化后评测与常态的到期区逐字一致', eval3.join('\n') === plain3.join('\n'), `eval=${eval3.join(' | ')} / plain=${plain3.join(' | ')}`);
	check('时区变化没有让评测落盘', dump(eval3Path, 'l0_due', 'l0_id') === eval3Before.due && dueScans(eval3Path) === eval3Before.scans);
	eval3Tick.loom.dispose();
	plain3Tick.loom.dispose();

	/*
	* ⑤ stale 预算边界。写路径的 stale SQL 一次最多取 200 条；只读路径要是库里
	* 取 200 条、叠加层再取 200 条，异常数据下评测就会比常态多重算一倍。
	*
	* 种子：N 条时区对不上的**已回填**缓存行（缓存窗口是今天，按会话时区重算
	* 出来是昨天，所以被重算的那条必然消失、没被重算的那条必然留下），外加 M 条
	* 还没回填的原话（游标停在已回填的最后一行）。两种模式的差别只在「算完写不
	* 写库」，重算的条数与候选必须一致。
	*/
	const budgetSeed = (path, persisted, fresh, { freshFirst = false } = {}) => {
		snapshotTo(sourcePath, path);
		const db = new DatabaseSync(path);
		db.exec('PRAGMA busy_timeout = 5000');
		const masterId = db.prepare("SELECT id FROM identities ORDER BY role = 'master' DESC, created_at LIMIT 1").get()?.id;
		db.prepare('DELETE FROM l0 WHERE identity_id = ?').run(masterId);
		db.exec('DELETE FROM l0_due');
		db.prepare("DELETE FROM meta WHERE key LIKE 'due-scan:%'").run();
		const insertL0 = db.prepare("INSERT INTO l0 (session_id, identity_id, turn, role, text, tokens, created_at, timezone) VALUES ('seed', ?, 1, 'user', ?, '', ?, ?)");
		const insertDue = db.prepare("INSERT INTO l0_due (l0_id, identity_id, turn, session_id, created_at, tz, due_from, due_to, fest_from, fest_to, text) VALUES (?, ?, 1, 'seed', ?, ?, ?, ?, ?, ?, ?)");
		let cursor = 0;
		const freshTexts = [];
		const freshIds = [];
		/*
		* 未回填的行：日期取 ALT 那边的「今天」，所以按 ALT 算的窗口覆盖现在，按
		* 会话时区重算就掉出今天——被重算与没被重算在输出上一眼可辨。
		* `freshFirst` 是升级现场的次序：未回填行比缓存行更早（时间戳早、行号小），
		* 写路径的 fresh 扫描先把它们写回 `l0_due`，stale 预算按 `created_at` 排队
		* 就先轮到它们。默认次序（游标停在最后一条缓存行）则相反。
		*/
		const insertFresh = () => {
			for (let i = 0; i < fresh; i++) {
				const text = phrase(altToday, `新事${i}`);
				freshIds.push(Number(insertL0.run(masterId, text, freshFirst ? now - 110 * DAY : now - 3 * DAY, ALT).lastInsertRowid));
				freshTexts.push(text);
			}
		};
		if (freshFirst) insertFresh();
		for (let i = 0; i < persisted; i++) {
			const text = phrase(yesterday, `旧事${i}`);
			const saidAt = now - (5 + (i % 100)) * DAY;
			const id = Number(insertL0.run(masterId, text, saidAt, ALT).lastInsertRowid);
			insertDue.run(id, masterId, saidAt, ALT, todayWin.from, todayWin.to, todayWin.from, todayWin.to, text);
			cursor = id;
		}
		if (!freshFirst) insertFresh();
		db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`due-scan:${masterId}`, String(freshFirst ? 0 : cursor));
		db.close();
		return { masterId, freshTexts, freshIds };
	};

	/* ⑤-a：260 条已回填的 stale 行，没有未回填的行。 */
	const budgetEvalSeed = join(base, 'due', 'budget-eval.db');
	budgetSeed(budgetEvalSeed, 260, 0);
	const budgetEvalTick = makeLoom('eval', budgetEvalSeed, join(base, 'due', 'budget-eval-product.db'));
	const budgetEvalPath = budgetEvalTick.loom.settings.path;
	const budgetEvalBefore = { due: dump(budgetEvalPath, 'l0_due', 'l0_id'), scans: dueScans(budgetEvalPath) };
	await budgetEvalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const budgetEval = dueLines(String(budgetEvalTick.loom.memoryBlock('s1')));
	const budgetEvalUntouched = dump(budgetEvalPath, 'l0_due', 'l0_id') === budgetEvalBefore.due && dueScans(budgetEvalPath) === budgetEvalBefore.scans;
	budgetEvalTick.loom.dispose();

	const budgetPlainSeed = join(base, 'due', 'budget-plain.db');
	const budgetPlainSeeded = budgetSeed(budgetPlainSeed, 260, 0);
	const budgetPlainTick = makeLoom('plain', budgetPlainSeed, budgetPlainSeed);
	await budgetPlainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const budgetPlain = dueLines(String(budgetPlainTick.loom.memoryBlock('s1')));
	const budgetRecomputed = Number(one(budgetPlainSeed, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ?', budgetPlainSeeded.masterId, TZ).n);
	const budgetKept = all(budgetPlainSeed, 'SELECT text FROM l0_due WHERE identity_id = ? AND tz = ? ORDER BY l0_id', budgetPlainSeeded.masterId, ALT).map((row) => row.text);
	budgetPlainTick.loom.dispose();

	check('⑤ 常态一次只重算 200 条 stale（260 条里）', budgetRecomputed === 200, String(budgetRecomputed));
	check('⑤ 常态剩下 60 条保留原缓存窗口', budgetKept.length === 60, String(budgetKept.length));
	check('⑤ 评测到期区非空', budgetEval.length > 0, budgetEval.join(' | '));
	check('⑤ 评测与常态的到期区逐字一致', budgetEval.join('\n') === budgetPlain.join('\n'), `eval=${budgetEval.join(' | ')} / plain=${budgetPlain.join(' | ')}`);
	check('⑤ 评测印出来的全是没被重算的那 60 条', budgetEval.every((line) => budgetKept.includes(lineText(line))), budgetEval.join(' | '));
	check('⑤ 评测没有落盘', budgetEvalUntouched);

	/* ⑤-b：200 条已回填的 stale 行把预算占满，外加 3 条未回填的 stale 行。 */
	const freshSample = phrase(altToday, '新事0');
	const freshAltWin = parseDue(freshSample, now - 3 * DAY, ALT);
	const freshTzWin = parseDue(freshSample, now - 3 * DAY, TZ);
	check('⑤-b 种子前提：未回填行按 ALT 算的窗口覆盖现在', freshAltWin.from <= now && freshAltWin.to >= now, `${ALT} ${freshAltWin.from}~${freshAltWin.to} / now=${now}`);
	check('⑤-b 种子前提：同一条按会话时区重算后掉出今天', !(freshTzWin.from <= now && freshTzWin.to >= now), `${TZ} ${freshTzWin.from}~${freshTzWin.to} / now=${now}`);

	const fullEvalSeed = join(base, 'due', 'full-eval.db');
	const fullSeeded = budgetSeed(fullEvalSeed, 200, 3);
	const fullEvalTick = makeLoom('eval', fullEvalSeed, join(base, 'due', 'full-eval-product.db'));
	const fullEvalPath = fullEvalTick.loom.settings.path;
	const fullEvalBefore = { due: dump(fullEvalPath, 'l0_due', 'l0_id'), scans: dueScans(fullEvalPath) };
	await fullEvalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const fullEval = dueLines(String(fullEvalTick.loom.memoryBlock('s1')));
	const fullEvalUntouched = dump(fullEvalPath, 'l0_due', 'l0_id') === fullEvalBefore.due && dueScans(fullEvalPath) === fullEvalBefore.scans;
	fullEvalTick.loom.dispose();

	const fullPlainSeed = join(base, 'due', 'full-plain.db');
	budgetSeed(fullPlainSeed, 200, 3);
	const fullPlainTick = makeLoom('plain', fullPlainSeed, fullPlainSeed);
	await fullPlainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const fullPlain = dueLines(String(fullPlainTick.loom.memoryBlock('s1')));
	const fullRecomputed = Number(one(fullPlainSeed, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ?', fullSeeded.masterId, TZ).n);
	const fullKept = Number(one(fullPlainSeed, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ?', fullSeeded.masterId, ALT).n);
	fullPlainTick.loom.dispose();

	check('⑤-b 常态的 stale 预算被已回填行占满（重算 200 条）', fullRecomputed === 200, String(fullRecomputed));
	check('⑤-b 常态的 3 条未回填行没有被重算', fullKept === 3, String(fullKept));
	check('⑤-b 评测与常态的到期区逐字一致', fullEval.join('\n') === fullPlain.join('\n'), `eval=${fullEval.join(' | ')} / plain=${fullPlain.join(' | ')}`);
	check('⑤-b 评测印出来的正是那 3 条叠加层行（预算用完，不重算）', fullEval.length === 3 && fullEval.every((line) => fullSeeded.freshTexts.includes(lineText(line))), fullEval.join(' | '));
	check('⑤-b 评测没有落盘', fullEvalUntouched);

	/*
	* ⑤-c：升级现场的次序——未回填行比缓存行更早（时间戳早、行号小），游标还在
	* 0。写路径的 fresh 扫描先把它们按原时区写回 `l0_due`，随后按 `created_at`
	* 排队的前 200 条 stale 里**包含**它们，还得挤掉队尾三条缓存行。只读路径若
	* 先取库里 200 条、叠加层只补剩余，重算的就是另一批行，两种模式的到期区
	* 会分叉——这正是 ⑤-b 的次序覆盖不到的现场。
	*/
	const earlyEvalSeed = join(base, 'due', 'early-eval.db');
	const earlySeeded = budgetSeed(earlyEvalSeed, 200, 3, { freshFirst: true });
	const earlyEvalTick = makeLoom('eval', earlyEvalSeed, join(base, 'due', 'early-eval-product.db'));
	const earlyEvalPath = earlyEvalTick.loom.settings.path;
	const earlyEvalBefore = { due: dump(earlyEvalPath, 'l0_due', 'l0_id'), scans: dueScans(earlyEvalPath) };
	await earlyEvalTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const earlyEval = dueLines(String(earlyEvalTick.loom.memoryBlock('s1')));
	const earlyEvalUntouched = dump(earlyEvalPath, 'l0_due', 'l0_id') === earlyEvalBefore.due && dueScans(earlyEvalPath) === earlyEvalBefore.scans;
	earlyEvalTick.loom.dispose();

	const earlyPlainSeed = join(base, 'due', 'early-plain.db');
	budgetSeed(earlyPlainSeed, 200, 3, { freshFirst: true });
	const earlyPlainTick = makeLoom('plain', earlyPlainSeed, earlyPlainSeed);
	await earlyPlainTick.loom.turn('s1', USER_TEXT, '我看看。', { at: now - 60000 });
	const earlyPlain = dueLines(String(earlyPlainTick.loom.memoryBlock('s1')));
	const earlyRecomputed = Number(one(earlyPlainSeed, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ?', earlySeeded.masterId, TZ).n);
	const earlyKept = Number(one(earlyPlainSeed, 'SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ?', earlySeeded.masterId, ALT).n);
	const earlyFreshTz = Number(one(earlyPlainSeed, `SELECT count(*) AS n FROM l0_due WHERE identity_id = ? AND tz = ? AND l0_id IN (${earlySeeded.freshIds.map(() => '?').join(',')})`, earlySeeded.masterId, TZ, ...earlySeeded.freshIds).n);
	earlyPlainTick.loom.dispose();

	check('⑤-c 常态仍只重算 200 条（未回填行占 3 条、挤掉队尾 3 条缓存行）', earlyRecomputed === 200 && earlyKept === 3, `${earlyRecomputed}/${earlyKept}`);
	check('⑤-c 两种模式的到期区都非空', earlyPlain.length > 0 && earlyEval.length > 0, `${earlyPlain.length}/${earlyEval.length}`);
	check('⑤-c 未回填行排在预算内，被重算到会话时区', earlyFreshTz === earlySeeded.freshIds.length, String(earlyFreshTz));
	check('⑤-c 评测与常态的到期区逐字一致', earlyEval.join('\n') === earlyPlain.join('\n'), `eval=${earlyEval.join(' | ')} / plain=${earlyPlain.join(' | ')}`);
	check('⑤-c 被重算的未回填行按会话时区掉出今天', earlyPlain.every((line) => !earlySeeded.freshTexts.includes(lineText(line))) && earlyEval.every((line) => !earlySeeded.freshTexts.includes(lineText(line))), `${earlyPlain.join(' | ')} / ${earlyEval.join(' | ')}`);
	check('⑤-c 评测没有落盘', earlyEvalUntouched);
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
rmSync(base, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
