# -*- coding: utf-8 -*-
"""扫 `loom22-tasks/` 下没被收走的任务目录 —— **删除授权闸门**（第二期 C-0）。

第二期 A 的独立审计（H3）用实测证明：这个工具曾经**只按目录年龄删**。账本判
RUNNING 的任务目录，只要够老就照删；账本读不出来时，它打印一句「不影响扫尾」
然后继续删。它违反了项目最高设计原则：

  任何文件的删除，都必须有可验证的所有权、可验证的生命周期终态、以及可追溯的
  授权依据。**账本不可信时，删除系统必须停止工作。**

所以现在的顺序是「先证明有权删，再谈删不删」。判定链（任一不满足 = 拒绝）：

  G0 账本可用    目录在、快照能解析、事件流无坏行、归档有快照兜底、非空账本
  G1 标记可信    `.loom-task.json` 存在、可解析、owner 是本工具
  G2 账本有记录  某个 task 的 `workdir` 正指向这个目录，且只有唯一一个
  G3 未被保留    tmp 侧 `ledger.jsonl` 里该目录最后一条事件不是 `kept`
  G4 生命周期    ENDED（已收尾、过冷却、pid 已退）或 ORPHAN（原进程确认不在）
  G5 进程身份    pid / boot / 进程创建时间三者对齐；**pid 被复用不算原进程**
  G6 互斥        同一时刻只允许一个扫尾进程；每个目录删前再核一遍（TOCTOU）
  G7 清点先于删  文件清单逐条入账，登记数与盘上文件数不等就不删

`--hours` 从「判据」降级为「ORPHAN 的额外冷却」：够老只是必要条件之一。
ORPHAN **默认只报告**，要真删得显式 `--allow-orphan`。

    python bench-22/tmp-sweep.py                       # 只报告（默认）
    python bench-22/tmp-sweep.py --hours 72            # 只报告，看 72h 以上
    python bench-22/tmp-sweep.py --apply               # 只删 ENDED 的
    python bench-22/tmp-sweep.py --apply --allow-orphan # 连 ORPHAN 一起

退出码：0 正常 / 2 账本不可信（零删除，fail closed）/ 3 删除过程出错 / 4 另一个
扫尾进程正在跑（零删除）。

本文件**刻意不 import `loom_system`**：那边为了接官方 harness 依赖 `bench22`
包，扫尾工具不该因为拿几个常量就把整条链路拖进来。下面三个常量是约定，改动时
两边一起改（`loom_system.py` 顶部同名）。`loom_manifest` 是自包含的，可以 import
——而且**必须** import：没有账本就没有授权。
"""

import argparse
import contextlib
import datetime
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
	import loom_manifest as mf
except Exception:  # noqa: BLE001 - 没有账本就没有授权，下面会 fail closed
	mf = None

try:
	import msvcrt
except ImportError:  # POSIX
	msvcrt = None
	import fcntl

TASK_MARKER = ".loom-task.json"
TASK_OWNER = "dsh-memory-loom/bench-22"
DEFAULT_ROOT = os.path.join(tempfile.gettempdir(), "loom22-tasks")

# 进程创建时间晚于 `task.begin` 超过这么多秒，就**不可能**是原进程。
# 5 秒是给时钟精度与「Python 启动后才 begin」留的余量，不是给「差不多」留的。
PID_REUSE_TOLERANCE = 5.0
# ENDED 目录的冷却：进程刚收尾时句柄可能还没释放。
ENDED_GRACE = 600.0
SWEEP_LOCK = ".sweep.lock"

# 枚举阶段拿到的目录状态 → 拒绝码。别把「没有标记」和「标记坏了」混成一类：
# 前者是别人的目录（或被删掉了标记），后者是本工具的目录但凭据不可读，处置不同。
STATE_CODE = {
	"no-marker": "NO-MARKER",
	"bad-marker": "BAD-MARKER",
	"bad-created": "BAD-MARKER",
	"foreign": "FOREIGN-OWNER",
}

EXIT_OK = 0
EXIT_LEDGER = 2
EXIT_DELETE_FAILED = 3
EXIT_BUSY = 4

# 拒绝码 → 人话。报告里逐条打出来，别让人猜。
DENY_TEXT = {
	"NO-MARKER": "目录里没有标记文件",
	"BAD-MARKER": "标记文件无法解析",
	"FOREIGN-OWNER": "标记的 owner 不是本工具",
	"NO-MANIFEST-RECORD": "账本里没有任何任务登记过这个目录",
	"AMBIGUOUS-RECORD": "多个任务声明了同一目录，归属不唯一",
	"KEPT-BY-OWNER": "tmp 台账里这个目录被显式声明保留（LOOM_TMP_KEEP）",
	"RUNNING": "任务仍在运行（进程身份可证）",
	"ENDED-BUT-PID-ALIVE": "账本已 ENDED，但进程仍活着，无法证明它不再用这个目录",
	"ENDED-TOO-SOON": "刚收尾不到冷却时间",
	"ORPHAN-NO-GRANT": "孤儿目录默认只报告，需显式 --allow-orphan",
	"TOO-YOUNG": "未超过 --hours 冷却",
	"LEDGER-INSIDE": "账本目录在这个目录里面，清点会自我指涉",
	"SNAPSHOT-INCOMPLETE": "清点数量与登记数量不一致，记账不完整",
	"RM-FAILED": "rmtree 未删净",
	"CHANGED": "删前复核时授权条件变了",
}


# ── 小工具 ────────────────────────────────────────────────────────────────────


def tmp_root():
	return os.path.abspath(os.environ.get("LOOM_TMP_ROOT") or DEFAULT_ROOT)


def _mb(n):
	return f"{n/2**20:,.1f} MB"


def _norm(path):
	return os.path.normcase(os.path.abspath(path))


def _short(s, n=90):
	s = str(s or "")
	return s if len(s) <= n else s[: n - 1] + "…"


def dir_bytes(path):
	total = 0
	for root, _dirs, files in os.walk(path):
		for name in files:
			try:
				total += os.path.getsize(os.path.join(root, name))
			except OSError:
				pass
	return total


def walk_files(path):
	"""返回 [(绝对路径, 字节)]。只读，不做任何归属判断。"""
	out = []
	for root, _dirs, files in os.walk(path):
		for name in sorted(files):
			full = os.path.join(root, name)
			try:
				size = os.path.getsize(full)
			except OSError:
				size = 0
			out.append((full, size))
	return out


def log(event, root=None, **fields):
	row = {"event": event, "at": datetime.datetime.now().isoformat(timespec="seconds")}
	row.update(fields)
	try:
		base = os.path.abspath(root or tmp_root())
		os.makedirs(base, exist_ok=True)
		with open(os.path.join(base, "ledger.jsonl"), "a", encoding="utf-8") as f:
			f.write(json.dumps(row, ensure_ascii=False) + "\n")
	except Exception:  # noqa: BLE001
		pass


# ── 进程身份 ──────────────────────────────────────────────────────────────────


def proc_ctime(pid):
	"""进程创建时间（epoch 秒）。拿不到返回 None——调用方必须按「可能是原进程」保守处理。"""
	try:
		pid = int(pid)
	except (TypeError, ValueError):
		return None
	if pid <= 0:
		return None
	if sys.platform == "win32":
		import ctypes
		from ctypes import wintypes

		k32 = ctypes.windll.kernel32
		handle = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
		if not handle:
			return None
		try:
			created = wintypes.FILETIME()
			exited = wintypes.FILETIME()
			kernel = wintypes.FILETIME()
			user = wintypes.FILETIME()
			ok = k32.GetProcessTimes(
				handle,
				ctypes.byref(created),
				ctypes.byref(exited),
				ctypes.byref(kernel),
				ctypes.byref(user),
			)
			if not ok:
				return None
			ticks = (created.dwHighDateTime << 32) | created.dwLowDateTime
			return ticks / 1e7 - 11644473600.0  # FILETIME(1601) → epoch
		finally:
			k32.CloseHandle(handle)
	try:
		with open("/proc/%d/stat" % pid, encoding="utf-8") as f:
			raw = f.read()
		fields = raw[raw.rindex(")") + 2 :].split()
		start_ticks = float(fields[19])
		with open("/proc/stat", encoding="utf-8") as f:
			for line in f:
				if line.startswith("btime "):
					return float(line.split()[1]) + start_ticks / float(os.sysconf("SC_CLK_TCK"))
	except (OSError, ValueError, IndexError):
		return None
	return None


def _epoch(iso):
	if not iso:
		return None
	try:
		return datetime.datetime.fromisoformat(iso).timestamp()
	except (TypeError, ValueError):
		return None


def pid_evidence(pids, boot, begin_at):
	"""判定「当初那个进程还在不在」。返回 (verdict, detail)。

	verdict: `alive` / `reused` / `gone` / `unknown`

	`reused` 的含义是「这个 pid 活着，但它是别人」——这是审计点名的误判源：
	重启后 pid 被复用，旧代码只看 `_pid_alive` 就以为是原进程还在。
	"""
	boot = boot or ""
	if boot and boot != mf._boot_id() and boot != "unknown":
		return "gone", "boot 不同（%s → %s），原进程随上次关机结束" % (_short(boot, 18), _short(mf._boot_id(), 18))
	pids = [p for p in pids if p]
	if not pids:
		return "unknown", "没有任何 pid 记录"
	alive, reused, opaque = [], [], []
	for pid in pids:
		if not mf._pid_alive(pid):
			continue
		ct = proc_ctime(pid)
		if ct is None:
			opaque.append(pid)
			continue
		if begin_at is not None and ct > begin_at + PID_REUSE_TOLERANCE:
			reused.append((pid, ct - begin_at))
		else:
			alive.append((pid, ct))
	if alive:
		pid, ct = alive[0]
		gap = (begin_at - ct) if begin_at else 0
		return "alive", "pid %d 存活，创建于 begin 前 %.0fs" % (pid, gap)
	if opaque:
		return "alive", "pid %s 存活但拿不到创建时间，保守按原进程处理" % ",".join(str(p) for p in opaque)
	if reused:
		pid, delta = reused[0]
		return "reused", "pid %d 存活但创建于 begin 之后 %.0fs → pid 被复用，不是原进程" % (pid, delta)
	return "gone", "候选 pid %s 全部不在" % ",".join(str(p) for p in pids)


# ── 读账本（不可信就 fail closed） ────────────────────────────────────────────


def ledger_health(root):
	"""返回 (state, problems)。problems 非空 = 账本不可信 = 本轮一个都不许删。

	这里不做「从归档恢复」——那是 2C-1 的活。现在只要发现不可信就停下：宁可
	告诉人「账本坏了」，也不能拿一张空账本去授权删除。
	"""
	if mf is None:
		return None, ["loom_manifest 无法导入（账本不可用）"]
	if not root:
		return None, ["账本根未知"]
	if not os.path.isdir(root):
		return None, ["账本目录不存在：%s" % _short(root)]
	led = mf.Ledger(root)
	has_events = os.path.exists(led.events_path)
	has_state = os.path.exists(led.state_path)
	archives = []
	if os.path.isdir(led.archive_dir):
		archives = sorted(n for n in os.listdir(led.archive_dir) if n.startswith("manifest-"))
	if not (has_events or has_state):
		return None, ["账本目录里既没有 manifest.jsonl 也没有 state.json"]
	problems = []
	if has_state:
		try:
			with open(led.state_path, encoding="utf-8") as f:
				snap = json.load(f)
		except Exception as exc:  # noqa: BLE001
			return None, ["state.json 无法解析：%s" % _short(exc, 120)]
		if not isinstance(snap, dict) or "tasks" not in snap or "assets" not in snap:
			return None, ["state.json 结构不对（缺 tasks/assets），像是被截断或旧版本"]
	if archives and not has_state:
		return None, ["事件已归档（%d 份）但 state.json 缺失，账本无法重建" % len(archives)]
	state = led.replay()
	bad = state.get("_bad_lines") or []
	if bad:
		problems.append("事件流有 %d 条坏行（首条：%s）" % (len(bad), _short(bad[0], 70)))
	seq = state.get("_seq", 0)
	if seq == 0 and not state.get("tasks") and not state.get("assets"):
		problems.append("账本重放后是空的（0 事件 / 0 任务 / 0 资产），不能作为授权依据")
	if problems:
		return None, problems
	return state, []


def scan_begins(led):
	"""(task_id → [pid])：从事件流补全「同一 task 开过几次」。压缩后拿不到的就算了。"""
	out = {}
	if not os.path.exists(led.events_path):
		return out
	try:
		with open(led.events_path, encoding="utf-8") as f:
			for line in f:
				line = line.strip()
				if not line:
					continue
				try:
					ev = json.loads(line)
				except json.JSONDecodeError:
					continue
				if ev.get("event") != "task.begin":
					continue
				tid = ev.get("task_id")
				pid = ev.get("pid")
				if tid and pid:
					out.setdefault(tid, []).append(pid)
	except OSError:
		pass
	return out


def tmp_events(root):
	"""(规范化路径 → 最后一条 tmp 侧事件)。`kept` 是「我声明要留」，必须尊重。"""
	out = {}
	path = os.path.join(root, "ledger.jsonl")
	if not os.path.exists(path):
		return out
	try:
		with open(path, encoding="utf-8") as f:
			for line in f:
				line = line.strip()
				if not line:
					continue
				try:
					ev = json.loads(line)
				except json.JSONDecodeError:
					continue
				p = ev.get("path")
				if p:
					out[_norm(p)] = ev
	except OSError:
		pass
	return out


def read_marker(path):
	try:
		with open(os.path.join(path, TASK_MARKER), encoding="utf-8") as f:
			return json.load(f)
	except FileNotFoundError:
		return {"_state": "no-marker"}
	except Exception as exc:  # noqa: BLE001
		return {"_state": "bad-marker", "_error": str(exc)}


# ── 授权判定 ──────────────────────────────────────────────────────────────────


def deny(code, detail=""):
	return {"allowed": False, "code": code, "detail": detail or DENY_TEXT.get(code, code)}


def allow(code, detail=""):
	return {"allowed": True, "code": code, "detail": detail}


def authorize(entry, ctx):
	"""唯一入口。**只有这里能给出「可以删」。**"""
	path = entry["path"]

	# G1 标记可信
	info = read_marker(path)
	if info.get("_state") == "no-marker":
		return deny("NO-MARKER")
	if info.get("_state") == "bad-marker":
		return deny("BAD-MARKER", "标记无法解析：%s" % _short(info.get("_error"), 80))
	if info.get("owner") != TASK_OWNER:
		return deny("FOREIGN-OWNER", "owner=%s" % _short(info.get("owner"), 60))
	if _epoch(info.get("created")) is None:
		return deny("BAD-MARKER", "标记里没有可用的 created")

	# G2 账本有记录，且唯一
	recs = ctx["by_workdir"].get(_norm(path)) or []
	if not recs:
		return deny("NO-MANIFEST-RECORD", "账本 %d 个任务，没有一个把该目录登记为 workdir" % len(ctx["tasks"]))
	if len(recs) > 1:
		return deny("AMBIGUOUS-RECORD", "%d 个任务都声明过：%s" % (len(recs), ", ".join(t["task_id"] for t in recs[:3])))
	task = recs[0]

	# G3 没有被显式声明保留
	tev = ctx["tmp_events"].get(_norm(path))
	if tev and tev.get("event") == "kept":
		return deny("KEPT-BY-OWNER", "tmp 台账 %s 记了 kept（%s B）" % (_short(tev.get("at"), 20), tev.get("bytes")))

	# G5 进程身份
	pids = set()
	if info.get("pid"):
		pids.add(info["pid"])
	if tev and tev.get("pid"):
		pids.add(tev["pid"])
	for pid in ctx["begins"].get(task["task_id"], []):
		pids.add(pid)
	if task.get("pid"):
		pids.add(task["pid"])
	verdict, why = pid_evidence(pids, task.get("boot"), _epoch(task.get("started_at")))

	# G4 生命周期终态
	raw_status = task.get("status")  # ENDED / RUNNING（resolve 会再算一层，这里先看原始事实）
	if raw_status == "ENDED":
		if verdict == "alive":
			return deny("ENDED-BUT-PID-ALIVE", "%s；已 ENDED 但进程还在，等它退出" % why)
		ended = _epoch(task.get("ended_at")) or 0
		if ended and (ctx["now_ts"] - ended) < ctx["ended_grace"]:
			return deny("ENDED-TOO-SOON", "收尾 %.0fs 前（冷却 %.0fs）" % (ctx["now_ts"] - ended, ctx["ended_grace"]))
		return allow("ENDED", "ENDED(%s)，%s" % (task.get("end_status") or "?", why))
	if verdict == "alive":
		return deny("RUNNING", why)

	# 到这里只剩 ORPHAN
	if not ctx["allow_orphan"]:
		return deny("ORPHAN-NO-GRANT", "ORPHAN（%s）；孤儿目录默认只报告" % why)
	if entry["age_h"] < ctx["hours"]:
		return deny("TOO-YOUNG", "ORPHAN（%s）但只过了 %.1fh，未到 %.1fh" % (why, entry["age_h"], ctx["hours"]))
	return allow("ORPHAN", "ORPHAN（%s）；显式 --allow-orphan 授权" % why)


# ── 互斥 ──────────────────────────────────────────────────────────────────────


@contextlib.contextmanager
def sweep_lock(root):
	"""两个扫尾进程同时跑不是「更快」，是「更危险」：一个刚清点完，另一个已经删了。"""
	os.makedirs(root, exist_ok=True)
	path = os.path.join(root, SWEEP_LOCK)
	fd = os.open(path, os.O_CREAT | os.O_RDWR)
	held = False
	try:
		try:
			os.lseek(fd, 0, os.SEEK_SET)
			if msvcrt:
				msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
			else:
				fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
			held = True
		except OSError:
			held = False
		yield held
	finally:
		if held:
			os.lseek(fd, 0, os.SEEK_SET)
			try:
				if msvcrt:
					msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
				else:
					fcntl.flock(fd, fcntl.LOCK_UN)
			except OSError:
				pass
		os.close(fd)


# ── 主流程 ────────────────────────────────────────────────────────────────────


def run(args, root):
	now = datetime.datetime.now()
	now_ts = now.timestamp()

	led_root = mf.default_root() if mf is not None else None
	state, problems = ledger_health(led_root)

	print("扫尾：%s" % ("执行删除（--apply）" if args.apply else "只报告，不删除"))
	print("根目录 %s" % root)
	if problems:
		print("账本   %s   [不可信]" % _short(led_root))
		for p in problems:
			print("  ✗ %s" % p)
		print("  → fail closed：本轮不删除任何目录（退出码 %d）" % EXIT_LEDGER)
	else:
		n_task = len(state.get("tasks") or {})
		n_asset = len(state.get("assets") or {})
		print("账本   %s   [OK · 任务 %d · 资产 %d · 事件 %d]" % (_short(led_root), n_task, n_asset, state.get("_seq", 0)))

	# 枚举目录（只读）
	entries = []
	for name in sorted(os.listdir(root)):
		path = os.path.join(root, name)
		if not os.path.isdir(path) or not name.startswith("task-"):
			continue
		info = read_marker(path)
		state_name = info.get("_state")
		age_h = -1.0
		if state_name is None and info.get("owner") == TASK_OWNER:
			created = _epoch(info.get("created"))
			if created is None:
				state_name, age_h = "bad-created", -1.0
			else:
				age_h = (now_ts - created) / 3600.0
		elif state_name is None:
			state_name = "foreign"
		entries.append(
			{
				"name": name,
				"path": path,
				"state": state_name or "ours",
				"age_h": age_h,
				"bytes": dir_bytes(path),
			}
		)

	ctx = {
		"tasks": list((state or {}).get("tasks", {}).values()),
		"by_workdir": {},
		"tmp_events": tmp_events(root),
		"begins": scan_begins(mf.Ledger(led_root)) if state else {},
		"allow_orphan": bool(args.allow_orphan),
		"hours": float(args.hours),
		"ended_grace": float(args.ended_grace),
		"now_ts": now_ts,
	}
	for t in ctx["tasks"]:
		for d in t.get("workdirs") or []:
			ctx["by_workdir"].setdefault(_norm(d), []).append(t)

	for e in entries:
		if problems:
			e["decision"] = deny("LEDGER", "账本不可信，无法判定授权")
		elif e["state"] != "ours":
			e["decision"] = deny(STATE_CODE.get(e["state"], "BAD-MARKER"), e["state"])
		elif led_root and _norm(led_root).startswith(_norm(e["path"]) + os.sep):
			e["decision"] = deny("LEDGER-INSIDE")
		else:
			e["decision"] = authorize(e, ctx)

	ok = [e for e in entries if e["decision"]["allowed"]]
	no = [e for e in entries if not e["decision"]["allowed"]]
	print("")
	print(
		"任务目录 %d 个：授权删除 %d（%s）/ 拒绝 %d（%s）"
		% (len(entries), len(ok), _mb(sum(e["bytes"] for e in ok)), len(no), _mb(sum(e["bytes"] for e in no)))
	)
	for e in ok:
		print("  ✓ %-46s %7.1fh %10s  %s" % (e["name"], e["age_h"], _mb(e["bytes"]), e["decision"]["detail"]))
	for e in no:
		print(
			"  ✗ %-46s %7.1fh %10s  %s：%s"
			% (e["name"], e["age_h"], _mb(e["bytes"]), e["decision"]["code"], _short(e["decision"]["detail"], 96))
		)

	if not args.apply:
		print("\n只报告，未删除。要删加 --apply（ORPHAN 还要 --allow-orphan）。")
		return EXIT_LEDGER if problems else EXIT_OK

	if problems:
		return EXIT_LEDGER

	if not ok:
		print("\n没有可授权的目录，未删除任何东西。")
		return EXIT_OK

	# G6 互斥
	with sweep_lock(root) as got:
		if not got:
			print("\n另一个扫尾进程正在跑（%s 被占），本轮不删除任何目录。" % SWEEP_LOCK)
			return EXIT_BUSY

		freed = 0
		failed = 0
		for e in ok:
			# 再核一遍：从判定到动手之间可能有人写了 end、有人重启了任务。
			again = authorize(e, ctx)
			if not again["allowed"]:
				print("  跳过 %s（复核：%s）" % (e["name"], again["code"]))
				log("skip-recheck", root=root, path=e["path"], code=again["code"])
				continue
			files = walk_files(e["path"])
			registered = []
			led = mf.Ledger(led_root)
			task = ctx["by_workdir"][_norm(e["path"])][0]
			for full, _size in files:
				aid = led.register_file(full, task_id=task["task_id"], owner=TASK_OWNER)
				if aid:
					registered.append(full)
			if len(registered) != len(files):
				# G7：清点没全进账 → 不许删。否则账本上会留一堆「活着但盘上没有」。
				failed += 1
				print("  拒绝 %s（%s：盘上 %d / 入账 %d）" % (e["name"], "SNAPSHOT-INCOMPLETE", len(files), len(registered)))
				log("deny-snapshot", root=root, path=e["path"], files=len(files), registered=len(registered))
				continue
			try:
				shutil.rmtree(e["path"], ignore_errors=True)
			except (SystemExit, Exception, KeyboardInterrupt) as exc:
				# 和 `loom_system._cleanup_task_dir` 是同一条边界：外部 safe-delete 栅栏
				# 在「单次递归删除文件数超阈值」时直接 `raise SystemExit(1)`，
				# `ignore_errors=True` 只接管 shutil 自己的 onerror，拦不住它。
				# 不接住的话整个扫尾进程被打断：账本没有 leak、没有"失败 N 个"、
				# 目录原样留着，而这正好是最需要留下证据的时候。
				left = sum(size for _f, size in walk_files(e["path"]))
				failed += 1
				detail = "%s: %s" % (type(exc).__name__, exc)
				for p in registered:
					led.mark_cleaned(p, ok=False, reason="sweep 被中止：" + detail)
				log("leak", root=root, path=e["path"], bytes=e["bytes"], left_bytes=left, error=detail)
				print("  未删净：%s（%s，仍剩 %d 字节）" % (e["name"], detail, left))
				if isinstance(exc, KeyboardInterrupt):
					raise
				continue
			if os.path.exists(e["path"]):
				failed += 1
				for p in registered:
					led.mark_cleaned(p, ok=False, reason="sweep 未删净")
				log("leak", root=root, path=e["path"], bytes=e["bytes"], error="sweep 未删净")
				print("  未删净：%s" % e["name"])
				continue
			freed += e["bytes"]
			for p in registered:
				led.mark_cleaned(p, ok=True)
			log(
				"swept",
				root=root,
				path=e["path"],
				bytes=e["bytes"],
				files=len(files),
				task=task["task_id"],
				grant=again["code"],
			)
			print("  已删 %s（%s，%d 个文件）" % (e["name"], again["code"], len(files)))

		print("\n已删 %d 个，回收 %s；失败 %d 个。" % (len(ok) - failed, _mb(freed), failed))
		return EXIT_DELETE_FAILED if failed else EXIT_OK


def main():
	ap = argparse.ArgumentParser(description="扫 loom22 任务目录（删除前必须拿到账本授权）")
	ap.add_argument("--root", default=None, help="默认 $LOOM_TMP_ROOT 或系统临时目录下的 loom22-tasks")
	ap.add_argument("--hours", type=float, default=24.0, help="ORPHAN 目录的冷却小时数（不是唯一判据）")
	ap.add_argument("--apply", action="store_true", help="真的删；不加只报告")
	ap.add_argument("--allow-orphan", action="store_true", help="允许删 ORPHAN 目录（默认只报告）")
	ap.add_argument("--manifest", default=None, help="账本目录，默认 $LOOM_MANIFEST_DIR")
	ap.add_argument("--ended-grace", type=float, default=ENDED_GRACE, help="ENDED 目录的冷却秒数")
	args = ap.parse_args()
	if mf is not None and args.manifest:
		os.environ["LOOM_MANIFEST_DIR"] = os.path.abspath(args.manifest)

	root = os.path.abspath(args.root) if args.root else tmp_root()
	if not os.path.isdir(root):
		print(f"根目录不存在：{root}")
		return EXIT_OK
	return run(args, root)


if __name__ == "__main__":
	raise SystemExit(main())
