# -*- coding: utf-8 -*-
"""任务级文件资产账本（文件卫生第二期 A）。

要答的问题不是「整台机器上有多少文件」，而是：

- 一次实验产生了多少文件、多大？
- 哪些是正式成果，哪些只是中间产物？
- 哪些没被清掉、哪个任务占得最多？

三条硬规则（对应第二期的设计裁决）：

1. **归属来自登记，不来自扫描。** `register_file` 在文件产生的那一刻被调用；
   账本里的 `created_at` 是**登记时间**，不是 mtime，也不是 ctime。
   `verify()` 里的目录遍历只用来核对「账本与磁盘是否一致」，不产生归属判断。
   上一轮 `loom22-*` 的误判就是拿「目录长得像」当证据，这里不再重复。

2. **同一路径只有一个资产。** `asset_id = sha1(规范化绝对路径)[:16]` 是纯函数，
   所以并发进程、重跑、重复登记都会落到同一条记录上，总量天然不会重复计入。
   移交（临时 → 正式成果）用 `retain()`：`asset_id` 会随路径变，但 `asset.move`
   把新旧 id 连成一条链，统计按「逻辑资产」算，责任链不断。

3. **账本自己也受管。** 事件流超过字节阈值就 `compact()` 成状态快照，旧事件进
   `archive/`，归档只留最近 3 份；账本目录本身不进账本。

生命周期：

    CREATED ──► ACTIVE ──► CLEANED
                       ├──► RETAINED   正式成果（移交后原记录保留）
                       ├──► FAILED     清理失败，必须留痕
                       └──► MISSING    账本说有、盘上没有

用法：

    import loom_manifest as mf
    mf.begin_task(workdir=dir)                    # 任务开始
    mf.register_file(db, task_id=..., file_class="db", retention="delete")
    mf.register_dir(dir)                          # 目录内已有文件一次性登记
    mf.retain(src, dst, file_class="report")      # 临时 → 正式成果
    mf.mark_cleaned(path, ok=True)                # 清理结果

    python bench-22/loom_manifest.py summary
    python bench-22/loom_manifest.py verify --apply
    python bench-22/loom_manifest.py compact --max-bytes 8000000

本文件**刻意不 import `loom_system`**（与 `tmp-sweep.py` 同一理由）：账本是基础设施，
不该因为拿几个常量把官方 harness 拖进来。所有对外函数都吞异常——记账失败绝不允许
把一次跑批带走（宁可少一条记录，也不能少一次读数）。
"""

import argparse
import atexit
import contextlib
import datetime
import hashlib
import json
import os
import random
import sys
import threading
import time
import uuid

VERSION = 1

# 事件流超过这个大小就压缩。20k 条 / 8 MB 大约是「几万道题的量级」，一天一压足够。
DEFAULT_COMPACT_BYTES = 8 * 1024 * 1024
DEFAULT_KEEP_ARCHIVES = 3
LOCK_TIMEOUT = 15.0

# 与 `loom_system.py` / `tmp-sweep.py` 保持一致的约定。
TASK_MARKER = ".loom-task.json"
TASK_OWNER = "dsh-memory-loom/bench-22"

STATUS_LIVE = ("CREATED", "ACTIVE", "RETAINED", "MISSING")
STATUS_DEAD = ("CLEANED", "FAILED")


# ── 基础 ──────────────────────────────────────────────────────────────────────


def default_root():
	"""账本落点：`%LOCALAPPDATA%\\loom-manifest`（非 Windows 用 `~/.loom-manifest`）。

	不放 Temp：Temp 会被系统和清理工具收走，资产账本要跨会话留下来。
	不放仓库：仓库根只放源码。
	不放 `.workbuddy`：那是 WorkBuddy 自己的目录，第二期不扩大管辖范围。
	"""
	env = os.environ.get("LOOM_MANIFEST_DIR")
	if env:
		return os.path.abspath(env)
	base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), ".local", "share")
	return os.path.abspath(os.path.join(base, "loom-manifest"))


def _now():
	return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def _stamp():
	return datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def _boot_id():
	"""开机标识。用来分开「pid 还在」与「重启后 pid 被复用」。"""
	if sys.platform == "win32":
		import ctypes

		ticks = ctypes.windll.kernel32.GetTickCount64()
		return "win-%d" % int(time.time() - ticks / 1000.0)
	try:
		with open("/proc/sys/kernel/random/boot_id", encoding="utf-8") as f:
			return f.read().strip()
	except OSError:
		return "unknown"


def _pid_alive(pid):
	if not pid or pid <= 0:
		return False
	if sys.platform == "win32":
		import ctypes

		PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
		STILL_ACTIVE = 259
		kernel32 = ctypes.windll.kernel32
		handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
		if not handle:
			return False
		try:
			code = ctypes.c_ulong()
			if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
				return False
			return code.value == STILL_ACTIVE
		finally:
			kernel32.CloseHandle(handle)
	try:
		os.kill(int(pid), 0)
		return True
	except OSError:
		return False


def _norm(path):
	return os.path.normcase(os.path.abspath(path))


def asset_id_of(path):
	"""纯函数：同一路径在任何进程、任何时刻都算出同一个 id。"""
	return hashlib.sha1(_norm(path).encode("utf-8")).hexdigest()[:16]


def _fs_created(path):
	"""文件系统记录的时间，**只作参考**，不参与归属与判龄。"""
	try:
		st = os.stat(path)
	except OSError:
		return None, "missing"
	if getattr(st, "st_birthtime", None):
		return st.st_birthtime, "fs:birthtime"
	if sys.platform == "win32":
		return st.st_ctime, "fs:ctime"
	return st.st_mtime, "fs:mtime-unreliable"


def guess_class(path):
	"""兜底分类。显式传入的 `file_class` 永远优先——这里只是不让字段空着。"""
	name = os.path.basename(path).lower()
	full = path.replace("\\", "/").lower()
	ext = os.path.splitext(name)[1]
	if name == TASK_MARKER:
		return "cache"
	if "/backups/" in full or "/backup/" in full or "snapshot" in full or "snap-" in name or ext == ".bak":
		return "checkpoint"
	if ext in (".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm"):
		return "db"
	if ext in (".log",):
		return "log"
	if ext in (".md", ".html", ".pdf", ".docx", ".pptx", ".xlsx", ".csv", ".tsv"):
		return "report"
	if ext in (".json", ".jsonl"):
		return "temp"
	return "other"


# ── 锁 ────────────────────────────────────────────────────────────────────────

try:
	import msvcrt
except ImportError:  # POSIX
	msvcrt = None
	import fcntl

_thread_lock = threading.Lock()


@contextlib.contextmanager
def _locked(root, timeout=LOCK_TIMEOUT):
	"""跨进程写锁。`msvcrt.locking` / `flock` 都不支持同进程重入，所以先拿线程锁。"""
	os.makedirs(root, exist_ok=True)
	path = os.path.join(root, ".manifest.lock")
	with _thread_lock:
		fd = os.open(path, os.O_CREAT | os.O_RDWR)
		try:
			deadline = time.monotonic() + timeout
			while True:
				os.lseek(fd, 0, os.SEEK_SET)
				try:
					if msvcrt:
						msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
					else:
						fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
					break
				except OSError:
					if time.monotonic() >= deadline:
						raise TimeoutError("等待账本锁超过 %.0fs：%s" % (timeout, path))
					time.sleep(0.005 + random.random() * 0.02)
			try:
				yield
			finally:
				os.lseek(fd, 0, os.SEEK_SET)
				try:
					if msvcrt:
						msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
					else:
						fcntl.flock(fd, fcntl.LOCK_UN)
				except OSError:
					pass
		finally:
			os.close(fd)


# ── 账本 ──────────────────────────────────────────────────────────────────────


class Ledger:
	def __init__(self, root=None):
		self.root = os.path.abspath(root or default_root())
		self.events_path = os.path.join(self.root, "manifest.jsonl")
		self.state_path = os.path.join(self.root, "state.json")
		self.archive_dir = os.path.join(self.root, "archive")

	# ---------------------------------------------------------------- 写

	def append(self, payload):
		"""补一条事件。返回 True/False（失败不抛，但会往 stderr 说一句）。"""
		try:
			with _locked(self.root):
				self._append(payload)
			return True
		except Exception as exc:  # noqa: BLE001
			print("[manifest] 记账失败（已忽略）：%s" % exc, file=sys.stderr)
			return False

	def _append(self, payload):
		row = {"v": VERSION, "seq": uuid.uuid4().hex[:12], "at": _now()}
		row.update(payload)
		line = json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n"
		os.makedirs(self.root, exist_ok=True)
		fd = os.open(self.events_path, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o644)
		try:
			os.write(fd, line.encode("utf-8"))
		finally:
			os.close(fd)

	def begin_task(self, task_id=None, owner=None, workdir=None, argv=None, meta=None):
		tid = task_id or default_task_id()
		self.append(
			{
				"event": "task.begin",
				"task_id": tid,
				"owner": owner or _default_owner(),
				"pid": os.getpid(),
				"boot": _boot_id(),
				"workdir": os.path.abspath(workdir) if workdir else None,
				"argv": list(argv if argv is not None else sys.argv[:2]),
				"meta": meta or {},
			}
		)
		return tid

	def end_task(self, task_id=None, status="completed", note=None):
		tid = task_id or default_task_id()
		self.append({"event": "task.end", "task_id": tid, "status": status, "note": note})
		return tid

	def owns_path(self, path):
		"""账本自己的目录永远不进账本——否则「登记 → 账本变大 → 再登记」会自指膨胀。"""
		norm = _norm(path)
		root = _norm(self.root)
		return norm == root or norm.startswith(root + os.sep)

	def register_file(self, path, task_id=None, file_class=None, owner=None, retention=None, note=None):
		"""登记一个**已经存在**的文件。同一个文件登记几次都只算一份。"""
		path = os.path.abspath(path)
		if self.owns_path(path):
			return None
		try:
			size = os.path.getsize(path)
		except OSError as exc:
			# 登记一个不存在的文件是调用方的错，不写假数据；只留一条 MISSING。
			self.append(
				{
					"event": "asset.state",
					"asset_id": asset_id_of(path),
					"file_path": path,
					"status": "MISSING",
					"reason": "register 时文件不存在：%s" % exc,
				}
			)
			return None
		created, src = _fs_created(path)
		payload = {
			"event": "asset",
			"asset_id": asset_id_of(path),
			"task_id": task_id or default_task_id(),
			"file_path": path,
			"file_class": file_class or guess_class(path),
			"created_at": _now(),
			"size_bytes": size,
			"owner": owner or _default_owner(),
			"retention": retention or "delete",
			# 声明「保留」就是正式成果，一登记就是 RETAINED；其余进 CREATED。
			"status": "RETAINED" if retention == "keep" else "CREATED",
			"fs_created_at": (
				datetime.datetime.fromtimestamp(created).astimezone().isoformat(timespec="seconds") if created else None
			),
			"created_src": src,
		}
		if note:
			payload["note"] = note
		self.append(payload)
		return payload["asset_id"]

	def register_dir(self, path, task_id=None, owner=None, retention=None, skip=()):
		"""遍历一个**本任务声明的**目录，把里面的文件逐个登记。

		这不是「靠扫描推断归属」：目录归属在 `begin_task(workdir=...)` 或调用方
		声明时就已经确定，这里只是把目录内容物清点出来。`skip` 用于排除账本自己。
		"""
		path = os.path.abspath(path)
		if not os.path.isdir(path) or self.owns_path(path):
			return []
		skip_abs = {_norm(p) for p in skip}
		out = []
		for root, dirs, files in os.walk(path):
			dirs[:] = [d for d in dirs if _norm(os.path.join(root, d)) not in skip_abs]
			for name in sorted(files):
				full = os.path.join(root, name)
				if _norm(full) in skip_abs:
					continue
				aid = self.register_file(full, task_id=task_id, owner=owner, retention=retention)
				if aid:
					out.append(full)
		return out

	def mark_state(self, path, status, reason=None, task_id=None):
		self.append(
			{
				"event": "asset.state",
				"asset_id": asset_id_of(path),
				"file_path": os.path.abspath(path),
				"task_id": task_id or default_task_id(),
				"status": status,
				"reason": reason,
			}
		)

	def mark_cleaned(self, path, ok=True, reason=None):
		self.mark_state(path, "CLEANED" if ok else "FAILED", reason)

	def retain(self, src, dst, task_id=None, file_class=None, owner=None, move=True, note=None):
		"""临时文件 → 正式成果。

		`move=True` 真的把文件搬过去（跨盘自动退化成 copy+unlink）；`False` 只登记
		「这份临时文件的内容已经成为 dst」，适用于内容已由调用方写好。
		"""
		src = os.path.abspath(src)
		dst = os.path.abspath(dst)
		os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
		if move and os.path.exists(src):
			try:
				os.replace(src, dst)
			except OSError:
				import shutil

				shutil.copy2(src, dst)
				try:
					os.unlink(src)
				except OSError:
					pass
		if not os.path.exists(dst):
			raise FileNotFoundError(dst)
		tid = task_id or default_task_id()
		who = owner or _default_owner()
		size = os.path.getsize(dst)
		payload = {
			"event": "asset.move",
			"from_id": asset_id_of(src),
			"to_id": asset_id_of(dst),
			"src": src,
			"dst": dst,
			"task_id": tid,
			"owner": who,
			"file_class": file_class or guess_class(dst),
			"size_bytes": size,
			"retention": "keep",
			"status": "RETAINED",
			"at_done": _now(),
		}
		if note:
			payload["note"] = note
		# 先记移出（原路径 CLEANED），再记移入；顺序反了会有一瞬两个活资产。
		self.append(
			{
				"event": "asset.state",
				"asset_id": asset_id_of(src),
				"file_path": src,
				"status": "CLEANED",
				"reason": "moved → %s" % dst,
				"task_id": tid,
			}
		)
		self.append(payload)
		return asset_id_of(dst)

	# ---------------------------------------------------------------- 读

	def _read_events(self):
		if not os.path.exists(self.events_path):
			return
		with open(self.events_path, encoding="utf-8") as f:
			for line in f:
				line = line.strip()
				if not line:
					continue
				try:
					yield json.loads(line)
				except json.JSONDecodeError:
					# 坏行绝不静默吞掉：并发验收就是靠它发现「写被截断」。
					yield {"event": "_bad_line", "raw": line[:200]}

	def replay(self):
		"""状态 = `state.json`（若有）+ 事件流。归档文件已被快照吸收，不重放。"""
		state = {"tasks": {}, "assets": {}, "alias": {}, "_bad_lines": [], "_seq": 0}
		if os.path.exists(self.state_path):
			try:
				with open(self.state_path, encoding="utf-8") as f:
					state = json.load(f)
				state.setdefault("alias", {})
				state.setdefault("_bad_lines", [])
				state.setdefault("_seq", 0)
			except Exception:  # noqa: BLE001 - 快照坏了就退回全量事件
				pass
		for ev in self._read_events():
			_apply(state, ev)
		return state

	# ---------------------------------------------------------------- 自身维护

	def size_bytes(self):
		total = 0
		for root, _dirs, files in os.walk(self.root):
			for name in files:
				try:
					total += os.path.getsize(os.path.join(root, name))
				except OSError:
					pass
		return total

	def maybe_compact(self, max_bytes=DEFAULT_COMPACT_BYTES, keep=DEFAULT_KEEP_ARCHIVES):
		try:
			if os.path.exists(self.events_path) and os.path.getsize(self.events_path) >= max_bytes:
				return self.compact(keep=keep)
		except OSError:
			pass
		return None

	def compact(self, keep=DEFAULT_KEEP_ARCHIVES, max_bytes=None):
		"""把事件流折成状态快照，旧事件归档。

		顺序是「先写快照、再挪事件」：中间崩掉时事件还在，重放一次是幂等的
		（asset/task 都是覆盖写），不会把状态算重。
		"""
		if max_bytes is not None:
			try:
				if not os.path.exists(self.events_path) or os.path.getsize(self.events_path) < max_bytes:
					return None
			except OSError:
				return None
		with _locked(self.root):
			state = {"tasks": {}, "assets": {}, "alias": {}, "_bad_lines": [], "_seq": 0}
			if os.path.exists(self.state_path):
				try:
					with open(self.state_path, encoding="utf-8") as f:
						state = json.load(f)
					state.setdefault("alias", {})
					state.setdefault("_bad_lines", [])
				except Exception:  # noqa: BLE001
					pass
			for ev in self._read_events():
				_apply(state, ev)

			tmp = self.state_path + ".tmp"
			with open(tmp, "w", encoding="utf-8") as f:
				json.dump(state, f, ensure_ascii=False, indent=1, sort_keys=True)
			os.replace(tmp, self.state_path)

			moved = None
			if os.path.exists(self.events_path) and os.path.getsize(self.events_path) > 0:
				os.makedirs(self.archive_dir, exist_ok=True)
				moved = os.path.join(self.archive_dir, "manifest-%s.jsonl" % _stamp())
				n = 1
				while os.path.exists(moved):
					moved = os.path.join(self.archive_dir, "manifest-%s-%02d.jsonl" % (_stamp(), n))
					n += 1
				os.replace(self.events_path, moved)

			pruned = 0
			archives = sorted(
				os.path.join(self.archive_dir, name) for name in os.listdir(self.archive_dir) if name.startswith("manifest-")
			) if os.path.isdir(self.archive_dir) else []
			for old in archives[: max(0, len(archives) - keep)]:
				try:
					os.unlink(old)
					pruned += 1
				except OSError:
					pass

			self._append(
				{
					"event": "ledger.compact",
					"tasks": len(state["tasks"]),
					"assets": len(state["assets"]),
					"archive": moved,
					"archives_kept": min(len(archives), keep),
					"archives_pruned": pruned,
				}
			)
		return {"archive": moved, "archives": len(archives) - pruned, "pruned": pruned, "assets": len(state["assets"])}

	def gc(self, apply=False):
		"""账本自身的保留策略：归档只留 N 份，超出的删掉（默认只报告）。"""
		if not os.path.isdir(self.archive_dir):
			return {"archives": 0, "extra": 0, "bytes": 0}
		# 按文件名排序，不读 mtime：归档名带时间戳，够用；账本自己也不该拿 mtime 当依据。
		items = sorted(
			os.path.join(self.archive_dir, n) for n in os.listdir(self.archive_dir) if n.startswith("manifest-")
		)
		extra = items[: max(0, len(items) - DEFAULT_KEEP_ARCHIVES)]
		bytes_ = sum(os.path.getsize(p) for p in extra)
		if apply:
			for p in extra:
				try:
					os.unlink(p)
				except OSError:
					pass
		return {"archives": len(items), "extra": len(extra), "bytes": bytes_, "applied": apply}


# ── 重放 ──────────────────────────────────────────────────────────────────────


def _root_of(alias, aid):
	seen = 0
	while alias.get(aid, aid) != aid and seen < 64:
		aid = alias[aid]
		seen += 1
	return aid


def _apply(state, ev):
	state["_seq"] = state.get("_seq", 0) + 1
	kind = ev.get("event")
	if kind == "_bad_line":
		state["_bad_lines"].append(ev.get("raw"))
		return
	if kind == "task.begin":
		t = state["tasks"].setdefault(ev["task_id"], {"task_id": ev["task_id"], "workdirs": [], "begins": 0})
		t["begins"] += 1
		t.setdefault("owner", ev.get("owner"))
		t.setdefault("pid", ev.get("pid"))
		t.setdefault("boot", ev.get("boot"))
		t.setdefault("started_at", ev.get("at"))
		t.setdefault("argv", ev.get("argv"))
		t["last_begin_at"] = ev.get("at")
		if ev.get("workdir") and ev["workdir"] not in t["workdirs"]:
			t["workdirs"].append(ev["workdir"])
		t["status"] = "RUNNING"
		return
	if kind == "task.end":
		t = state["tasks"].setdefault(ev["task_id"], {"task_id": ev["task_id"], "workdirs": [], "begins": 0})
		t["status"] = "ENDED"
		t["end_status"] = ev.get("status")
		t["ended_at"] = ev.get("at")
		return
	if kind == "asset":
		aid = ev["asset_id"]
		root = _root_of(state["alias"], aid)
		a = state["assets"].get(root)
		if a is None:
			a = state["assets"][root] = {
				"asset_id": root,
				"path_ids": [],
				"tasks": [],
				"moved_from": [],
				"seen": 0,
				"status": "CREATED",
			}
		a["seen"] += 1
		a["file_path"] = ev["file_path"]
		a["file_class"] = ev.get("file_class") or a.get("file_class")
		a["size_bytes"] = ev.get("size_bytes", a.get("size_bytes", 0))
		a["owner"] = ev.get("owner") or a.get("owner")
		a["retention"] = ev.get("retention") or a.get("retention")
		a["created_at"] = a.get("created_at") or ev.get("at")
		a["fs_created_at"] = ev.get("fs_created_at") or a.get("fs_created_at")
		a["created_src"] = ev.get("created_src") or a.get("created_src")
		a["last_seen_at"] = ev.get("at")
		incoming = ev.get("status") or "CREATED"
		if a["seen"] == 1:
			a["status"] = incoming
		elif incoming == "RETAINED":
			a["status"] = "RETAINED"
		elif a.get("status") in (None, "CREATED", "ACTIVE"):
			# 同一路径第二次登记 = 它活过了至少一个观察点。CLEANED/FAILED 不复活。
			a["status"] = "ACTIVE"
		tid = ev.get("task_id")
		if tid and tid not in a["tasks"]:
			a["tasks"].append(tid)
		if aid != root and aid not in a["path_ids"]:
			a["path_ids"].append(aid)
		return
	if kind == "asset.state":
		aid = ev.get("asset_id")
		root = _root_of(state["alias"], aid)
		a = state["assets"].get(root)
		if a is None:
			a = state["assets"][root] = {
				"asset_id": root,
				"path_ids": [],
				"tasks": [],
				"moved_from": [],
				"seen": 0,
				"status": "CREATED",
				"file_path": ev.get("file_path"),
				"size_bytes": 0,
			}
		a["status"] = ev.get("status") or a["status"]
		if ev.get("reason"):
			a["reason"] = ev["reason"]
		a["state_at"] = ev.get("at")
		if aid != root and aid not in a["path_ids"]:
			a["path_ids"].append(aid)
		return
	if kind == "asset.move":
		src_root = _root_of(state["alias"], ev["from_id"])
		state["alias"][ev["to_id"]] = src_root
		a = state["assets"].get(src_root)
		if a is None:
			a = state["assets"][src_root] = {
				"asset_id": src_root,
				"path_ids": [],
				"tasks": [],
				"moved_from": [],
				"seen": 1,
				"status": "RETAINED",
				"created_at": ev.get("at"),
			}
		a["file_path"] = ev["dst"]
		a["status"] = "RETAINED"
		a["retention"] = "keep"
		a["size_bytes"] = ev.get("size_bytes", a.get("size_bytes", 0))
		a["file_class"] = ev.get("file_class") or a.get("file_class")
		a["retained_by"] = ev.get("owner")
		a["retained_at"] = ev.get("at_done") or ev.get("at")
		if ev.get("src") not in a["moved_from"]:
			a["moved_from"].append(ev.get("src"))
		if ev["to_id"] not in a["path_ids"]:
			a["path_ids"].append(ev["to_id"])
		tid = ev.get("task_id")
		if tid and tid not in a["tasks"]:
			a["tasks"].append(tid)
		return


def resolve(state):
	"""加上运行态判断：没写 `task.end` 的任务，进程还活着就算 RUNNING，否则 ORPHAN。"""
	tasks = []
	for t in state["tasks"].values():
		t = dict(t)
		if t.get("status") == "ENDED":
			pass
		elif t.get("boot") and t["boot"] != _boot_id():
			t["status"] = "ORPHAN"
			t["why"] = "上次开机遗留"
		elif t.get("pid") and _pid_alive(t["pid"]):
			t["status"] = "RUNNING"
		else:
			t["status"] = "ORPHAN"
			t["why"] = "进程已不在，且没有 task.end"
		tasks.append(t)
	assets = sorted(state["assets"].values(), key=lambda a: a.get("created_at") or "")
	return tasks, assets


def totals(assets):
	live = [a for a in assets if a.get("status") in STATUS_LIVE]
	dead = [a for a in assets if a.get("status") in STATUS_DEAD]
	failed = [a for a in assets if a.get("status") == "FAILED"]
	return {
		"assets": len(assets),
		"live": len(live),
		"live_bytes": sum(int(a.get("size_bytes") or 0) for a in live),
		"dead": len(dead),
		"dead_bytes": sum(int(a.get("size_bytes") or 0) for a in dead),
		"failed": len(failed),
		"failed_bytes": sum(int(a.get("size_bytes") or 0) for a in failed),
	}


# ── 进程级便捷入口（`loom_system.py` 用这几个） ──────────────────────────────

_PROCESS_TASK = "run-%s-%d" % (datetime.datetime.now().strftime("%Y%m%d-%H%M%S"), os.getpid())
_OPEN_TASKS = set()
_DEFAULT_LEDGER = None


def ledger(root=None):
	global _DEFAULT_LEDGER
	if root or _DEFAULT_LEDGER is None:
		_DEFAULT_LEDGER = Ledger(root or default_root())
	return _DEFAULT_LEDGER


def _default_owner():
	try:
		base = os.path.basename(sys.argv[0] or "")
	except Exception:  # noqa: BLE001
		base = ""
	return base or TASK_OWNER


def default_task_id():
	return os.environ.get("LOOM_TASK_ID") or _PROCESS_TASK


def begin_task(task_id=None, owner=None, workdir=None, meta=None, root=None):
	"""幂等：同一进程对同一 task_id 只写一次 `task.begin`。"""
	tid = task_id or default_task_id()
	if tid in _OPEN_TASKS:
		if workdir:
			# 后续工作目录也要登记上来，否则统计里只有一个目录。
			ledger(root).append({"event": "task.begin", "task_id": tid, "workdir": os.path.abspath(workdir), "owner": owner or _default_owner(), "pid": os.getpid(), "boot": _boot_id(), "argv": sys.argv[:2], "meta": meta or {}, "note": "extra-workdir"})
		return tid
	_OPEN_TASKS.add(tid)
	ledger(root).begin_task(task_id=tid, owner=owner, workdir=workdir, meta=meta)
	return tid


def end_task(task_id=None, status="completed", root=None):
	tid = task_id or default_task_id()
	if tid not in _OPEN_TASKS:
		# 没在本进程 begin 过就不写 end：否则账本里会多出一堆只有 end 的空任务，
		# 「上次跑了几次」从此不可数。
		return tid
	ledger(root).end_task(task_id=tid, status=status)
	_OPEN_TASKS.discard(tid)


def register_file(path, **kw):
	return ledger(kw.pop("root", None)).register_file(path, **kw)


def register_dir(path, **kw):
	return ledger(kw.pop("root", None)).register_dir(path, **kw)


def retain(src, dst, **kw):
	return ledger(kw.pop("root", None)).retain(src, dst, **kw)


def mark_cleaned(path, ok=True, reason=None, root=None):
	ledger(root).mark_cleaned(path, ok=ok, reason=reason)


def _atexit_end():
	for tid in list(_OPEN_TASKS):
		try:
			end_task(task_id=tid)
		except Exception:  # noqa: BLE001
			pass


atexit.register(_atexit_end)


# ── 命令行 ────────────────────────────────────────────────────────────────────


def _fmt_bytes(n):
	n = float(n or 0)
	for unit in ("B", "KB", "MB", "GB", "TB"):
		if n < 1024 or unit == "TB":
			return ("%.1f %s" % (n, unit)) if unit != "B" else ("%d B" % n)
		n /= 1024


def _cmd_summary(args):
	led = Ledger(args.root)
	state = led.replay()
	tasks, assets = resolve(state)
	by_task = {}
	for a in assets:
		for tid in a.get("tasks") or ["(未登记任务)"]:
			b = by_task.setdefault(tid, {"n": 0, "live": 0, "live_bytes": 0, "failed": 0})
			b["n"] += 1
			if a.get("status") in STATUS_LIVE:
				b["live"] += 1
				b["live_bytes"] += int(a.get("size_bytes") or 0)
			if a.get("status") == "FAILED":
				b["failed"] += 1
	t = totals(assets)
	print("账本 %s" % led.root)
	print("事件 %d 条（坏行 %d） 快照 %s" % (state.get("_seq", 0), len(state.get("_bad_lines") or []), "有" if os.path.exists(led.state_path) else "无"))
	print("任务 %d 个 / 资产 %d 个：存活 %d（%s），已清 %d，清理失败 %d" % (len(tasks), t["assets"], t["live"], _fmt_bytes(t["live_bytes"]), t["dead"], t["failed"]))
	if args.task:
		tasks = [x for x in tasks if x["task_id"] == args.task]
		assets = [a for a in assets if args.task in (a.get("tasks") or [])]
		print("\n任务 %s：%d 个资产" % (args.task, len(assets)))
	rows = [(t["task_id"], t.get("status")) for t in tasks]
	# 扫尾工具登记的文件只有 `task_id`、没有 `task.begin`（那个进程已经死了），
	# 也要列出来，否则「谁占的」会凭空少一块。
	for tid in by_task:
		if tid not in {r[0] for r in rows}:
			rows.append((tid, "(无 task.begin)"))
	for tid, status in sorted(rows):
		b = by_task.get(tid, {"n": 0, "live": 0, "live_bytes": 0, "failed": 0})
		print(
			"  %-38s %-14s 文件 %3d  存活 %3d（%9s）%s"
			% (
				tid,
				status,
				b["n"],
				b["live"],
				_fmt_bytes(b["live_bytes"]),
				"  失败 %d" % b["failed"] if b["failed"] else "",
			)
		)
	if args.assets:
		print("")
		for a in assets:
			print("  %-10s %-9s %10s %s" % (a.get("file_class"), a.get("status"), _fmt_bytes(a.get("size_bytes")), a.get("file_path")))
	return 0


def _cmd_verify(args):
	"""核对账本与磁盘。只报告，`--apply` 才把差异写回账本。"""
	led = Ledger(args.root)
	state = led.replay()
	_tasks, assets = resolve(state)
	live = [a for a in assets if a.get("status") in STATUS_LIVE]
	missing = [a for a in live if not os.path.exists(a.get("file_path") or "")]
	ghost = []
	known = {_norm(a["file_path"]) for a in live if a.get("file_path")}
	declared_dirs = set()
	for t in _tasks:
		for d in t.get("workdirs") or []:
			declared_dirs.add(_norm(d))
	if args.dirs:
		for d in declared_dirs:
			if not os.path.isdir(d):
				continue
			for root, _dirs, files in os.walk(d):
				for name in files:
					full = _norm(os.path.join(root, name))
					if full not in known:
						ghost.append(os.path.join(root, name))
	print("存活资产 %d 个，账本说有但盘上没有：%d" % (len(live), len(missing)))
	for a in missing[:20]:
		print("  - %s（%s）" % (a["file_path"], a.get("status")))
	if args.dirs:
		print("声明目录里、账本没有记的文件：%d" % len(ghost))
		for p in ghost[:20]:
			print("  + %s" % p)
	if args.apply:
		for a in missing:
			led.mark_state(a["file_path"], "MISSING", reason="verify：盘上不存在")
		print("已写回 %d 条 MISSING" % len(missing))
	else:
		print("只报告，未写回。要写回加 --apply。")
	return 0


def _cmd_compact(args):
	led = Ledger(args.root)
	res = led.compact(keep=args.keep, max_bytes=None if args.force else args.max_bytes)
	if not res:
		print("未达阈值（%d 字节），未压缩。加 --force 强制。" % args.max_bytes)
		return 0
	print("已压缩：资产 %d 条，归档 %s，保留 %d 份，清掉 %d 份" % (res["assets"], res["archive"], res["archives"], res["pruned"]))
	return 0


def _cmd_gc(args):
	res = Ledger(args.root).gc(apply=args.apply)
	print("归档 %d 份，超出保留 %d 份（%s）%s" % (res["archives"], res["extra"], _fmt_bytes(res["bytes"]), "，已删" if args.apply else "，只报告"))
	return 0


def main(argv=None):
	ap = argparse.ArgumentParser(description="任务级文件资产账本")
	ap.add_argument("--root", default=None, help="账本目录，默认 $LOOM_MANIFEST_DIR 或 %%LOCALAPPDATA%%\\loom-manifest")
	sub = ap.add_subparsers(dest="cmd", required=True)

	p = sub.add_parser("summary", help="按任务汇总")
	p.add_argument("--task", default=None)
	p.add_argument("--assets", action="store_true", help="列出每个资产")
	p.set_defaults(func=_cmd_summary)

	p = sub.add_parser("verify", help="核对账本与磁盘")
	p.add_argument("--dirs", action="store_true", help="同时核对声明的任务目录里有没有未登记文件")
	p.add_argument("--apply", action="store_true")
	p.set_defaults(func=_cmd_verify)

	p = sub.add_parser("compact", help="事件流折成快照")
	p.add_argument("--max-bytes", type=int, default=DEFAULT_COMPACT_BYTES)
	p.add_argument("--keep", type=int, default=DEFAULT_KEEP_ARCHIVES)
	p.add_argument("--force", action="store_true")
	p.set_defaults(func=_cmd_compact)

	p = sub.add_parser("gc", help="清多余归档")
	p.add_argument("--apply", action="store_true")
	p.set_defaults(func=_cmd_gc)

	args = ap.parse_args(argv)
	return args.func(args)


if __name__ == "__main__":
	raise SystemExit(main())
