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
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
		const args = name === 'memory_expand' ? { ref: 'E1' } : {};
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
	evaluated.dispose();
}

/* ── §7 评测跑完：源库逐字节相同，facts/events 没动 ────────────── */
console.log('\nsection 7 评测后源库不变');
{
	check('源库 sha256 未变', sha256(sourcePath) === before.sha, `${before.sha.slice(0, 12)} → ${sha256(sourcePath).slice(0, 12)}`);
	const after = counts(sourcePath);
	check('facts 未变', after.facts === before.rows.facts, `${before.rows.facts} → ${after.facts}`);
	check('events 未变', after.events === before.rows.events, `${before.rows.events} → ${after.events}`);
	check('l0 未变', after.l0 === before.rows.l0, `${before.rows.l0} → ${after.l0}`);

	const working = counts(workingPath);
	/* 副本里整合是关的：评测自己的提问不许变成新事实。 */
	check('工作副本的 facts 与源库一致（整合没跑）', working.facts === before.rows.facts, `${before.rows.facts} → ${working.facts}`);
	check('工作副本收了评测轮次（capture 开）', working.l0 > before.rows.l0, `${before.rows.l0} → ${working.l0}`);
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

console.log(`\n${pass} PASS / ${fail} FAIL`);
rmSync(base, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
