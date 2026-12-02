/**
 * 两次 `dispose()` 的到达顺序 — 直接对着**产品的** `loom.dispose()` 跑。
 *
 * 为什么不能靠 `loom-bridge.mjs` 进程测
 * -------------------------------------
 * bridge 里两个 dispose 调用点是：
 *   `ops.close`（第 493-495 行）   `loom?.dispose?.(); loom = null;`
 *   `rl.on('close')`（第 522-523 行）`loom?.dispose?.(); process.exit(0);`
 *
 * Python 侧能让「RPC 先、EOF 后」发生（写完 RPC 再关 stdin），但**反向**做不到：
 * 同一条 stdin 流，EOF 必须后于 RPC 到达；而且 `rl.on('close')` 里紧接着就是
 * `process.exit(0)`，进程在同一个 tick 里就没了，晚到的 RPC 微任务不会再执行。
 * 也就是说「EOF 的 dispose 先跑完、RPC 的 dispose 再跑一次」在**产品进程里不可构造**，
 * 硬造只能造出一个假 bridge——那测的是假 bridge。
 *
 * 所以这里分两层，各自诚实标注：
 *   ① 顺序层：把上面两个调用点**逐字搬**成两个函数（`opClose` / `rlClose`），
 *      对同一个真实 loom 分别跑「RPC 先」和「EOF 先」两种顺序，数真实 dispose
 *      执行了几次、有没有抛。
 *   ② 幂等层：绕过 `loom = null` 的空指针保护，对同一个 loom **连调两次**真实
 *      `dispose()`——这是最坏情况（两个调用点都拿到了非空引用）。
 *
 * 用的是真实的 `lib/index.js`（经 `../loom-e2e/harness.mjs` 装配，与 bridge 同一个
 * `createLoom`），不是复刻实现。
 *
 * 输出：stdout 一行 JSON，断言留给 Python 侧（`close_lifecycle.py` 的
 * `dispose_two_paths`），避免「探针自己说自己通过」。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoom, mockLlm } from '../../loom-e2e/harness.mjs';

/** 装一个真实插件实例。`settleRounds: 0` 是为了不让进程空转等定时器。 */
function boot() {
	const dir = mkdtempSync(join(tmpdir(), 'loom-dispose-'));
	const loom = createLoom({
		dbPath: join(dir, 'loom.db'),
		llm: mockLlm('好'),
		settleRounds: 0,
	});
	return { loom, dir };
}

/**
 * 跑一种顺序。`order` 是调用点的排列，元素取自 `{ opClose, rlClose }`。
 * 每个 case 用**新进程内的新实例**，避免上一个 case 的 dispose 把共用状态清空。
 */
function runOrder(name, order) {
	const { loom, dir } = boot();
	const state = { loom };
	let realCalls = 0;
	let thrown = null;

	const realDispose = loom.dispose.bind(loom);
	/** 每次真实 dispose 之前记一次队列长度：第二次「有没有东西可释放」靠它证明。 */
	const trace = [];
	loom.dispose = () => {
		realCalls += 1;
		trace.push(loom.shared.disposers.length);
		return realDispose();
	};

	const opClose = () => {
		state.loom?.dispose?.();
		state.loom = null;
		return {};
	};
	const rlClose = () => {
		state.loom?.dispose?.();
	};
	const calls = { opClose, rlClose };

	const disposersBefore = loom.shared.disposers.length;
	for (const step of order) {
		try {
			calls[step]();
		} catch (error) {
			thrown = `${step}: ${String(error?.message ?? error)}`;
			break;
		}
	}
	const disposersAfter = loom.shared.disposers.length;

	// 幂等层：绕过 null 保护，对同一实例再连调两次真实 dispose。
	let rawThrown = null;
	let rawCalls = 0;
	if (thrown === null && name === 'raw_twice') {
		for (let i = 0; i < 2; i += 1) {
			try {
				realDispose();
				rawCalls += 1;
			} catch (error) {
				rawThrown = String(error?.message ?? error);
			}
		}
	}
	// 幂等层跑完再数一次：`disposers_after` 必须是**最后一次**调用之后的状态，
	// 否则「第二次没东西可释放」这句话其实没被观测到。
	const disposersAfterRaw = loom.shared.disposers.length;

	rmSync(dir, { recursive: true, force: true });
	return {
		name,
		order,
		real_dispose_calls: realCalls,
		/** 第 i 次真实 dispose 进入时 disposer 队列的长度。 */
		queue_before_each_dispose: trace,
		disposers_before: disposersBefore,
		disposers_after: disposersAfter,
		disposers_after_raw: disposersAfterRaw,
		thrown,
		raw_calls: rawCalls,
		raw_thrown: rawThrown,
		loom_is_null: state.loom === null,
	};
}

const results = [];
results.push(runOrder('rpc_first', ['opClose', 'rlClose']));
results.push(runOrder('eof_first', ['rlClose', 'opClose']));
results.push(runOrder('raw_twice', ['opClose']));

// 两种顺序的**真实**结果不同，这正是要写下来的地方：
//   rpc_first（`ops.close` 在前）：它把 `loom = null`，所以 `rl.on('close')` 那次
//     拿到 null，真实 dispose 只跑 1 次。
//   eof_first（`rl.on('close')` 在前）：它**不置空**，只 `loom?.dispose?.()`，
//     所以后面 `ops.close` 又跑一次真实 dispose —— 真的两次。
// 两次都不抛、且第二次进入时队列已空（queue_before_each_dispose[1] === 0），
// 才说明「重复 dispose 是安全空转」，而不是「只跑了一次所以看起来没事」。
const rpcFirst = results[0];
const eofFirst = results[1];
const rawTwice = results[2];

const summary = {
	ok: true,
	probe: 'double-dispose',
	note: 'opClose/rlClose 是 loom-bridge.mjs:493-495 与 522-523 的逐字搬运；dispose 是真实产品实现',
	results,
	checks: {
		// 两种到达顺序真的都跑过（不是只跑了一种然后说两种都行）
		both_orders_exercised: rpcFirst.order.join('>') !== eofFirst.order.join('>'),
		// RPC 先：置空发生在第一次 dispose 之后，第二次进不去 → 1 次
		rpc_first_single_dispose: rpcFirst.real_dispose_calls === 1 && rpcFirst.thrown === null,
		// EOF 先：不置空，第二次真的又进了 dispose → 2 次，且第二次队列已空
		eof_first_double_dispose_safe:
			eofFirst.real_dispose_calls === 2 &&
			eofFirst.thrown === null &&
			eofFirst.queue_before_each_dispose.length === 2 &&
			eofFirst.queue_before_each_dispose[0] > 0 &&
			eofFirst.queue_before_each_dispose[1] === 0,
		// 顺序跑完 disposer 队列被清空（真的释放了，不是记了个数）
		disposers_drained:
			rpcFirst.disposers_before > 0 &&
			rpcFirst.disposers_after === 0 &&
			eofFirst.disposers_after === 0,
		// 最坏情况：连调两次真实 dispose 也不抛，且第二次之后仍无东西可释放
		raw_twice_safe:
			rawTwice.raw_calls === 2 && rawTwice.raw_thrown === null && rawTwice.disposers_after_raw === 0,
	},
};
summary.ok = Object.values(summary.checks).every(Boolean);
process.stdout.write(`${JSON.stringify(summary)}\n`);
