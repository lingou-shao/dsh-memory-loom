# -*- coding: utf-8 -*-
"""Benchmark 2.2 的参赛适配器：把 dsh-memory-loom 接到官方 harness 上。

官方只要两个函数（`ingest` / `retrieve`，自然用记忆榜再加 `mark` / `rewind`），
我们这边多一层：产品是 Node，这里用常驻子进程 + 行协议调它（`loom-bridge.mjs`）。

    from bench22.systems import System, Retrieval
    class LoomSystem(System):  # 本文件

## 记忆文本是怎么拼的

按产品在 dsh 里真实的注入顺序取三段：

1. `memoryBlock(sid)`——常驻注入块（人物卡、偏好区、到期提醒、边界、指针）；
2. `memory_search`——按问句检索到的行（事实 / 事件 / 偏好 / 指针对）；
3. 前两条指针的 `memory_expand`——原话正文。

这和 `bench-hmb/surface-21.mjs` 取的是同一组面，那个脚本已经对着 2.1 的
`runner.py` 逐条对过接口，所以这里的口径和它一致：只读到截止轮、时钟拨到题目的
`now`、`used_turns` 回库查 `turn` 列而不是拿 `#L` 行号冒充轮次。

## 回退

见 `loom-bridge.mjs` 顶部：用整库快照，不做增量删除。`mark()` 对外的 token 是
**已灌轮数**（幂等），因为 `natural.py` 会在 `rewind` 之后断言
`system.mark() == tok`。
"""

import atexit
import datetime
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback

from bench22.systems import Retrieval, System

# 任务级文件资产账本（第二期 A）。**记账失败绝不允许带走一次跑批**，所以这里
# 只做一次尝试导入，拿不到就整体降级为 None，全部入口在下面都带了 try。
try:
	import loom_manifest as _mf
except Exception:  # noqa: BLE001
	_mf = None
	print("[loom] 任务级账本不可用（loom_manifest 导入失败），本次不记账", file=sys.stderr)

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.environ.get("LOOM_BRIDGE", os.path.join(HERE, "loom-bridge.mjs"))
NODE = os.environ.get("LOOM_NODE", "node")
SEARCH_LIMIT = int(os.environ.get("LOOM_SEARCH_LIMIT", "10"))
EXPANDS = int(os.environ.get("LOOM_EXPANDS", "2"))
# 事件的正文可以长到六七千字，而检索把哪两条顶到前面会随库的物理状态变（`VACUUM INTO`
# 过后 bm25 的 rowid 变了）——2026-11-12 自然榜踩到：同一道题，第一次取面 2.1k 字，
# rewind 之后再取面 14.9k 字，多出来的 13k 全在两个展开里。
#
# 处理办法是**保留检索给的顺序**（那是产品真实会端出来的东西，换顺序等于换机制），
# 只给正文加一个字数额度；额度按榜设，不搞一刀切：
#
# - 两个考试榜：**不截**（`LOOM_EXPAND_CHARS=0`）。它们的成本项本来就已经封顶
#   （比值 0.79 / 0.23，离 0.25 的下限只差长榜那一点点），截断只掉覆盖不掉成本。
#   实测截到 600 字，「证据全中」从 83→78、32→24，白亏 13 题。
# - 自然用记忆榜：**截**。它的比值卡在 0.13 与 0.42 两个档位之间——0.42 意味着
#   成本项从 +6 掉到 +3.5，一分钱一分货地扣分。
EXPAND_CHARS = int(os.environ.get("LOOM_EXPAND_CHARS", "1200"))
# 关掉「检索行的来源轮也算进 used_turns」这条路，只给 A/B 用（默认开）。
# 关掉时回到 0.2.78 的口径：`used_turns` 只认 `#L` 区间与常驻块回查。
REF_TURNS = os.environ.get("LOOM_REF_TURNS", "1") != "0"
# 产品配置的覆盖项，JSON，例如 `LOOM_CONFIG='{"retrieval":{"tailBeyond":true}}'`。
#
# 只为了让「同一个二进制的两个旋钮位置」能在同批里跑：`ctx-only.py` 走的是官方
# `run_persona`，它按 `REGISTRY` 造系统，没有地方传 config。缺省空 = 产品默认，
# 四套读数一个字节都不变。
CONFIG_OVERRIDE = json.loads(os.environ.get("LOOM_CONFIG") or "{}")
REF_RANK = {"L": 0, "F": 1, "P": 1, "E": 2}
# 关桥时等它自己退出的上限（秒）。超过就 kill，kill 之后还要**再 wait 一次**。
# 提成模块常量而不是写在 `close()` 里：这数字是「关得干不干净」的唯一旋钮，
# 回归测试要能在不白等 10 秒的前提下覆盖「超时 → kill → 回收」这条路径。
CLOSE_WAIT = float(os.environ.get("LOOM_CLOSE_WAIT", "10"))

# ── 任务级临时目录：自己建、自己清、清不掉要留账 ──────────────────────────────
#
# 2026-11-11..16 六天里，`tempfile.mkdtemp(prefix="loom22-")` 在
# %LOCALAPPDATA%\Temp 留下 **215 个目录、72 GB**，直到 C 盘只剩 7%。建得没错，
# 错在没有人负责删。
#
# 现在：固定根 + 每任务一个子目录 + 目录里放一个标记文件。
# **标记文件是清理的唯一凭据**——没有它，`_cleanup_task_dir` 一律不动。这样即使
# 根目录被 `LOOM_TMP_ROOT` 指到别处，也不会误删别人的东西。
LOOM_TMP_ROOT = os.path.abspath(
	os.environ.get("LOOM_TMP_ROOT") or os.path.join(tempfile.gettempdir(), "loom22-tasks")
)
# 调试现场：`LOOM_TMP_KEEP=1` 跑完不清（默认清）。
LOOM_TMP_KEEP = os.environ.get("LOOM_TMP_KEEP", "") not in ("", "0")
# bench 侧的备份保留份数。产品默认 7；这里时钟是模拟的，一次 392 题跑批会把库从
# 几十 MB 推到几百 MB，7 份全量副本就是 1 GB 以上。2 份够留事故现场，不为回滚历史。
# 仍然可以被 `LOOM_CONFIG` / `config` 覆盖。
LOOM_BACKUP_KEEP = int(os.environ.get("LOOM_BACKUP_KEEP", "2"))
TASK_MARKER = ".loom-task.json"
_TASK_OWNER = "dsh-memory-loom/bench-22"


def _log_tmp(event, **fields):
	"""任务目录的账本。记账本身失败不许影响跑批。"""
	row = {"event": event, "at": datetime.datetime.now().isoformat(timespec="seconds")}
	row.update(fields)
	try:
		os.makedirs(LOOM_TMP_ROOT, exist_ok=True)
		with open(os.path.join(LOOM_TMP_ROOT, "ledger.jsonl"), "a", encoding="utf-8") as f:
			f.write(json.dumps(row, ensure_ascii=False) + "\n")
	except Exception:  # noqa: BLE001
		pass


# ── 诊断通道：独立于 manifest 与 tmp 台账 ────────────────────────────────────
#
# 2026-11-20 的四轮长跑批都是 rc=0、目录还在、台账只有 `created`。这个组合
# 既可能是「清理函数没被调用」，也可能是「调用了但中间抛异常」——而两种可能
# 的全部分支都被 `except: pass` 与 `ignore_errors=True` 吃掉了，现场是黑的。
#
# 所以这条通道刻意**不走任何账本**：`LOOM_DIAG=<file>` 追加到独立文件，
# `LOOM_DIAG=stderr` 直接打 err。不设就什么都不做。诊断自己失败时只往
# stderr 喊一声，绝不抛给调用方——它还坐在 atexit 里。
LOOM_DIAG = os.environ.get("LOOM_DIAG", "")
_DIAG_LOCK = threading.Lock()


def _diag(event, **fields):
	if not LOOM_DIAG:
		return
	row = {"at": datetime.datetime.now().isoformat(timespec="milliseconds"), "pid": os.getpid(), "ev": event}
	row.update(fields)
	line = json.dumps(row, ensure_ascii=False, default=str) + "\n"
	try:
		with _DIAG_LOCK:
			if LOOM_DIAG == "stderr":
				sys.stderr.write("[diag] " + line)
				sys.stderr.flush()
			else:
				parent = os.path.dirname(os.path.abspath(LOOM_DIAG))
				if parent:
					os.makedirs(parent, exist_ok=True)
				with open(LOOM_DIAG, "a", encoding="utf-8") as f:
					f.write(line)
					f.flush()
	except Exception as exc:  # noqa: BLE001 - 诊断不许影响主流程
		try:
			sys.stderr.write("[diag] 写不进去（%s: %s）：%s" % (type(exc).__name__, exc, line))
			sys.stderr.flush()
		except Exception:  # noqa: BLE001
			pass


def _dir_bytes(path):
	total = 0
	for root, _dirs, files in os.walk(path):
		for name in files:
			try:
				total += os.path.getsize(os.path.join(root, name))
			except OSError:
				pass
	return total


# ── 受支持的自动清理路径 ────────────────────────────────────────────────────
#
# 2026-11-20 定位（`26-实用模式/P0-1-长跑批清理-定位与修复.md`）：执行环境的
# safe-delete shim 会在**非系统临时目录**下，对「单次递归删除目标内 > 50 个文件」
# 直接 `raise SystemExit(1)`；系统临时目录不受这个限制。
#
# 所以「正常结束即自动清理」只在系统临时目录这一类路径上受支持。把 `LOOM_TMP_ROOT`
# 指到项目盘 / 桌面 / 外接盘时程序照跑，但清理**会**被拦（不是小概率，是必然），
# 结果记为 `leak` + 诊断 + stderr，由 `tmp-sweep` 授权回收。
#
# **不去找更强的删除方式绕过栅栏**：栅栏拦下就报失败，让授权流程处理。
_OS_TEMP_ROOT = os.path.abspath(tempfile.gettempdir())


def _under(path, root):
	try:
		a = os.path.normcase(os.path.abspath(path))
		b = os.path.normcase(os.path.abspath(root))
		return os.path.commonpath([a, b]) == b
	except ValueError:  # 不同盘符，commonpath 直接抛
		return False


TMP_ROOT_SUPPORTED = _under(LOOM_TMP_ROOT, _OS_TEMP_ROOT)


def _announce_root():
	"""只在「不受支持」时说一次，默认根下零噪声。"""
	if TMP_ROOT_SUPPORTED:
		return
	_diag("root.unsupported", root=LOOM_TMP_ROOT, os_temp=_OS_TEMP_ROOT)
	_log_tmp("root.unsupported", path=LOOM_TMP_ROOT, os_temp=_OS_TEMP_ROOT)
	try:
		sys.stderr.write(
			"[loom][tmp-root] LOOM_TMP_ROOT=%s 不在系统临时目录（%s）下。\n"
			"        这个路径上「单次删 >50 个文件」会被运行环境的 safe-delete 拦下，自动清理会失败；\n"
			"        失败会记台账 leak + 诊断，留给 tmp-sweep 授权回收。要可靠的自动清理请用默认根。\n"
			% (LOOM_TMP_ROOT, _OS_TEMP_ROOT)
		)
		sys.stderr.flush()
	except Exception:  # noqa: BLE001 - 一句提示而已
		pass


_announce_root()


# ── 账本接线：只在三个时刻说三句话（开工 / 清点 / 清理结果） ──────────────────


def _mf_begin(path):
	if _mf is None:
		return
	try:
		_mf.begin_task(workdir=path, owner=_TASK_OWNER)
	except Exception:  # noqa: BLE001
		pass


def _mf_snapshot(path):
	"""删之前把目录内容物清点进账本。返回路径列表，供清理后逐条落状态。"""
	if _mf is None:
		_diag("snapshot.skip", reason="no-manifest")
		return []
	try:
		got = _mf.register_dir(path, owner=_TASK_OWNER)
		_diag("snapshot.ok", n=len(got or []))
		return got
	except Exception as exc:  # noqa: BLE001
		_diag("snapshot.raise", error="%s: %s" % (type(exc).__name__, exc), tb=traceback.format_exc()[-800:])
		return []


def _mf_cleaned(paths, ok, reason=None):
	if _mf is None:
		_diag("cleaned.skip", reason="no-manifest")
		return
	bad = 0
	for path in paths:
		try:
			_mf.mark_cleaned(path, ok=ok, reason=reason)
		except Exception as exc:  # noqa: BLE001
			bad += 1
			_diag("cleaned.item.raise", path=path, error="%s: %s" % (type(exc).__name__, exc))
			continue
	_diag("cleaned.done", n=len(paths), ok=ok, failed=bad, reason=reason)


def _mf_finish():
	"""退出前收尾：登记本次跑批声明过的产物目录，然后结束任务。

	产物目录由跑批脚本用 `LOOM_MANIFEST_OUT` **显式声明**——不是去猜哪个目录
	「看起来像成果」，也不是扫全盘。没声明就只统计临时区。
	"""
	if _mf is None:
		_diag("finish.skip", reason="no-manifest")
		return
	out = os.environ.get("LOOM_MANIFEST_OUT")
	_diag("finish.enter", out=out, out_is_dir=bool(out and os.path.isdir(out)))
	if out and os.path.isdir(out):
		try:
			_mf.begin_task(owner=_TASK_OWNER)  # 幂等；显式 work_dir 的场景也能有归属
			_mf.register_dir(out, retention="keep", owner=_TASK_OWNER)
		except Exception as exc:  # noqa: BLE001
			_diag("finish.retain.raise", error="%s: %s" % (type(exc).__name__, exc))
	try:
		_mf.end_task(status="completed")
		_diag("finish.end.ok")
	except Exception as exc:  # noqa: BLE001
		_diag("finish.end.raise", error="%s: %s" % (type(exc).__name__, exc))


atexit.register(_mf_finish)


def _new_task_dir():
	"""在 LOOM_TMP_ROOT 下建一个带标记的任务目录，并记一笔。"""
	os.makedirs(LOOM_TMP_ROOT, exist_ok=True)
	stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
	for _ in range(8):
		path = os.path.join(LOOM_TMP_ROOT, f"task-{stamp}-{os.getpid()}-{secrets.token_hex(3)}")
		try:
			os.makedirs(path)
			break
		except FileExistsError:
			continue
	else:
		raise RuntimeError(f"无法在 {LOOM_TMP_ROOT} 下创建任务目录")
	with open(os.path.join(path, TASK_MARKER), "w", encoding="utf-8") as f:
		json.dump(
			{
				"owner": _TASK_OWNER,
				"created": datetime.datetime.now().isoformat(timespec="seconds"),
				"pid": os.getpid(),
				"argv": sys.argv[:2],
			},
			f,
			ensure_ascii=False,
		)
	_log_tmp("created", path=path, pid=os.getpid())
	_diag("taskdir.created", path=path, root=LOOM_TMP_ROOT)
	_mf_begin(path)
	return path


# 清理这一段只拦三类，**不用 `BaseException`**：
#
# - `SystemExit`：外部安全栅栏中止删除时抛的就是它（必要条件）；
# - `Exception`：普通失败；
# - `KeyboardInterrupt`：**记完再继续中断**，不吞。
#
# `GeneratorExit` 刻意不在内——它不是清理失败，出现就说明调用姿势有问题。
# 把整段收成 `BaseException` 会把 Ctrl+C 变成"清理失败、进程照常退出"，
# 那不是我们想要的语义。
CLEANUP_ERRORS = (SystemExit, Exception, KeyboardInterrupt)


def _warn_cleanup(text):
	"""清理失败要能被跑批日志直接看见。stderr 是不可靠通道之一，但比沉默好。"""
	try:
		sys.stderr.write("[loom][cleanup-failed] " + text + "\n")
		sys.stderr.flush()
	except Exception:  # noqa: BLE001
		pass


def _cleanup_failed(path, size, exc, stage):
	"""一次清理失败的三条腿：tmp 台账 + 独立诊断 + stderr。**不重抛。**

	背景：2026-11-20 四轮长跑批各留 445–579 MB，台账里只有 `created`。当时的解释
	是「`_cleanup_task_dir` 没被调用」，**那是错的**——`_mf_snapshot` 写进账本的
	100 条 asset 就是它被调用的证据。

	真因：执行环境的 safe-delete shim 把 `shutil.rmtree` 换成了自己的实现，在
	「单次递归删除目标内文件数 > 50」时直接 `raise SystemExit(1)`。`SystemExit`
	既不吃 `ignore_errors=True`，也不吃 `except Exception`，于是一路穿到 `atexit`，
	被 CPython 打成 "Exception ignored in atexit callback"，进程照常以 0 退出。

	所以要拦 `CLEANUP_ERRORS`（含 `SystemExit`），并且**不重抛**：在 `atexit` 里
	重抛等于让现场重新变得不可见。记完就走，失败由 `tmp-sweep` 按 ENDED/ORPHAN 回收。
	**`KeyboardInterrupt` 例外**：那是真的该中断，记完原样抛出，不吞。
	"""
	detail = "%s: %s" % (type(exc).__name__, exc)
	try:
		_log_tmp("leak", path=path, bytes=size, stage=stage, error=detail)
		_diag(
			"cleanup.failed",
			path=path,
			bytes=size,
			stage=stage,
			error=detail,
			tb=traceback.format_exc()[-1500:],
		)
	finally:
		_warn_cleanup("%s（剩 %d 字节 / %s）：%s" % (path, size, stage, detail))


def _cleanup_task_dir(path):
	"""只删带本工具标记的目录；删不掉要留账，不许悄悄遗留。"""
	_diag("cleanup.enter", path=path)
	try:
		with open(os.path.join(path, TASK_MARKER), encoding="utf-8") as f:
			info = json.load(f)
	except FileNotFoundError:
		_diag("cleanup.marker.missing", path=path)
		_log_tmp("skip-unmarked", path=path)
		return None
	except Exception as exc:  # noqa: BLE001
		_diag("cleanup.marker.unreadable", path=path, error="%s: %s" % (type(exc).__name__, exc))
		_log_tmp("skip-unreadable", path=path, error=str(exc))
		return None
	if info.get("owner") != _TASK_OWNER:
		_diag("cleanup.marker.foreign", path=path, owner=info.get("owner"))
		_log_tmp("skip-foreign", path=path, owner=info.get("owner"))
		return None
	_diag("cleanup.marker.ok", path=path, marker_pid=info.get("pid"))
	size = _dir_bytes(path)
	_diag("cleanup.size", path=path, bytes=size)
	files = _mf_snapshot(path)
	if LOOM_TMP_KEEP:
		_diag("cleanup.kept", path=path, bytes=size, reason="LOOM_TMP_KEEP")
		_log_tmp("kept", path=path, bytes=size)
		return None
	_diag("cleanup.rmtree.begin", path=path, bytes=size)
	t0 = time.time()
	try:
		shutil.rmtree(path, ignore_errors=True)
	except CLEANUP_ERRORS as exc:
		left = _dir_bytes(path)
		_diag("cleanup.rmtree.raise", path=path, secs=round(time.time() - t0, 3), left_bytes=left)
		_cleanup_failed(path, left, exc, stage="rmtree")
		_mf_cleaned(files, ok=False, reason="%s: %s" % (type(exc).__name__, exc))
		if isinstance(exc, KeyboardInterrupt):
			raise  # 记完继续中断，不当成"清理失败、进程照常退出"
		return None
	alive = os.path.exists(path)
	_diag("cleanup.rmtree.done", path=path, secs=round(time.time() - t0, 3), exists=alive)
	if alive:
		left = _dir_bytes(path)
		_diag("cleanup.leak", path=path, bytes=left)
		_log_tmp("leak", path=path, bytes=left, stage="rmtree-leftover", error="rmtree 未删净")
		_warn_cleanup("%s 只删掉一部分，仍剩 %d 字节" % (path, left))
		_mf_cleaned(files, ok=False, reason="rmtree 未删净")
		return None
	_diag("cleanup.cleaned", path=path, bytes=size)
	_log_tmp("cleaned", path=path, bytes=size)
	_mf_cleaned(files, ok=True)
	return size


PREAMBLE = "你是用户长期聊天的伴侣小满。下面是你记得的事和你们过去的对话片段，请据此自然地回复。"

# 注入块里的行是 `- [09-01 · 事实] 我养了只猫，叫栗子，橘色的`，没有引用标记，
# 但正文在 facts / events 里能查到来源轮次（见桥的 `sources`）。
LINE_PREFIX = re.compile(r"^\[[^\]]{0,40}\]\s*")
LINE_NOTE = re.compile(r"[（(][^）)]{0,60}[）)]\s*$")


def _block_bodies(text):
	"""注入块 → (清理后正文, 未剥行尾括号的正文)，两者逐条对齐。

	`content_lines` 与 `content_lines_verbatim` 都从这里出，所以下标一一对应：
	过滤条件只看清理后的正文（`len(body) >= 4`），两条分支共用，不会错位。
	"""
	for raw in text.splitlines():
		line = raw.strip()
		if not line.startswith("- "):
			continue
		body = LINE_PREFIX.sub("", line[2:].strip()).strip()
		verbatim = body
		body = LINE_NOTE.sub("", body).strip()
		if len(body) >= 4:
			yield body, verbatim


def content_lines(text):
	"""把注入块拆成一行的正文，用来反查来源轮次。"""
	return [body for body, _ in _block_bodies(text)]


def content_lines_verbatim(text):
	"""同一批行，但保留行尾括号（不跑 `LINE_NOTE`）。

	偏好原文可以自己就以括号结尾（「我不吃香菜（闻到就难受）」就是用户原话）。
	`LINE_NOTE` 把它当渲染注记剥掉之后，`preferences.text = ?` 的精确匹配就落空，
	来源被记成「没有」——这是**漏记**，不是「本来就没端出来」。

	只供 `sources()` 反查偏好用：facts / events 仍吃清理后的正文，
	它们的清理语义不归这个改动管。
	"""
	return [verbatim for _, verbatim in _block_bodies(text)]


def _ms(iso):
	"""ISO 时间 → 毫秒。历史里带 `+08:00`，必须保留时区，不能按本地时区猜。"""
	return int(datetime.datetime.fromisoformat(iso).timestamp() * 1000)


class LoomClient:
	"""一个 Node 子进程，一行一个请求。"""

	def __init__(self, db=None, work_dir=None, config=None):
		self._lock = threading.Lock()
		self._seq = 0
		cmd = [NODE, BRIDGE]
		self.proc = subprocess.Popen(
			cmd,
			stdin=subprocess.PIPE,
			stdout=subprocess.PIPE,
			stderr=None,
			text=True,
			encoding="utf-8",
			bufsize=1,
		)
		atexit.register(self.close)
		# 库放临时目录：一次运行一个库，跑完就不需要了。**自己建的自己删**。
		# 调用方显式给了 `work_dir` 就当成"他的目录"，这里绝不代删。
		self._owns_dir = work_dir is None
		self.work_dir = work_dir or _new_task_dir()
		# `_closing` 挡重入，`_closed` 表示「回收已完成」。两者不能合并：
		# 合并成一个标志，就等于「进了 close() 就算关好了」。
		self._closing = False
		self._closed = False
		db = db or os.path.join(self.work_dir, "loom.db")
		# 备份份数的 bench 默认值（见 LOOM_BACKUP_KEEP）。`LOOM_CONFIG` 与 `config`
		# 仍然可以覆盖——只影响磁盘，不影响任何被测量的面。
		merged = {"backup": {"keep": LOOM_BACKUP_KEEP}}
		for source in (CONFIG_OVERRIDE, config or {}):
			for key, value in source.items():
				# 只合并一层：覆盖项按产品自己的分区写（`{"retrieval": {...}}`），
				# 深合并会把分区内的其他键一起换掉，反而更难解释差在哪。
				if isinstance(value, dict) and isinstance(merged.get(key), dict):
					merged[key] = {**merged[key], **value}
				else:
					merged[key] = value
		opened = self.rpc("open", db=db, workDir=self.work_dir, config=merged)
		self.db = opened["db"]

	def rpc(self, op, **kw):
		with self._lock:
			self._seq += 1
			payload = {"id": self._seq, "op": op}
			payload.update({k: v for k, v in kw.items() if v is not None})
			self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
			self.proc.stdin.flush()
			line = self.proc.stdout.readline()
			if line == "":
				raise RuntimeError(f"桥进程在 {op} 上退出了（退出码 {self.proc.poll()}）")
			resp = json.loads(line)
			if not resp.get("ok"):
				raise RuntimeError(f"{op} 失败：{resp.get('error')}")
			return resp

	def close(self):
		# atexit 与显式调用都会到这里；进程只关一次，任务目录也只清一次。
		_diag(
			"close.enter",
			owns_dir=getattr(self, "_owns_dir", None),
			work_dir=getattr(self, "work_dir", None),
			already_closed=getattr(self, "_closed", False),
		)
		if getattr(self, "_closed", False):
			_diag("close.skip", reason="already-closed")
			return
		# 重入保护与「已关闭」是两个标志：`_closing` 挡第二次进入，`_closed` 只在
		# **回收+清理真的完成之后**才置位。老写法把 `_closed` 放在 try 之前 ——
		# 关闭中途一旦抛出去，后面 atexit 那次就只剩一条 `close.skip`，泄漏被永久化，
		# 日志却像「已经正常关过了」。
		#
		# `_closing` 的适用范围写清楚，别让它看起来比实际更强：
		#   覆盖 —— **同线程重入**（典型：`close()` 还在跑，atexit 那份在同一线程再进来）。
		#   不覆盖 —— 跨线程并发。检查和赋值之间没有锁，两个线程同时进入仍可能都看到
		#   False。跨线程并发关闭**未支持、未测试**；要支持得另外加锁，本轮不做。
		# 守卫用「包住整个实现」而不是「在 try 里手工复位」：后者一旦在复位之后还有
		# reaped 判定、管道关闭、目录清理，那段窗口就失去保护（上一版正是如此）。
		if getattr(self, "_closing", False):
			_diag("close.skip", reason="closing-in-progress")
			return
		self._closing = True
		try:
			self._close_reap_and_cleanup()
		finally:
			self._closing = False

	def _close_reap_and_cleanup(self):
		rc = None
		try:
			# ① 先发 close RPC，让产品自己释放一次（bridge 里的第一次 dispose）。
			#    发不出去不算致命：② 的 EOF 才是让它退出的那一步。
			if self.proc.poll() is None:
				try:
					self.proc.stdin.write(json.dumps({"id": 0, "op": "close"}) + "\n")
					self.proc.stdin.flush()
				except (OSError, ValueError) as exc:
					_diag("close.rpc.error", error="%s: %s" % (type(exc).__name__, exc))
			# ② **关 stdin 必须在 wait 之前**。bridge 的退出只挂在 readline 的 close 上
			#    （`loom-bridge.mjs:522`），拿不到 EOF 就永远走不到 `process.exit(0)`；
			#    先等再关等于每次都白等到超时。这一步同时是它第二次 dispose 的触发点。
			try:
				self.proc.stdin.close()
			except (OSError, ValueError) as exc:
				_diag("close.stdin.error", error="%s: %s" % (type(exc).__name__, exc))
			if self.proc.poll() is not None:
				# 关 stdin 之后它可能已经退了。**已经退了也走 `wait()`**：对已退出
				# 的进程 `wait()` 立即返回退出码，这样「每一条最终 rc 都来自 wait()」
				# 是结构上成立的，不用靠读者相信 `returncode` 与 `wait()` 等价。
				rc = self.proc.wait()
				_diag("close.wait.already-exited", rc=rc)
			else:
				# ③ 有限时间等它自己退出。
				try:
					rc = self.proc.wait(timeout=CLOSE_WAIT)
					_diag("close.wait.ok", rc=rc, timeout=CLOSE_WAIT)
				except subprocess.TimeoutExpired:
					# ④ 超时 → kill。kill 只表示「信号发出去了」，不表示「进程没了」。
					_diag("close.wait.timeout", timeout=CLOSE_WAIT)
					try:
						self.proc.kill()
					except OSError as exc:
						_diag("close.kill.error", error="%s: %s" % (type(exc).__name__, exc))
					# ⑤ 必须再 wait 一次才算回收，**最终退出码只能来自这次 wait**：
					#    kill 之后紧接着的 `poll()` 常常还是 None，拿它当结果就是把
					#    「没回收」记成「rc=None，已关闭」——上一版正是这么记的。
					rc = self.proc.wait()
					_diag("close.kill.wait", rc=rc)
		finally:
			# 兜底：上面任何一步抛出（含 ①② 之外的意外），进程都必须被确认回收，
			# 否则接下来的目录清理会删掉一个还活着的进程正在用的库。
			if self.proc.poll() is None:
				_diag("close.reap.begin", pid=self.proc.pid)
				try:
					self.proc.kill()
				except OSError:
					pass
				try:
					rc = self.proc.wait()
					_diag("close.reap.done", rc=rc)
				except Exception as exc:  # noqa: BLE001 - 退出路径上不抛
					_diag("close.reap.error", error="%s: %s" % (type(exc).__name__, exc))
			elif rc is None:
				# 走到这里说明前面没取过 rc（异常提前跳出），补一次 `wait()`。
				# 仍然只用 `wait()` 的返回值，不从 `returncode` 抄。
				try:
					rc = self.proc.wait()
				except Exception as exc:  # noqa: BLE001
					_diag("close.reap.error", error="%s: %s" % (type(exc).__name__, exc))
		reaped = self.proc.poll() is not None
		_diag("close.bridge.done", rc=rc, reaped=reaped)
		# 管道要自己关：子进程退出之后解释器再来 flush 会抛 `OSError: [Errno 22]`，
		# 每次跑完都留一句吓人的噪声（无害，但会把真错盖住）。
		for pipe in (self.proc.stdin, self.proc.stdout):
			try:
				pipe.close()
			except Exception:  # noqa: BLE001
				pass
		# 收尾顺序有讲究：**先判「进程有没有被确认回收」，再判「目录归不归我」**。
		# 反过来（先用 not-owner 分支置 `_closed` 再返回）会漏掉一条真实路径：
		# 调用方显式给了 `work_dir` 时 `_owns_dir=False`，若那一次恰好没确认回收，
		# `_closed` 已被置真，后续 atexit / 再次 `close()` 全被挡在 skip 分支上，
		# 泄漏被永久化 —— 正是本轮要消灭的那种「看起来关好了」。
		# 目录所有权只决定「清不清目录」，不决定「能不能宣告关闭完成」。
		if not reaped:
			# 进程还活着就别删它的目录：删掉库再让它继续写，只会得到半个坏现场，
			# 而且这次失败会被记成「清理成功」。不置 `_closed`，留给下一次（atexit）再收。
			_diag(
				"close.cleanup.skip",
				reason="bridge-not-reaped",
				pid=self.proc.pid,
				rc=rc,
				owns_dir=getattr(self, "_owns_dir", None),
			)
			_warn_cleanup("桥进程 pid=%s 未确认退出（rc=%r），保留任务目录 %s" % (self.proc.pid, rc, self.work_dir))
			return
		# 收尾：只清自己建的那个目录（标记、owner 都对上才动）。别人的目录一律不碰。
		if not getattr(self, "_owns_dir", False):
			_diag("close.cleanup.skip", reason="not-owner", work_dir=getattr(self, "work_dir", None))
			self._closed = True
			_diag("close.done")
			return
		_diag("close.cleanup.begin", work_dir=self.work_dir)
		try:
			got = _cleanup_task_dir(self.work_dir)
			_diag("close.cleanup.done", result=got)
		except CLEANUP_ERRORS as exc:
			_diag(
				"close.cleanup.raise",
				error="%s: %s" % (type(exc).__name__, exc),
				tb=traceback.format_exc()[-1600:],
			)
			_warn_cleanup("%s 清理链路自己抛了（%s: %s）" % (self.work_dir, type(exc).__name__, exc))
			if isinstance(exc, KeyboardInterrupt):
				raise
		self._closed = True
		_diag("close.done")


class LoomSystem(System):
	name = "loom"

	def __init__(self, gw=None, **kw):
		self.sid = kw.get("sid", "bench")
		self.client = LoomClient()
		self._last_token = None
		self._snaps = {}
		self._dirty = True
		self.calls = 0

	# ---------------------------------------------------------------- 写入

	def ingest(self, turn):
		self.client.rpc(
			"turn",
			sid=self.sid,
			user=turn["user"],
			assistant=turn["assistant"],
			at=_ms(turn["time"]),
		)
		self._dirty = True

	# ---------------------------------------------------------------- 读取

	def retrieve(self, question, now, cutoff_turn, item_id=None):
		now_ms = _ms(now)
		block = self.client.rpc("block", sid=self.sid, now=now_ms)["text"]
		search = self.client.rpc("search", sid=self.sid, query=question, limit=SEARCH_LIMIT, now=now_ms)["text"]
		refs = re.findall(r"#([FEPL]\d+(?:-\d+)?)", search)
		picked = list(dict.fromkeys(refs))[:EXPANDS]
		expanded = []
		for ref in picked:
			try:
				body = self.client.rpc("expand", sid=self.sid, ref="#" + ref)["text"]
			except Exception as error:  # noqa: BLE001 - 单条展开失败不该带走整题
				body = f"（展开 #{ref} 失败：{error}）"
			# `#L` 本来就是窗口（一两百字），只有事件/事实正文需要额度；0 = 不截
			cap = EXPAND_CHARS if (ref[0] in "EFP" and EXPAND_CHARS > 0) else 10**6
			if len(body) > cap:
				body = body[:cap] + f"…（#{ref} 共 {len(body)} 字，已截断）"
			expanded.append(body)
		self.calls += 1

		parts = [PREAMBLE]
		if block.strip():
			parts.append("【常驻记忆】\n" + block)
		if search.strip():
			parts.append("【检索到的记忆】\n" + search)
		for body in expanded:
			if body.strip():
				parts.append("【原话】\n" + body)
		prompt = "\n\n".join(parts)

		spans = [[int(a), int(b or a)] for a, b in re.findall(r"#L(\d+)(?:-(\d+))?", prompt)]
		lines = content_lines(block)
		if lines:
			# 偏好原文可能以括号结尾，`LINE_NOTE` 会把那截当注记剥掉，于是
			# `preferences.text = ?` 精确匹配落空（D-1，只漏记不错记）。
			# 这里再把**未剥版本**逐行对齐地送过去，由 `sources()` 只对偏好使用；
			# facts / events 仍然只用清理后的正文，清理规则一个字没改。
			raw_lines = content_lines_verbatim(block)
			spans.extend(
				self.client.rpc("sources", sid=self.sid, lines=lines, rawLines=raw_lines)["spans"]
			)
		used = self.client.rpc("usedTurns", sid=self.sid, spans=spans)["turns"] if spans else []
		# 检索段里的 `#F` / `#E` / `#P` 行**正文就在提示词里**，但它们不带轮次，
		# 上面那条 `#L` 正则看不见。不补这一句，`used_turns` 只认被展开成原话的
		# 那两条，覆盖率会低 13.4 pt（§113.2）。
		#
		# 解的是产品的来源列，不是文本相似：`facts.source_ids` 是抽这句时读的行号，
		# `events` 有 `l0_from..l0_to`。所以这不是「把没端出来的东西算成端出来了」，
		# 而是「把端出来了但没记账的东西记上」。
		#
		# 两条路的轮次**都记进 meta**（`used_base` / `used_refs`），`used_turns` 只做并集。
		# 理由：提示词在 `used_turns` 之前就拼完了，记账改不了上面任何一个字，所以
		# 「并 / 不并」是同一个提示词上的两种读法。分两次跑着比，会把 §116.4 那个时序
		# 噪声混进 A/B（同一版本同一天两次跑，提示词差 10–80 字）。一次跑、事后分账，
		# 差值是零噪声的。
		base = [int(t) for t in used]
		extra = []
		if refs:
			extra = sorted({int(t) for t in self.client.rpc("turnsOfRefs", sid=self.sid, refs=refs)["turns"]})
		if extra and REF_TURNS:
			used = sorted(set(base) | set(extra))
		return Retrieval(
			prompt,
			used,
			{
				"chars": len(prompt),
				"refs": len(refs),
				"block_lines": len(lines),
				"used_base": base,
				"used_refs": extra,
			},
		)

	# ---------------------------------------------------------------- 回退

	def mark(self):
		"""已灌轮数；不脏就不重拍快照。"""
		if not self._dirty and self._last_token is not None:
			return self._last_token
		got = self.client.rpc("mark")
		self._last_token = got["token"]
		self._snaps[got["token"]] = got["snap"]
		self._dirty = False
		return self._last_token

	def rewind(self, token):
		snap = self._snaps.get(token)
		if snap is None:
			raise RuntimeError(f"没有轮数 {token} 对应的快照")
		self.client.rpc("rewind", snap=snap)
		self._last_token = token
		self._dirty = False

	def close(self):
		self.client.close()


def register(registry):
	"""把 `loom` 注册进官方 REGISTRY（`run_dev.py` 调它）。"""
	registry["loom"] = lambda gw: LoomSystem(gw)
	return registry
