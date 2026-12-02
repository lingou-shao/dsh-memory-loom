#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""任务 A（关闭生命周期）的回归测试执行器：**一个 case 一个进程**。

为什么必须一进程一 case
----------------------
`LOOM_DIAG` / `LOOM_BRIDGE` / `LOOM_TMP_ROOT` / `LOOM_CLOSE_WAIT` 都是 `loom_system`
在 **import 期**读一次的模块常量。若在同一个进程里改 `os.environ` 再跑第二个 case，
第二组值会被**静默忽略**，实际仍在用第一组——于是"测到了"和"以为测到了"不是一回事，
而且不报错。所以每个 case 都由 `run_close_tests.py` 起一个全新的解释器。

用法
----
    python bench-22/tests/close_lifecycle.py --case normal

输出：stdout 最后一行是一行 JSON。诊断事件由 `LOOM_DIAG=<绝对路径>` 落到文件，
由收集器读取——不在本文件里断言。
"""

import argparse
import atexit
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback
import types

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)


def _ensure_bench22():
	"""`loom_system` 只要 `bench22.systems` 的两个基类，而评测包不在本仓库。

	优先用真实包（`BENCH22_HARNESS` 指向含 `bench22/` 的目录）；拿不到时用最小替身。
	不能让「关闭路径测试」因为一个无关的评测框架依赖而跑不起来，但也不能悄悄替身——
	实际用了哪一种会写进每个 case 的结果里。
	"""
	cand = os.environ.get("BENCH22_HARNESS")
	if cand and os.path.isdir(os.path.join(cand, "bench22")) and cand not in sys.path:
		sys.path.insert(0, cand)
	try:
		import bench22.systems  # noqa: F401

		return "real"
	except ImportError:
		pass

	pkg = types.ModuleType("bench22")
	pkg.__path__ = []
	mod = types.ModuleType("bench22.systems")

	class Retrieval:
		def __init__(self, prompt, used_turns, meta=None):
			self.prompt = prompt
			self.used_turns = used_turns
			self.meta = meta or {}

	class System:
		name = "stub"

	mod.Retrieval = Retrieval
	mod.System = System
	pkg.systems = mod
	sys.modules["bench22"] = pkg
	sys.modules["bench22.systems"] = mod
	return "stub"


BENCH22_MODE = _ensure_bench22()
# 改前/改后对照用：`LOOM_SYSTEM_DIR` 指向另一份 `loom_system.py` 所在目录。
# 有了它才能拿同一套用例跑改前文件，而不是凭源码推导给改前编一组数字。
_OVERRIDE = os.environ.get("LOOM_SYSTEM_DIR")
if _OVERRIDE:
	sys.path.insert(0, _OVERRIDE)
if BENCH not in sys.path:
	sys.path.append(BENCH)

import loom_system as ls  # noqa: E402


def _emit(payload):
	"""一行 JSON 到 stdout。异常对象一律转字符串，别让序列化把 case 自己搞崩。"""
	payload.setdefault("ok", True)
	payload.setdefault("bench22", BENCH22_MODE)
	sys.stdout.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
	sys.stdout.flush()


def _new_client():
	"""建一个客户端，并灌一轮真实数据。

	灌数据不是为了测业务，是为了让 `open`/`turn` 真的走一遍、库真的落盘——
	否则「清目录」这一步测的是空目录，删不删都看不出问题。
	"""
	cli = ls.LoomClient()
	cli.rpc("turn", sid="close-test", user="我养了只猫，叫栗子，橘色的", assistant="记住了", at=1780000000000)
	return cli


class _BrokenStdin:
	"""把 stdin 换成一个**写和关都失败**的假管道，专测异常路径。

	`write` 抛 `OSError`（EPIPE 的样子），`close` 也抛。于是：
	- close RPC 发不出去（① 失败）；
	- bridge 永远拿不到 EOF（② 失败）。

	这时唯一能收回进程的路径就是「限时等待 → 超时 → kill → 再 wait」，
	正是 A-1 第 3–5 步与「异常路径也必须完成回收」要验的东西。
	"""

	def __init__(self, real):
		self.real = real
		self.writes = 0
		self.closes = 0

	def write(self, _s):
		self.writes += 1
		raise OSError(32, "injected broken pipe")

	def flush(self):
		raise OSError(32, "injected broken pipe (flush)")

	def close(self):
		self.closes += 1
		raise OSError(32, "injected broken pipe (close)")


# ── case 实现 ────────────────────────────────────────────────────────────────


def case_normal():
	"""正常关闭：只测 `close()` 本身的耗时，不含 open/turn。"""
	cli = _new_client()
	work_dir = cli.work_dir

	# 白盒探针：清目录的那一刻，子进程到底是什么状态？
	# 这是「第 7 步：确认回收后才清目录」唯一可观测的判据——只看耗时证明不了先后。
	seen = {"poll_at_cleanup": "NOT-CALLED", "dir_exists_at_cleanup": "NOT-CALLED"}
	real_cleanup = ls._cleanup_task_dir

	def spy(path):
		seen["poll_at_cleanup"] = cli.proc.poll()
		seen["dir_exists_at_cleanup"] = os.path.isdir(path)
		return real_cleanup(path)

	ls._cleanup_task_dir = spy
	try:
		t0 = time.perf_counter()
		cli.close()
		dt = time.perf_counter() - t0
	finally:
		ls._cleanup_task_dir = real_cleanup

	_emit(
		{
			"case": "normal",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"seconds": round(dt, 4),
			"closed_flag": getattr(cli, "_closed", None),
			**seen,
		}
	)


def case_stubborn():
	"""子进程收到 close 与 EOF 都不退出：必须超时 → kill → wait 收回。"""
	cli = _new_client()
	work_dir = cli.work_dir
	t0 = time.perf_counter()
	cli.close()
	dt = time.perf_counter() - t0
	_emit(
		{
			"case": "stubborn",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"seconds": round(dt, 4),
			"closed_flag": getattr(cli, "_closed", None),
			"wait_timeout_env": os.environ.get("LOOM_CLOSE_WAIT"),
		}
	)


def case_twice():
	"""连续 close 三次：只允许一次真正的清理。"""
	cli = _new_client()
	work_dir = cli.work_dir
	t0 = time.perf_counter()
	cli.close()
	first = time.perf_counter() - t0
	rest = []
	for _ in range(2):
		t = time.perf_counter()
		cli.close()
		rest.append(round(time.perf_counter() - t, 6))
	_emit(
		{
			"case": "twice",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"first_seconds": round(first, 4),
			"repeat_seconds": rest,
			"closed_flag": getattr(cli, "_closed", None),
		}
	)


def case_atexit_only():
	"""显式不关，交给 `atexit` 关：验证退出路径上的回收与清理。

	本 case 故意**只报路径后正常返回**。真正的关闭发生在解释器退出时，
	断言由收集器在子进程结束后做（看目录还在不在、diag 链是否完整）。
	"""
	cli = _new_client()
	_emit(
		{
			"case": "atexit_only",
			"work_dir": cli.work_dir,
			"dir_exists_before_exit": os.path.isdir(cli.work_dir),
			"pid": os.getpid(),
			"note": "close() 未显式调用，交给 atexit",
		}
	)


def case_eof_first():
	"""只有 stdin EOF、没有 close RPC：bridge 的单次 dispose 路径。

	这是「两次 dispose 的另一种到达顺序」。Python 的 `close()` 里不可能让 EOF
	抢在 close RPC 前面（同一字节流，先写后关），所以反向顺序只能这样构造：
	根本不发 RPC，只关 stdin。

	不调 `close()`，所以收尾（关管道、清目录）留给 `atexit` 走一遍——
	那时进程已经退出，正好顺便验「进程已退出」这条分支。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	t0 = time.perf_counter()
	cli.proc.stdin.close()
	rc = cli.proc.wait(timeout=float(os.environ.get("LOOM_CLOSE_WAIT", "10")))
	dt = time.perf_counter() - t0
	_emit(
		{
			"case": "eof_first",
			"work_dir": work_dir,
			"rc": rc,
			"seconds": round(dt, 4),
			"closed_flag_before_atexit": getattr(cli, "_closed", None),
			"note": "未调用 close()；目录清理由 atexit 收尾",
		}
	)


def case_double_rpc():
	"""连发两个 close RPC，再走正常关闭：验证 bridge 侧 dispose 的重复调用。"""
	cli = _new_client()
	work_dir = cli.work_dir
	replies = []

	def raw_close(op_id):
		cli.proc.stdin.write(json.dumps({"id": op_id, "op": "close"}) + "\n")
		cli.proc.stdin.flush()
		line = cli.proc.stdout.readline()
		return json.loads(line) if line.strip() else {"empty": True}

	r1 = raw_close(9001)
	r2 = raw_close(9002)
	replies.extend([r1.get("ok"), r2.get("ok")])
	t0 = time.perf_counter()
	cli.close()
	dt = time.perf_counter() - t0
	_emit(
		{
			"case": "double_rpc",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"reply_ok": replies,
			"close_seconds_after_rpcs": round(dt, 4),
		}
	)


def case_exc_no_eof():
	"""异常路径：close RPC 发不出、stdin 也关不掉。

	此时 bridge 收不到 EOF，只能靠 kill 收回。退一步说，就算关闭前半段全失败，
	A-1 末句要求「异常路径也必须继续完成必要的资源回收」——这个 case 就是验它。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	real_stdin = cli.proc.stdin
	broken = _BrokenStdin(real_stdin)
	cli.proc.stdin = broken
	try:
		t0 = time.perf_counter()
		cli.close()
		dt = time.perf_counter() - t0
	finally:
		# 把假管道摘掉，避免 Popen.__del__ 再去 close 一个会抛异常的替身。
		cli.proc.stdin = real_stdin
		try:
			real_stdin.close()
		except Exception:  # noqa: BLE001
			pass
	_emit(
		{
			"case": "exc_no_eof",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"seconds": round(dt, 4),
			"injected_writes": broken.writes,
			"injected_closes": broken.closes,
			"closed_flag": getattr(cli, "_closed", None),
		}
	)


def case_unreaped_guard():
	"""「kill 了但没确认回收」这个分支：不许删目录、不许把 `_closed` 置真。

	为什么要伪造 `poll()`：Windows 上 `TerminateProcess` 几乎一定成功，自然条件下
	构造不出「已经 kill 还是没回收」。但代码里那条 `if not reaped: return` 正是
	「宁可留着目录，也不能删掉一个活进程正在用的库」的唯一守卫——它要么被测到，
	要么就只是写在纸上。所以这里让 `poll()` 一直说「还活着」，直接压这个分支。

	顺带验证第二半：第一次没做完，第二次（恢复 poll 之后）能不能补完。
	如果第一次就把 `_closed` 置真，第二次只剩一条 skip，目录就永远留在那了。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	real_poll = cli.proc.poll
	cli.proc.poll = lambda: None  # 永远「还活着」
	try:
		t0 = time.perf_counter()
		cli.close()
		first = time.perf_counter() - t0
		closed_after_first = getattr(cli, "_closed", None)
		dir_after_first = os.path.isdir(work_dir)
	finally:
		cli.proc.poll = real_poll
	t1 = time.perf_counter()
	cli.close()
	second = time.perf_counter() - t1
	_emit(
		{
			"case": "unreaped_guard",
			"work_dir": work_dir,
			"dir_after_first": dir_after_first,
			"closed_after_first": closed_after_first,
			"dir_exists": os.path.isdir(work_dir),
			"closed_after_second": getattr(cli, "_closed", None),
			"first_seconds": round(first, 4),
			"second_seconds": round(second, 4),
		}
	)


def case_data_survives_close():
	"""关得快不等于关得草：关闭之后库仍可读，且最后一轮确实落了盘。

	用显式 `work_dir`（`_owns_dir=False`），所以 close 不会删目录，能留下库来查。
	查的是 `select * from l0 limit 1` 拼成的一整行，不依赖具体列名。
	"""
	tmp = tempfile.mkdtemp(prefix="loom-keep-")
	marker = "ZZTOP-6621"
	survived = None
	rows = None
	err = None
	cli = None
	db_path = None
	dt = None
	try:
		cli = ls.LoomClient(work_dir=tmp)
		cli.rpc("turn", sid="keep", user="暗号 %s 请记住" % marker, assistant="记住了", at=1780000000000)
		db_path = cli.db if isinstance(cli.db, str) else os.path.join(tmp, "loom.db")
		t0 = time.perf_counter()
		cli.close()
		dt = time.perf_counter() - t0
		try:
			con = sqlite3.connect(db_path)
			try:
				rows = con.execute("select count(*) from l0").fetchone()[0]
				row = con.execute("select * from l0 limit 1").fetchone()
				survived = marker in " ".join(str(x) for x in (row or ()))
			finally:
				con.close()
		except Exception as exc:  # noqa: BLE001
			err = "%s: %s" % (type(exc).__name__, exc)
	finally:
		shutil.rmtree(tmp, ignore_errors=True)
	_emit(
		{
			"case": "data_survives_close",
			"db_path": db_path,
			"l0_rows": rows,
			"marker_survived": survived,
			"db_error": err,
			"seconds": round(dt, 4) if dt is not None else None,
			"rc": cli.proc.returncode if cli is not None else None,
		}
	)


def case_rpc_then_eof():
	"""一个进程里**两条 dispose 路径都真的走到**：先 RPC（等响应），再 EOF。

	`eof_first` 只有 EOF、没有 RPC；`double_rpc` 只有 RPC、没有 EOF。两者都不能
	证明「同一进程里 RPC 路径的 dispose 先完成，EOF 路径随后再进 dispose」。

	这里先发 close RPC 并**读到响应**——响应回来就说明 bridge 的 `ops.close`
	已经执行完（它同步 `dispose()` 之后才 `stdout` 回包）。此时 `loom` 已被置空，
	紧接着走完整 `close()`：EOF 会让 `rl.on('close')` 再调一次 `dispose`，
	但拿到的是 null，只能是空转。判据：响应 ok、rc==0、无异常、耗时短。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	resp = cli.rpc("close")
	reply_ok = bool(resp.get("ok"))
	t0 = time.perf_counter()
	cli.close()
	dt = time.perf_counter() - t0
	_emit(
		{
			"case": "rpc_then_eof",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"rc": cli.proc.returncode,
			"reply_ok": reply_ok,
			"reply_id": resp.get("id"),
			"seconds": round(dt, 4),
			"closed_flag": getattr(cli, "_closed", None),
			"note": "RPC 的 dispose 已完成（响应已回），随后 EOF 路径再进一次",
		}
	)


def case_atexit_then_close():
	"""反过来的顺序：**先** atexit 回调，**再**显式 `close()`。

	`atexit_only` 证明只有 atexit 时能关；`normal`/`twice` 证明显式关闭在前、
	atexit 在后。两者都不是「atexit 先跑完，显式再调一次」。

	这里直接调 `atexit._run_exitfuncs()` 把已注册的回调真跑一遍（`close` 就是其中
	一个，`atexit.register(self.close)`）。跑完再显式 `close()`，应当只剩一条
	`close.skip / already-closed`，不抛、不重复清理。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	t0 = time.perf_counter()
	atexit._run_exitfuncs()  # noqa: SLF001 - 就是要真跑一遍已注册的退出回调
	first = time.perf_counter() - t0
	closed_after_atexit = getattr(cli, "_closed", None)
	dir_after_atexit = os.path.isdir(work_dir)
	rc_after_atexit = cli.proc.returncode

	err = None
	t1 = time.perf_counter()
	try:
		cli.close()
	except BaseException as exc:  # noqa: BLE001 - 要记录而不是让 case 崩掉
		err = "%s: %s" % (type(exc).__name__, exc)
	second = time.perf_counter() - t1
	_emit(
		{
			"case": "atexit_then_close",
			"work_dir": work_dir,
			"dir_after_atexit": dir_after_atexit,
			"closed_after_atexit": closed_after_atexit,
			"rc_after_atexit": rc_after_atexit,
			"first_seconds": round(first, 4),
			"second_seconds": round(second, 6),
			"explicit_close_error": err,
			"dir_exists": os.path.isdir(work_dir),
			"closed_after_second": getattr(cli, "_closed", None),
		}
	)


def case_dispose_two_paths():
	"""两次 `dispose()` 的**两种到达顺序**：跑 Node 探针，断言留给收集器。

	为什么不在 Python 里构造：bridge 的 `rl.on('close')` 后面紧跟 `process.exit(0)`，
	「EOF 的 dispose 先跑、RPC 的 dispose 再跑一次」在真实进程里不可构造。
	探针把 bridge 的两个调用点逐字搬出来，对同一个真实 loom 跑两种顺序
	（含最坏情况：两个调用点都拿到非空引用，连调两次真实 dispose）。
	"""
	probe = os.path.join(HERE, "_probe_double_dispose.mjs")
	t0 = time.perf_counter()
	proc = subprocess.run(
		["node", probe],
		capture_output=True,
		text=True,
		encoding="utf-8",
		errors="replace",
		timeout=120,
	)
	dt = time.perf_counter() - t0
	parsed = None
	err = None
	tail = [ln for ln in (proc.stdout or "").splitlines() if ln.strip().startswith("{")]
	try:
		parsed = json.loads(tail[-1]) if tail else None
	except json.JSONDecodeError as exc:
		err = "%s: %s" % (type(exc).__name__, exc)
	if parsed is None and err is None:
		err = "探针没有输出 JSON 行"
	_emit(
		{
			"case": "dispose_two_paths",
			"node_rc": proc.returncode,
			"seconds": round(dt, 4),
			"parse_error": err,
			"probe_ok": (parsed or {}).get("ok"),
			"checks": (parsed or {}).get("checks"),
			"results": (parsed or {}).get("results"),
			"stderr_tail": (proc.stderr or "").strip().splitlines()[-2:],
		}
	)


def case_nonowner_unreaped_guard():
	"""`_owns_dir=False`（调用方给了 work_dir）+ 未确认回收：不许置 `_closed`。

	顺序错误的版本里 `not-owner` 分支排在 `not reaped` 之前，于是「显式给了 work_dir」
	这条路上，一次没确认回收的关闭会先把 `_closed` 置真再返回；之后 atexit 或再次
	`close()` 全被 skip，bridge 再没机会被补收——而这两件事本来互不相干：
	**目录所有权只决定清不清目录，不决定能不能宣告关闭完成。**

	构造：显式 work_dir → 第一次让 `poll()` 一直说「还活着」→ 看 `_closed` 与目录
	→ 恢复真 `poll()` 再关一次 → 看是否补完，且用户目录**始终保留**。
	"""
	tmp = tempfile.mkdtemp(prefix="loom-user-")
	cli = ls.LoomClient(work_dir=tmp)
	cli.rpc("turn", sid="nonowner", user="记住暗号 7788", assistant="好", at=1780000000000)

	first_err = None
	first = None
	closed_after_first = None
	dir_after_first = None
	real_poll = cli.proc.poll
	# 白盒：让「确认回收」这一步暂时失败，但进程本身照常被 wait 收掉。
	cli.proc.poll = lambda: None
	try:
		t0 = time.perf_counter()
		try:
			cli.close()
		except BaseException as exc:  # noqa: BLE001 - 要记录而不是让 case 崩掉
			first_err = "%s: %s" % (type(exc).__name__, exc)
		first = time.perf_counter() - t0
		closed_after_first = getattr(cli, "_closed", None)
		dir_after_first = os.path.isdir(tmp)
	finally:
		cli.proc.poll = real_poll

	second_err = None
	t1 = time.perf_counter()
	try:
		cli.close()
	except BaseException as exc:  # noqa: BLE001
		second_err = "%s: %s" % (type(exc).__name__, exc)
	second = time.perf_counter() - t1
	closed_after_second = getattr(cli, "_closed", None)
	dir_after_second = os.path.isdir(tmp)
	rc = cli.proc.returncode
	shutil.rmtree(tmp, ignore_errors=True)
	_emit(
		{
			"case": "nonowner_unreaped_guard",
			"work_dir": tmp,
			"owns_dir": getattr(cli, "_owns_dir", None),
			"first_error": first_err,
			"first_seconds": round(first, 4) if first is not None else None,
			"closed_after_first": closed_after_first,
			"dir_after_first": dir_after_first,
			"second_error": second_err,
			"second_seconds": round(second, 4),
			"closed_after_second": closed_after_second,
			"dir_after_second": dir_after_second,
			"rc": rc,
		}
	)


def case_reentrant_close():
	"""关闭**进行中**的同线程重入：内层那次必须走 `closing-in-progress`。

	`twice` / `atexit_then_close` 验的都是「前一次已经结束」，走的全是
	`already-closed`；`_closing` 守卫承诺的是另一个分支——关闭还没做完时又进来一次。
	这里在目录清理回调里递归调一次 `close()`（此时 `_closed` 还没置真，
	`_closing` 仍为 True），看内层是否被挡住、外层是否只清理一次。
	"""
	cli = _new_client()
	work_dir = cli.work_dir
	real_cleanup = ls._cleanup_task_dir
	inner = {"called": 0, "error": None, "closed_seen": None}

	def spy(path):
		if inner["called"] == 0:
			inner["called"] = 1
			try:
				cli.close()  # ← 同线程、关闭进行中
			except BaseException as exc:  # noqa: BLE001
				inner["error"] = "%s: %s" % (type(exc).__name__, exc)
			inner["closed_seen"] = getattr(cli, "_closed", None)
		return real_cleanup(path)

	ls._cleanup_task_dir = spy
	try:
		t0 = time.perf_counter()
		cli.close()
		dt = time.perf_counter() - t0
	finally:
		ls._cleanup_task_dir = real_cleanup
	_emit(
		{
			"case": "reentrant_close",
			"work_dir": work_dir,
			"dir_exists": os.path.isdir(work_dir),
			"seconds": round(dt, 4),
			"rc": cli.proc.returncode,
			"inner_called": inner["called"],
			"inner_error": inner["error"],
			"inner_closed_seen": inner["closed_seen"],
			"closed_flag": getattr(cli, "_closed", None),
		}
	)


CASES = {
	"normal": case_normal,
	"stubborn": case_stubborn,
	"twice": case_twice,
	"atexit_only": case_atexit_only,
	"atexit_then_close": case_atexit_then_close,
	"eof_first": case_eof_first,
	"double_rpc": case_double_rpc,
	"rpc_then_eof": case_rpc_then_eof,
	"dispose_two_paths": case_dispose_two_paths,
	"exc_no_eof": case_exc_no_eof,
	"unreaped_guard": case_unreaped_guard,
	"nonowner_unreaped_guard": case_nonowner_unreaped_guard,
	"reentrant_close": case_reentrant_close,
	"data_survives_close": case_data_survives_close,
}


def main(argv=None):
	ap = argparse.ArgumentParser()
	ap.add_argument("--case", required=True, choices=sorted(CASES))
	args = ap.parse_args(argv)
	try:
		CASES[args.case]()
		return 0
	except BaseException:  # noqa: BLE001 - case 自己崩了也要留下可解析的一行
		_emit({"case": args.case, "ok": False, "error": traceback.format_exc()})
		return 1


if __name__ == "__main__":
	sys.exit(main())
