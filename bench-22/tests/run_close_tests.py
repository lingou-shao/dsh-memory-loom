#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""任务 A 关闭路径测试的收集器：一个 case 一个子进程，逐个断言。

设计要点
--------
1. **一 case 一进程**：见 `close_lifecycle.py` 顶部说明——配置是 import 期常量。
2. **诊断走绝对路径**：`LOOM_DIAG=<绝对路径>`。`_diag` 把字符串 `"0"` 当成文件路径，
   所以 `LOOM_DIAG=0` 会把证据写进一个名为 `0` 的文件（既有坑，本任务不修，只避开）。
3. **任务目录根放在系统临时目录下**：`LOOM_TMP_ROOT` 若不在系统 temp 下，
   `_cleanup_task_dir` 的自动清理会被运行环境的 safe-delete 拦下（见 `loom_system` 注释），
   那不是本任务要测的东西。
4. `--baseline` 只记录观测、不判 PASS/FAIL，用于**改代码之前**跑同一套尺子；
   与改后结果同批对比，避免拿旧读数当基线。

用法
----
    python bench-22/tests/run_close_tests.py --baseline --out <目录>
    python bench-22/tests/run_close_tests.py            --out <目录>
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CASE_RUNNER = os.path.join(HERE, "close_lifecycle.py")
FAKE_BRIDGE = os.path.join(HERE, "_fake_bridge_stubborn.mjs")
TMP_ROOT = os.path.join(tempfile.gettempdir(), "loom22-close-tests")


def _diag_events(path):
	"""读诊断 JSONL，只取事件名序列。文件不存在就是空——空序列本身也是证据。"""
	if not os.path.exists(path):
		return []
	events = []
	with open(path, encoding="utf-8") as fh:
		for line in fh:
			line = line.strip()
			if not line:
				continue
			try:
				events.append(json.loads(line).get("ev"))
			except json.JSONDecodeError:
				events.append("<unparsable>")
	return events


def _diag_records(path):
	"""读诊断 JSONL 的完整记录。只看事件名不够——同一个 `close.cleanup.skip`
	有 `bridge-not-reaped` 和 `not-owner` 两种 reason，判错顺序时正是靠 reason 区分。"""
	if not os.path.exists(path):
		return []
	rows = []
	with open(path, encoding="utf-8") as fh:
		for line in fh:
			line = line.strip()
			if not line:
				continue
			try:
				rows.append(json.loads(line))
			except json.JSONDecodeError:
				rows.append({"ev": "<unparsable>"})
	return rows


def _run_case(case, out_dir, extra_env=None):
	diag_path = os.path.join(out_dir, f"{case}.diag.jsonl")
	if os.path.exists(diag_path):
		os.remove(diag_path)
	env = dict(os.environ)
	env.update(
		{
			"LOOM_DIAG": os.path.abspath(diag_path),
			"LOOM_TMP_ROOT": TMP_ROOT,
			# 让子进程的输出不带缓冲，崩了也能看到半截。
			"PYTHONIOENCODING": "utf-8",
			"PYTHONUNBUFFERED": "1",
		}
	)
	if extra_env:
		env.update(extra_env)

	# `loom_system` 依赖 `bench22.systems`（评测包，不在本仓库）。给了就传下去，
	# 没给则由 case 自己用最小替身，并在结果里说明用的是哪一种。
	harness = os.environ.get("BENCH22_HARNESS")
	if harness:
		old = env.get("PYTHONPATH", "")
		env["PYTHONPATH"] = harness + (os.pathsep + old if old else "")

	t0 = time.perf_counter()
	proc = subprocess.run(
		[sys.executable, CASE_RUNNER, "--case", case],
		capture_output=True,
		text=True,
		encoding="utf-8",
		errors="replace",
		env=env,
		timeout=180,
	)
	wall = time.perf_counter() - t0

	payload = {}
	for line in reversed(proc.stdout.splitlines()):
		line = line.strip()
		if line.startswith("{") and line.endswith("}"):
			try:
				payload = json.loads(line)
				break
			except json.JSONDecodeError:
				continue

	return {
		"case": case,
		"child_rc": proc.returncode,
		"wall_seconds": round(wall, 3),
		"payload": payload,
		"diag_events": _diag_events(diag_path),
		"diag_records": _diag_records(diag_path),
		"diag_path": os.path.abspath(diag_path),
		"stderr": proc.stderr.strip(),
		"stdout_tail": "\n".join(proc.stdout.strip().splitlines()[-3:]),
	}


def _has(events, name):
	return name in events


def _count(events, name):
	return sum(1 for e in events if e == name)


def _checks(obs):
	"""把 A-1 / A-2 / A-3 / A-4 的要求逐条落成可判定的断言。"""
	case = obs["case"]
	p = obs["payload"]
	ev = obs["diag_events"]
	stderr = obs["stderr"]
	out = []

	def add(name, ok, detail=""):
		out.append({"check": name, "ok": bool(ok), "detail": detail})

	if case == "normal":
		add("关闭耗时 < 3s（改前应接近 10s）", p.get("seconds", 99) < 3.0, f"seconds={p.get('seconds')}")
		add("最终退出码 == 0", p.get("rc") == 0, f"rc={p.get('rc')!r}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add(
			"清目录时子进程已退出（第 7 步）",
			p.get("poll_at_cleanup") is not None,
			f"poll_at_cleanup={p.get('poll_at_cleanup')!r}",
		)
		add("清目录时目录确实还在（探针真的打到了）", p.get("dir_exists_at_cleanup") is True, f"{p.get('dir_exists_at_cleanup')!r}")
		add("close 完成标志为真", p.get("closed_flag") is True, f"_closed={p.get('closed_flag')!r}")
		add("bridge stderr 无异常", "Error" not in stderr and "Exception" not in stderr, stderr[:200] or "(空)")

	elif case == "stubborn":
		add("最终退出码来自 wait（非 None）", p.get("rc") is not None, f"rc={p.get('rc')!r}")
		add("确实走过超时等待（>= 0.8s）", p.get("seconds", 0) >= 0.8, f"seconds={p.get('seconds')}")
		add("超时发生在配置的上限附近（< 8s）", p.get("seconds", 99) < 8.0, f"seconds={p.get('seconds')}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("诊断记录了超时", _has(ev, "close.wait.timeout"), f"events={ev}")
		add("诊断记录了 kill 后的 wait", _has(ev, "close.kill.wait"), f"events={ev}")

	elif case == "twice":
		# 进入 close() 一共 4 次：首次 + 2 次显式重入 + 退出时 atexit 那次；
		# 只有第一次真正干活，其余 3 次都应走 skip。
		add(
			"四次进入只有一次干活（3 次走 skip）",
			_count(ev, "close.skip") == 3 and _count(ev, "close.enter") == 4,
			f"close.enter={_count(ev, 'close.enter')} close.skip={_count(ev, 'close.skip')}",
		)
		add("清理只发生一次", _count(ev, "cleanup.enter") == 1, f"cleanup.enter 次数={_count(ev, 'cleanup.enter')}")
		add("重复调用耗时近 0", all(s < 0.2 for s in p.get("repeat_seconds") or [1]), f"{p.get('repeat_seconds')}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")

	elif case == "atexit_only":
		add("子进程正常退出（rc==0）", obs["child_rc"] == 0, f"child_rc={obs['child_rc']}")
		add("atexit 完成清理（目录已删）", not os.path.isdir(p.get("work_dir", "")), f"work_dir={p.get('work_dir')}")
		add("诊断里有 close.enter", _has(ev, "close.enter"), f"events={ev}")
		add("诊断里有 close.done", _has(ev, "close.done"), f"events={ev}")

	elif case == "eof_first":
		add("只关 stdin 也能让 bridge 退出（rc==0）", p.get("rc") == 0, f"rc={p.get('rc')!r}")
		add("atexit 收尾后目录已删", not os.path.isdir(p.get("work_dir", "")), f"work_dir={p.get('work_dir')}")
		add("诊断里进程已退出的分支被走到", _has(ev, "close.wait.already-exited") or _has(ev, "close.bridge.done"), f"events={ev}")
		add("bridge stderr 无异常", "Error" not in stderr and "Exception" not in stderr, stderr[:200] or "(空)")

	elif case == "double_rpc":
		add("两次 close RPC 都应答 ok", p.get("reply_ok") == [True, True], f"reply_ok={p.get('reply_ok')}")
		add("最终退出码 == 0", p.get("rc") == 0, f"rc={p.get('rc')!r}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("bridge stderr 无异常", "Error" not in stderr and "Exception" not in stderr, stderr[:200] or "(空)")

	elif case == "atexit_then_close":
		add("atexit 那次真的关完了（rc==0）", p.get("rc_after_atexit") == 0, f"rc={p.get('rc_after_atexit')!r}")
		add("atexit 那次已把 `_closed` 置真", p.get("closed_after_atexit") is True, f"{p.get('closed_after_atexit')!r}")
		add("atexit 那次已删目录", p.get("dir_after_atexit") is False, f"dir_after_atexit={p.get('dir_after_atexit')}")
		add("随后的显式 close 不抛", p.get("explicit_close_error") is None, str(p.get("explicit_close_error")))
		add("显式 close 走 skip（耗时近 0）", (p.get("second_seconds") or 1) < 0.05, f"{p.get('second_seconds')}s")
		add("诊断里有 skip（already-closed）", _has(ev, "close.skip"), f"events={ev}")
		add("只清理一次", _count(ev, "cleanup.enter") == 1, f"cleanup.enter={_count(ev, 'cleanup.enter')}")

	elif case == "rpc_then_eof":
		add("close RPC 应答 ok（说明 ops.close 的 dispose 已执行）", p.get("reply_ok") is True, f"reply_ok={p.get('reply_ok')!r}")
		add("随后 EOF 让进程正常退出（rc==0）", p.get("rc") == 0, f"rc={p.get('rc')!r}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("两条路径走完没有异常诊断", not (_has(ev, "close.rpc.error") or _has(ev, "close.stdin.error")), f"events={ev}")
		add("bridge stderr 无异常", "Error" not in stderr and "Exception" not in stderr, stderr[:200] or "(空)")

	elif case == "dispose_two_paths":
		chk = p.get("checks") or {}
		res = {r.get("name"): r for r in (p.get("results") or [])}
		add("探针输出可解析", p.get("parse_error") is None, str(p.get("parse_error")))
		add("探针进程正常退出", p.get("node_rc") == 0, f"node_rc={p.get('node_rc')}")
		add("两种到达顺序都真的执行了", chk.get("both_orders_exercised") is True, f"{chk.get('both_orders_exercised')!r}")
		add("RPC 先在前的顺序只 dispose 一次", chk.get("rpc_first_single_dispose") is True, f"{chk.get('rpc_first_single_dispose')!r}")
		eof = res.get("eof_first") or {}
		add(
			"EOF 先在前的顺序真的跑了两次 dispose 且第二次空转",
			chk.get("eof_first_double_dispose_safe") is True,
			f"real={eof.get('real_dispose_calls')} queue={eof.get('queue_before_each_dispose')}",
		)
		add("disposer 队列确实被清空", chk.get("disposers_drained") is True, f"{chk.get('disposers_drained')!r}")
		add("最坏情况连续两次 dispose 不抛", chk.get("raw_twice_safe") is True, f"{chk.get('raw_twice_safe')!r}")
		add("探针自评与逐项判定一致", p.get("probe_ok") is True, f"probe_ok={p.get('probe_ok')!r}")

	elif case == "exc_no_eof":
		add("异常路径仍把进程收回（rc 非 None）", p.get("rc") is not None, f"rc={p.get('rc')!r}")
		add("发生过注入异常（write 至少一次）", (p.get("injected_writes") or 0) >= 1, f"writes={p.get('injected_writes')}")
		add("任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("诊断记录了 RPC 失败", _has(ev, "close.rpc.error"), f"events={ev}")
		add("诊断记录了 kill 后的 wait", _has(ev, "close.kill.wait"), f"events={ev}")
		add("close 完成标志为真", p.get("closed_flag") is True, f"_closed={p.get('closed_flag')!r}")

	elif case == "unreaped_guard":
		add("未确认回收时不删目录", p.get("dir_after_first") is True, f"dir_after_first={p.get('dir_after_first')}")
		add("未确认回收时 `_closed` 不置位", p.get("closed_after_first") is False, f"_closed={p.get('closed_after_first')!r}")
		add("诊断记下 skip（bridge-not-reaped）", _has(ev, "close.cleanup.skip"), f"events={ev}")
		add("第二次（poll 恢复）把收尾补完：目录已删", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("第二次之后 `_closed` 才为真", p.get("closed_after_second") is True, f"_closed={p.get('closed_after_second')!r}")

	elif case == "nonowner_unreaped_guard":
		recs = obs.get("diag_records") or []
		reasons = [r.get("reason") for r in recs if r.get("ev") == "close.cleanup.skip"]
		add("第一次关闭不抛异常", p.get("first_error") is None, str(p.get("first_error")))
		add("未确认回收时 `_closed` 不置位（即使目录不归自己）", p.get("closed_after_first") is False, f"{p.get('closed_after_first')!r}")
		add("未确认回收时保留目录", p.get("dir_after_first") is True, f"{p.get('dir_after_first')}")
		add(
			"第一次的 skip 原因是 bridge-not-reaped（顺序：先判回收，再判所有权）",
			reasons[:1] == ["bridge-not-reaped"],
			f"reasons={reasons}",
		)
		add("第一次没有宣告 close.done", _count(ev, "close.done") == 1, f"close.done={_count(ev, 'close.done')}")
		add("恢复 poll 后第二次补完：`_closed` 为真", p.get("closed_after_second") is True, f"{p.get('closed_after_second')!r}")
		add("第二次之后进程已回收（rc 有值）", p.get("rc") is not None, f"rc={p.get('rc')!r}")
		add("第二次的 skip 原因是 not-owner", reasons[-1:] == ["not-owner"], f"reasons={reasons}")
		add("用户给的目录始终保留（不是自己建的不删）", p.get("dir_after_second") is True, f"{p.get('dir_after_second')}")
		add("从未清理过别人的目录", _count(ev, "cleanup.enter") == 0, f"cleanup.enter={_count(ev, 'cleanup.enter')}")

	elif case == "reentrant_close":
		recs = obs.get("diag_records") or []
		reasons = [r.get("reason") for r in recs if r.get("ev") == "close.skip"]
		add("内层 close 真的被调用过", p.get("inner_called") == 1, f"inner_called={p.get('inner_called')}")
		add("内层 close 不抛", p.get("inner_error") is None, str(p.get("inner_error")))
		add("内层进来时 `_closed` 尚未置真（确实是「进行中」）", p.get("inner_closed_seen") is False, f"{p.get('inner_closed_seen')!r}")
		add(
			"内层走 closing-in-progress 分支（且只有一次）",
			reasons.count("closing-in-progress") == 1 and reasons[0] == "closing-in-progress",
			f"reasons={reasons}",
		)
		add(
			"其余 skip 只可能是 already-closed（atexit 那次）",
			all(r in ("closing-in-progress", "already-closed") for r in reasons),
			f"reasons={reasons}",
		)
		add("只清理一次", _count(ev, "cleanup.enter") == 1, f"cleanup.enter={_count(ev, 'cleanup.enter')}")
		add("用户任务目录已清理", p.get("dir_exists") is False, f"dir_exists={p.get('dir_exists')}")
		add("外层最终 `_closed` 为真", p.get("closed_flag") is True, f"{p.get('closed_flag')!r}")
		add("退出码 == 0", p.get("rc") == 0, f"rc={p.get('rc')!r}")

	elif case == "data_survives_close":
		add("关闭后库能打开（无异常）", p.get("db_error") is None, str(p.get("db_error")))
		add("库里有 L0 行", (p.get("l0_rows") or 0) >= 1, f"l0_rows={p.get('l0_rows')}")
		add("最后一轮的原文确实落盘", p.get("marker_survived") is True, f"marker_survived={p.get('marker_survived')}")
		add("退出码 == 0", p.get("rc") == 0, f"rc={p.get('rc')!r}")

	return out


CASES = [
	"normal",
	"stubborn",
	"twice",
	"atexit_only",
	"atexit_then_close",
	"eof_first",
	"double_rpc",
	"rpc_then_eof",
	"dispose_two_paths",
	"exc_no_eof",
	"unreaped_guard",
	"nonowner_unreaped_guard",
	"reentrant_close",
	"data_survives_close",
]

# 每个 case 的环境差异。只放「这个 case 必须不同」的项，其余用默认。
ENV_BY_CASE = {
	# 子进程不肯退出：把等待上限压到 1 秒，否则这条用例要白等 10 秒。
	"stubborn": {"LOOM_CLOSE_WAIT": "1", "LOOM_BRIDGE": FAKE_BRIDGE},
	"exc_no_eof": {"LOOM_CLOSE_WAIT": "1"},
	"eof_first": {"LOOM_CLOSE_WAIT": "5"},
}


def main(argv=None):
	ap = argparse.ArgumentParser()
	ap.add_argument("--out", default=os.path.join(tempfile.gettempdir(), "loom-close-tests"))
	ap.add_argument("--baseline", action="store_true", help="只记录观测，不判 PASS/FAIL（改代码前用）")
	ap.add_argument("--only", default="", help="逗号分隔，只跑指定 case")
	args = ap.parse_args(argv)

	os.makedirs(args.out, exist_ok=True)
	os.makedirs(TMP_ROOT, exist_ok=True)

	wanted = [c for c in CASES if not args.only or c in args.only.split(",")]
	results = []
	for case in wanted:
		print(f"\n=== case: {case} ===", flush=True)
		obs = _run_case(case, args.out, ENV_BY_CASE.get(case))
		checks = [] if args.baseline else _checks(obs)
		ok = all(c["ok"] for c in checks) if checks else None
		results.append({"obs": obs, "checks": checks, "pass": ok})
		# 观测值全打出来：改前跑同一套时这些数字就是基线，不能只留结论。
		print("  payload : " + json.dumps(obs["payload"], ensure_ascii=False, default=str))
		print("  diag    : " + json.dumps(obs["diag_events"], ensure_ascii=False))
		print("  child_rc: %s   wall: %ss" % (obs["child_rc"], obs["wall_seconds"]))
		if obs["stderr"]:
			print("  stderr  : " + obs["stderr"].replace("\n", "\n            ")[:800])
		if args.baseline:
			print("  [baseline] 不判定")
		else:
			for c in checks:
				print("  [%s] %s%s" % ("PASS" if c["ok"] else "FAIL", c["check"], "" if c["ok"] else "  <<< " + str(c["detail"])))

	summary = os.path.join(args.out, "baseline.json" if args.baseline else "result.json")
	with open(summary, "w", encoding="utf-8") as fh:
		json.dump(
			{"mode": "baseline" if args.baseline else "verify", "at": time.strftime("%Y-%m-%dT%H:%M:%S"), "results": results},
			fh,
			ensure_ascii=False,
			indent=2,
		)

	if args.baseline:
		print("\n[baseline] 观测已写入 %s" % summary)
		return 0

	total = sum(len(r["checks"]) for r in results)
	passed = sum(1 for r in results for c in r["checks"] if c["ok"])
	failed = total - passed
	print("\n%s" % ("-" * 62))
	for r in results:
		mark = "PASS" if r["pass"] else "FAIL"
		print("%-12s %s  (%d/%d)" % (r["obs"]["case"], mark, sum(1 for c in r["checks"] if c["ok"]), len(r["checks"])))
	print("%s\n合计 %d/%d 通过，%d 条失败。结果：%s" % ("-" * 62, passed, total, failed, summary))
	return 0 if failed == 0 else 1


if __name__ == "__main__":
	sys.exit(main())
