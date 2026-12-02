#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""任务 B（preferences 来源记账）的回归执行器：**一个 case 一个进程**。

为什么一进程一 case
-------------------
`LOOM_BRIDGE` / `LOOM_SYSTEM_DIR` / `LOOM_DIAG` 都是 `loom_system` 在 import 期读一次的
模块常量。同进程换值会被静默忽略，于是"测到了"和"以为测到了"不是一回事，还不报错。

这一套与 A 的 `close_lifecycle.py` 同构，但验的是另一条链：

    偏好行 → 常驻记忆块 → content_lines()/content_lines_verbatim() → bridge.sources() → usedTurns() → used_turns

D-1 之后这条链有**两个**行文本：`content_lines()` 剥掉行尾括号（`LINE_NOTE`，给
facts/events 用），`content_lines_verbatim()` 保留原文（只给 preferences 用）。
两者逐行对齐，`sources()` 的 `rawLines` 吃的就是后者。

为什么偏好要单独插库、而不是靠产品抽取
--------------------------------------
产品的偏好写入在 `applyCandidate` 里：命中 instruction/preference 就 `insertPreference`
并**直接 return**，不走后面写 facts 的那段（`lib/index.js:7789-7796`）。也就是说偏好
只活在 `preferences` 表里。要稳定地测「来源能不能被反查」，必须让 source_l0 落在我们
指定的轮次上；靠 LLM 判定会引入一个与本任务无关的随机源。所以：

1. 用真实产品 `LoomSystem.ingest()` 灌轮次（l0 / events 由产品自己写）；
2. 关掉客户端，用 sqlite3 直接插一条 `preferences`（这正是产品自己那条 INSERT 的形状）；
3. 重开客户端，用真实 `LoomSystem.retrieve()` 跑一遍。

插库放在两次 `LoomClient` 之间：bridge 进程持有连接时外部写入会撞锁，而拿锁失败会变成
一个与本任务无关的噪声源。

用法
----
    python bench-22/tests/pref_source.py --case pref_active
"""

import argparse
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import traceback
import types

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)


def _ensure_bench22():
	"""`loom_system` 只要 `bench22.systems` 的两个基类，而评测包不在本仓库。"""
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
	return "stub"


BENCH22_MODE = _ensure_bench22()
if BENCH not in sys.path:
	sys.path.insert(0, BENCH)

import loom_system as ls  # noqa: E402


def _emit(payload):
	payload.setdefault("ok", True)
	sys.stdout.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
	sys.stdout.flush()


# 前三轮：做菜 / 香菜（偏好原话在第 2 轮）。
# 后面拉长一截「量子退相干」的无关对话，目的是让检索段的 `#L` 窗口落在尾部、
# **不覆盖第 2 轮**——否则 `used_base` 天然含第 2 轮，`used_turns` 看不出 B 的任何改动。
TURNS = [
	("我最近在学着做菜，先从简单的开始", "听起来不错，想先做哪道？"),
	("我不吃香菜，闻到就难受", "记住了，以后不放香菜。"),
	("周末一般在家待着，不太出门", "那你周末想吃点什么？"),
	("我在看量子计算的材料，退相干时间是个关键指标", "超导体系的相干时间通常在百微秒量级。"),
	("那离子阱呢，它的相干时间长一些吗", "离子阱可以到秒级，但门速度慢。"),
	("退相干时间越长是不是就越好", "不完全是，还要看门操作速度和保真度。"),
	("我听说表面码需要很高的物理比特错误率阈值", "对，大概在百分之一这个量级。"),
	("那现在有没有比较成熟的纠错方案", "表面码和色码都有人在推。"),
	("量子体积这个指标靠谱吗", "它只是一个综合口径，不能单独看。"),
	("我感觉离实用还有很远", "工程上确实还有不少台阶。"),
	("那先不聊这个了，改天再说", "好，随时可以接着聊。"),
]
BASE_ISO = "2026-09-01T09:00:00+08:00"
PREF_TURN = 2  # 偏好原话所在轮次（1-based，与 l0.turn 对齐）
COLLIDE_TURN = 3  # 对照事件挂在这一轮：检索窗口是 `#L7-12`（从第 4 轮起），第 3 轮在窗口外
COLLIDE_TITLE = "我不吃香菜"  # 偏好原话的一截：`instr(line, title) > 0` 就能被双向子串命中
QUESTION = "量子计算机的退相干时间一般是多少纳秒"

# 每个 case = (active, source 模式, 偏好原文)
CASES = {
	# 主线：active、有来源、原文与块内渲染逐字相同 → 应能反查到轮次
	"pref_active": (1, "turn", "我不吃香菜，闻到就难受"),
	# 失效偏好：不进块，也不该被记账
	"pref_inactive": (0, "turn", "我不吃香菜，闻到就难受"),
	# 无来源（memory_write / 导入写入的两条路径 source_l0 就是 NULL）→ 进块，但不许猜来源
	"pref_null_source": (1, "null", "我不吃香菜，闻到就难受"),
	# 原文以括号结尾：Python 的 LINE_NOTE 会把这截剥掉，改前精确匹配必然失败。
	# D-1 之后这条是**功能断言**（必须命中），不再是「失败也记录」。
	"pref_paren": (1, "turn", "我不吃香菜（闻到就难受）"),
	# 括号本身属于偏好正文：A 原文带括号（第 2 轮），B 恰好是 A 剥掉括号后的样子
	# （第 4 轮）。只按清理后的正文查，A 那行会落到 B 的来源上——这条钉住
	# 「清理不能破坏原文的身份识别」。
	"pref_paren_verbatim": (1, "turn", "我不吃香菜（闻到就难受）"),
	# 无来源 + 同文事件共存：偏好 `source_l0` 为 NULL，同时 events 里有一条标题
	# 与偏好原话互相包含的事件。修正前会从偏好分支漏下去、被 events 的双向子串
	# 接住，把事件区间错记成偏好来源。这一条专门钉住那个出口。
	"pref_null_source_event_collision": (1, "null", "我不吃香菜，闻到就难受"),
	# 对照：facts 的来源记账不许回归（facts 走的是双向子串匹配那条老路）
	"pref_facts_control": (1, "turn", "我不吃香菜，闻到就难受"),
	# 相似偏好互不污染：同一库里两条**互相包含**的偏好，来源分别是两轮。
	# 若照抄 facts 的双向子串匹配，`我不吃香菜` 会同时命中 `我不吃香菜叶` 那行，
	# 来源张冠李戴。这一条就是来钉死「必须精确相等」的。
	"pref_no_crosstalk": (1, "turn", "我不吃香菜"),
}


def _iso_at(minutes):
	"""第 n 分钟的时间戳（ISO，带 +08:00）。"""
	import datetime

	base = datetime.datetime.fromisoformat(BASE_ISO)
	return (base + datetime.timedelta(minutes=minutes)).isoformat()


def _make_system(client, sid):
	"""把已建好的 client 塞进一个 LoomSystem。

	`LoomSystem.__init__` 会自己 new 一个 LoomClient，没有注入口。这里只绕过构造、
	按它自己的字段逐项填好——不改产品代码，也不复制它的业务逻辑。
	"""
	sysm = ls.LoomSystem.__new__(ls.LoomSystem)
	sysm.sid = sid
	sysm.client = client
	sysm._last_token = None
	sysm._snaps = {}
	sysm._dirty = True
	sysm.calls = 0
	return sysm


def _ingest(sysm, turns):
	for index, (user, assistant) in enumerate(turns):
		sysm.ingest({"user": user, "assistant": assistant, "time": _iso_at(index)})


def _insert_pref(db_path, text, source_l0, active):
	"""照产品自己那条 INSERT 的形状插一条偏好。"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		# 从 l0 取身份：`events` 已被清空（见 `_clean_extracted`），从那里取会拿到 None。
		identity = con.execute("SELECT identity_id FROM l0 LIMIT 1").fetchone()
		if identity is None:
			raise RuntimeError("库里没有 l0：ingest 没写进去")
		identity_id = identity[0]
		cur = con.execute(
			"INSERT INTO preferences (identity_id, text, tokens, source_l0, created_at, active) VALUES (?, ?, ?, ?, ?, ?)",
			(identity_id, text, text, source_l0, 1756688400000, active),
		)
		con.commit()
		return identity_id, cur.lastrowid
	finally:
		con.close()


def _insert_fact(db_path, text, source_ids):
	"""对照用：插一条 facts 行，带 source_ids。用来确认 facts 那条记账没被本轮改动碰坏。"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		identity = con.execute("SELECT identity_id FROM l0 LIMIT 1").fetchone()
		identity_id = identity[0]
		cols = {row[1]: row for row in con.execute("PRAGMA table_info(facts)")}
		# 只填 NOT NULL 且无默认值的列，其余交给默认值——表结构改过也能插进去
		row = {
			"identity_id": identity_id,
			"text": text,
			"tokens": text,
			"kind": "fact",
			"source": "bench",
			"source_ids": json.dumps(source_ids),
			"status": "active",
			"created_at": 1756688400000,
			"updated_at": 1756688400000,
		}
		row = {k: v for k, v in row.items() if k in cols}
		# `facts` 里还有几个 NOT NULL 又没默认值的列（`base` / `stability` 一类）。
		# 本 case 只用 `sources()` 读 `source_ids`，不依赖这些分数，补零即可。
		for name, meta in cols.items():
			if name in row:
				continue
			notnull, dflt, pk = meta[3], meta[4], meta[5]
			if notnull and dflt is None and not pk:
				row[name] = text if str(meta[2]).upper().startswith("TEXT") else 0.0
		names = ", ".join(row)
		marks = ", ".join("?" for _ in row)
		cur = con.execute("INSERT INTO facts (%s) VALUES (%s)" % (names, marks), tuple(row.values()))
		con.commit()
		return cur.lastrowid
	finally:
		con.close()


def _l0_row_of_turn(db_path, turn):
	"""取某一轮的 user 行 id——`sources()` 的 span 与 `usedTurns()` 用的都是这个行号。"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		row = con.execute(
			"SELECT id FROM l0 WHERE turn = ? AND role = 'user' ORDER BY id LIMIT 1", (turn,)
		).fetchone()
	finally:
		con.close()
	if row is None:
		raise RuntimeError("第 %d 轮没有 user 行" % turn)
	return int(row[0])


def _insert_colliding_event(db_path, title, l0_id, turn, status="archived"):
	"""造一条「标题与偏好原话互相包含」的事件，让 events 分支确实能命中。

	`status='archived'` 是隔离用的：`recentEvents` 只取 `status='active'`
	（`lib/index.js:4775`），所以块里不会出现这条事件的行——`spans == []` 才是
	干净的「偏好没被记账」，不会把事件行自身的正常来源混进来。而 `sources()`
	里的 `byEvent` 不筛 status，这条事件对它仍然可见，正是要引出的那条回退路径。
	"""
	ts = 1756688400000
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		identity = con.execute("SELECT identity_id FROM l0 LIMIT 1").fetchone()
		if identity is None:
			raise RuntimeError("库里没有 l0：ingest 没写进去")
		cur = con.execute(
			"INSERT INTO events (identity_id, session_id, title, summary, tokens, started_at, ended_at,"
			" turn_from, turn_to, l0_from, l0_to, status, created_at)"
			" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			(
				identity[0],
				"bench",
				title,
				"（对照事件：标题与偏好原话互相包含）",
				title,
				ts,
				ts,
				turn,
				turn,
				l0_id,
				l0_id,
				status,
				ts,
			),
		)
		con.commit()
		return {
			"id": cur.lastrowid,
			"title": title,
			"l0_from": l0_id,
			"l0_to": l0_id,
			"turn": turn,
			"status": status,
		}
	finally:
		con.close()


def _clean_extracted(db_path):
	"""删掉产品在 ingest 期自己抽出来的派生行。

	为什么必须删：`ingest()` 会跑一遍抽取，把 user 那句偏好同时写进 `facts`
	（`kind=preference`）和 `impressions`。而 `sources()` 的 facts 分支本来就能
	查到 fact 行——于是「偏好有没有被记账」在集成层**改前也是绿的**，测不出本任务
	的任何改动（尺子朝好里偏）。

	删掉派生行、只留 `l0` / `events`（`sources()` 的 `who` 还要用 events），
	块里那条偏好就只剩 `preferences` 表这一个来源。
	"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		counts = {}
		# `events` 也要清。`sources()` 的 events 分支是**双向子串**匹配
		# （`instr(title, ?) > 0 OR instr(?, title) > 0`），只要 event 的标题是偏好
		# 原话的一截就会命中——实测把 [3,4] 这个**恰好正确**的区间送给偏好行，
		# 于是改前也是绿的。清掉之后，块里那条偏好只剩 `preferences` 一个可能来源。
		# 清空 events 的副作用：`sources()` 的 `who` 落回默认 `'master'`（与 l0 一致）。
		for table in ("facts", "events", "impressions", "diary"):
			try:
				counts[table] = con.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0]
				con.execute("DELETE FROM %s" % table)
			except sqlite3.OperationalError:
				counts[table] = None
		con.commit()
		return counts
	finally:
		con.close()


def _block_lines(block):
	return ls.content_lines(block)


def _block_lines_verbatim(block):
	"""与 `_block_lines` 逐行对齐，但不剥行尾括号（D-1）。

	改前臂没有这个函数：退回清理后的正文，于是 `rawLines` 与 `lines` 相同、
	`pref_paren` 必然落空——那正是要留档的「改前失败」，不是测试自身的故障。
	"""
	fn = getattr(ls, "content_lines_verbatim", None)
	return fn(block) if fn is not None else _block_lines(block)


def run(case):
	active, src_mode, text = CASES[case]
	wd = tempfile.mkdtemp(prefix="loom-pref-")
	db_path = os.path.join(wd, "loom.db")
	sid = "bench"
	first = None
	second = None
	obs = {"case": case, "db": db_path, "bench22": BENCH22_MODE, "pref_text": text, "active": active}
	try:
		# ---- 第一次开：灌轮次（产品自己写 l0 / events）
		first = ls.LoomClient(db=db_path, work_dir=wd)
		sysm = _make_system(first, sid)
		_ingest(sysm, TURNS)
		obs["fed"] = first.rpc("mark", sid=sid).get("fed")
		first.close()
		first = None

		# ---- 库外写入：偏好（可选 facts 对照）
		con = sqlite3.connect(db_path)
		try:
			con.execute("PRAGMA busy_timeout = 5000")
			rows = con.execute(
				"SELECT id, turn, role FROM l0 WHERE turn = ? ORDER BY id", (PREF_TURN,)
			).fetchall()
		finally:
			con.close()
		if not rows:
			raise RuntimeError("第 %d 轮没有 l0 行，ingest 没落盘" % PREF_TURN)
		# user 行才是「这句话是谁说的」；没有 user 行就用第一行
		user_rows = [r for r in rows if r[2] == "user"]
		src_row = user_rows[0] if user_rows else rows[0]
		source_l0 = None if src_mode == "null" else int(src_row[0])
		obs["l0_rows_of_turn"] = [list(r) for r in rows]
		obs["source_l0"] = source_l0
		obs["source_turn_expected"] = int(src_row[1])

		if case == "pref_facts_control":
			# 这条只验 facts 那条老路有没有坏。**不清理、不手插**：手插的 fact 会被
			# 产品 open 期的维护收走（实测插进去 id=4、查回来 0 行），而 ingest 期产品
			# 自己抽的 fact 是正常存活的。用后者才验得到真实路径。
			obs["cleaned"] = None
			con2 = sqlite3.connect(db_path)
			try:
				obs["identity_id"] = con2.execute("SELECT identity_id FROM l0 LIMIT 1").fetchone()[0]
				obs["facts_in_db"] = con2.execute("SELECT COUNT(*) FROM facts").fetchone()[0]
			finally:
				con2.close()
		else:
			# 先清派生行，再插偏好：保证块里那条偏好只有一个来源（preferences 表）
			obs["cleaned"] = _clean_extracted(db_path)
			if case == "pref_null_source_event_collision":
				# 偏好之前先把事件插好。`sources()` 的 `who` 从 `events` 取 identity_id：
				# 清空 events 时它落回默认 `'master'`；这里放进一条事件后取它的，
				# 而它是从 `l0` 抄的，两者同值，不影响偏好查询命中。
				l0_id = _l0_row_of_turn(db_path, COLLIDE_TURN)
				obs["collide_event"] = _insert_colliding_event(db_path, COLLIDE_TITLE, l0_id, COLLIDE_TURN)
			if case == "pref_paren_verbatim":
				# A 原文带括号（第 2 轮），B 恰好是 A 剥掉括号后的样子（第 4 轮）。
				# 只按清理后的正文查，两行都会落到 B 上——A 的来源被记成 B 的。
				a_l0 = source_l0
				b_l0 = _l0_row_of_turn(db_path, 4)
				identity_id, pref_a = _insert_pref(db_path, text, a_l0, 1)
				_, pref_b = _insert_pref(db_path, "我不吃香菜", b_l0, 1)
				obs["identity_id"] = identity_id
				obs["pref_id"] = pref_a
				obs["pref_id_b"] = pref_b
				obs["pair"] = {"a": text, "a_l0": a_l0, "b": "我不吃香菜", "b_l0": b_l0}
			elif case == "pref_no_crosstalk":
				# 第二条偏好故意是第一条的**超串**（`我不吃香菜叶` ⊃ `我不吃香菜`），
				# 来源换到第 4 轮。子串匹配的话两者必然互相命中。
				con4 = sqlite3.connect(db_path)
				try:
					con4.execute("PRAGMA busy_timeout = 5000")
					row4 = con4.execute(
						"SELECT id, turn FROM l0 WHERE turn = 4 AND role = 'user' ORDER BY id LIMIT 1"
					).fetchone()
				finally:
					con4.close()
				if row4 is None:
					raise RuntimeError("第 4 轮没有 user 行")
				b_l0 = int(row4[0])
				identity_id, pref_a = _insert_pref(db_path, "我不吃香菜", source_l0, 1)
				_, pref_b = _insert_pref(db_path, "我不吃香菜叶", b_l0, 1)
				obs["identity_id"] = identity_id
				obs["pref_id"] = pref_a
				obs["pref_id_b"] = pref_b
				obs["pair"] = {"a": "我不吃香菜", "a_l0": source_l0, "b": "我不吃香菜叶", "b_l0": b_l0}
			else:
				identity_id, pref_id = _insert_pref(db_path, text, source_l0, active)
				obs["identity_id"] = identity_id
				obs["pref_id"] = pref_id
		# ---- 第二次开：真实 retrieve
		second = ls.LoomClient(db=db_path, work_dir=wd)
		sysm2 = _make_system(second, sid)
		now_iso = _iso_at(60)
		now_ms = ls._ms(now_iso)
		block = second.rpc("block", sid=sid, now=now_ms)["text"]
		obs["block"] = block
		lines = _block_lines(block)
		raw_lines = _block_lines_verbatim(block)
		obs["block_lines"] = lines
		obs["block_lines_verbatim"] = raw_lines
		obs["lines_aligned"] = len(lines) == len(raw_lines)
		obs["block_has_pref"] = any(text in one for one in lines) or text in block
		# 偏好只该出现一次（preferences 那条）。多次说明有别的表也在贡献同一句。
		obs["block_pref_hits"] = sum(1 for one in lines if text in one)
		# 主链路：原文与清理后两版一起发，`sources()` 只对偏好使用原文（D-1）。
		spans = (
			second.rpc("sources", sid=sid, lines=lines, rawLines=raw_lines)["spans"] if lines else []
		)
		obs["sources_spans"] = spans
		if case in ("pref_paren", "pref_paren_verbatim"):
			# 对照：只按清理后的正文查（不传 `rawLines`）会得到什么。D-1 之前
			# 这就是唯一路径，把它的结果留作改前行为，不许拿它当改后结论。
			obs["spans_clean_only"] = second.rpc("sources", sid=sid, lines=lines)["spans"]
		if case == "pref_paren_verbatim":
			pair = obs["pair"]
			# A 那一行（清理后 = `我不吃香菜`，原文带括号）必须指到 A 自己的轮次。
			obs["spans_a_line"] = second.rpc(
				"sources", sid=sid, lines=["我不吃香菜"], rawLines=[pair["a"]]
			)["spans"]
		if case == "pref_null_source_event_collision":
			ev = obs["collide_event"]
			# 自检：这条事件**本身**必须能被 events 分支命中。若不命中，`spans == []`
			# 就成了假绿——不能证明出口被封住，只能证明事件没搭上。
			obs["event_probe_spans"] = second.rpc("sources", sid=sid, lines=[ev["title"]])["spans"]
			obs["event_probe_expected"] = [ev["l0_from"], ev["l0_to"]]
			# 隔离：archived 事件不进 `recentEvents`，块里不该有它的行，
			# 否则那一行的正常来源会混进 `spans`，断言就不再是「偏好有没有被记账」。
			obs["block_has_event_title"] = any(ev["title"] == one for one in lines)
		# 对照：facts 那条老路（双向子串）不许因为本轮改动而失效。直接拿产品自己
		# 抽出来的 fact 原文去查，不依赖它在块里有没有被渲染出来。
		if case == "pref_facts_control":
			con3 = sqlite3.connect(db_path)
			try:
				con3.execute("PRAGMA busy_timeout = 5000")
				texts = [r[0] for r in con3.execute("SELECT text FROM facts ORDER BY id LIMIT 5")]
			finally:
				con3.close()
			obs["fact_texts"] = texts
			obs["fact_sources"] = second.rpc("sources", sid=sid, lines=texts)["spans"] if texts else []

		# 对照：两条互相包含的偏好，来源必须各归各的
		if case == "pref_no_crosstalk":
			obs["spans_a"] = second.rpc("sources", sid=sid, lines=["我不吃香菜"])["spans"]
			obs["spans_b"] = second.rpc("sources", sid=sid, lines=["我不吃香菜叶"])["spans"]
		# 检索段必须与偏好来源轮**无交集**，否则 `#L` 展开会把那一轮带进
		# `used_base`，`used_turns` 天然含 2，测不出 B 的任何改动。
		question = QUESTION
		search = second.rpc("search", sid=sid, query=question, limit=ls.SEARCH_LIMIT, now=now_ms)["text"]
		obs["search"] = search
		obs["search_refs"] = ls.re.findall(r"#([FEPL]\d+(?:-\d+)?)", search)
		ret = sysm2.retrieve(question, now_iso, cutoff_turn=len(TURNS))
		obs["prompt"] = ret.prompt
		obs["prompt_has_pref"] = text in ret.prompt
		obs["used_turns"] = list(ret.used_turns)
		# `used_base` 里**已经并进了 `sources()` 的结果**（`loom_system.py:702-703`
		# 把 block 的 sources spans extend 进 spans 再一起给 usedTurns）。所以拿
		# `used_base` 当「检索段有没有覆盖偏好轮」的守卫是错的——改后它必然含。
		# 真正要单独看的是 prompt 里 `#L` 正则那一份，它是纯检索段的贡献。
		obs["prompt_spans"] = [
			[int(a), int(b or a)] for a, b in ls.re.findall(r"#L(\d+)(?:-(\d+))?", ret.prompt)
		]
		obs["used_base"] = ret.meta.get("used_base")
		obs["used_refs"] = ret.meta.get("used_refs")
		obs["block_line_count"] = ret.meta.get("block_lines")
		obs["secs"] = None
	finally:
		for cli in (first, second):
			if cli is None:
				continue
			try:
				cli.close()
			except Exception:  # noqa: BLE001
				pass
		try:
			shutil.rmtree(wd, ignore_errors=True)
		except Exception:  # noqa: BLE001
			pass
	return obs


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--case", required=True, choices=sorted(CASES))
	args = ap.parse_args()
	try:
		_emit(run(args.case))
	except Exception as exc:  # noqa: BLE001 - 一行 JSON 报出去，别让收集器只看到半截
		_emit({
			"ok": False,
			"case": args.case,
			"error": "%s: %s" % (type(exc).__name__, exc),
			"traceback": traceback.format_exc()[-1600:],
		})
		sys.exit(1)


if __name__ == "__main__":
	main()
