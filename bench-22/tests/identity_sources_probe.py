#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""C 的多身份反例验证：`sources()` 把身份选错了。

疑点在 `bench-22/loom-bridge.mjs`：

    const who = (db.prepare('SELECT identity_id FROM events LIMIT 1').get() ?? {}).identity_id ?? 'master';

（上面是**改前**实现。v3 起改成 `SELECT identity_id FROM sessions WHERE session_id = ?`，
查不到才回退 `master`；本探针就是用来判这个改动到底有没有把身份判对。）

两个问题必须分开看：

1. 没有 `ORDER BY`，取哪一行不由代码决定（实测走 `events_identity` 覆盖索引，取到的是
   `identity_id` 字典序最小的那个，与插入顺序无关）；
2. **更根本的是它绕开了 `msg.sid`**。`sources(msg)` 的入参**有** `sid`
   （`bench-22/loom_system.py:702` 就是 `rpc("sources", sid=self.sid, …)`，`rpc()` 把
   `**kw` 直接并进 payload），只是这里没读，转去 `events` 里抓一行猜。参数已经在手上
   却被忽略——所以加 `ORDER BY` 只能让错得稳定，不能让它对。

反例要证明的是第 2 点。

构造
----
两个身份各自一个会话、各自灌自己的轮次：

- `friend1` 6 轮，偏好原话在**第 3 轮**；
- `master` 2 轮，偏好原话在**第 2 轮**。

轮次数故意不等：bug 里 `who` 恒等于 `identity_id` 字典序最小的 `friend1`，于是
**master 是受害方**——master 那行偏好会被记到 `friend1` 的第 3 轮上（`same_text`），
或干脆查不到（`distinct`）。而 `master` 只有 2 轮，**第 3 轮及以后是 `friend1` 独占的**，
所以「master 的 `used_turns` 里出现 3」就是一个不需要辩解的硬信号。

偏好为什么恰好放在第 3 轮 / 第 2 轮：`memory_search` 的 `#L` 检索窗口实测是**尾部 3 轮**
（`friend1` 拿到 `#L7-12`，覆盖第 4–6 轮；`master` 只有 2 轮，检索段直接为空 `[]`，
`prompt_spans` 里没有任何区间）。两种情况偏好行都在窗口之外 ——
「`used_turns` 含自己的偏好轮」才只可能来自常驻块的 `sources` 回查，而不是检索段顺手带进来。
这条由两条守卫一起钉住：前提 `prompt_covers_own_pref_l0 == False`，
结论 `ret_pref_turn_from_block_only == True`（四组八条全绿）。

两档：

- `distinct`：两个身份各有一条**不同文**的偏好 → 受害方 **漏记**；
- `same_text`：两个身份有**同文**偏好、来源不同行 → 受害方 **串记**
  （记到别人的轮次上，比漏记更糟）。

每个身份走完整链路：`block` → `content_lines` → `sources` → `usedTurns`，
外加一次真正的 `LoomSystem.retrieve()`，确认错误来源确实沿产品封装传到 `used_turns`。

用法
----
    python bench-22/tests/identity_sources_probe.py
    python bench-22/tests/identity_sources_probe.py --out 结果.json

环境变量 `LOOM_BRIDGE` / `LOOM_SYSTEM_DIR` 会被 `loom_system` 在 import 期读取，
所以改前 / 改后必须**一进程一次**跑，不能同进程换值（换了会被静默忽略）。
"""

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
	sys.path.insert(0, HERE)

import pref_source as ps  # noqa: E402

PROBE_VERSION = "v2"

TS = 1756688400000
SID_FRIEND = "bench-friend"
SID_MASTER = "bench"
ID_FRIEND = "friend1"

# 两个身份的对话内容互不重叠，避免文本层面互相撞车。
# friend 6 轮、偏好第 3 轮：`memory_search` 给的 `#L` 窗口是**尾部 3 轮**（实测恒为最后 6 行），
# 所以偏好必须落在窗口之外，`used_turns` 里出现第 3 轮才只能归因于常驻块回查。
FRIEND_TURNS = [
	("我最近在学着做菜，先从简单的开始", "听起来不错，想先做哪道？"),
	("我周末一般在家待着，不太出门", "那你周末想吃点什么？"),
	("我不吃香菜，闻到就难受", "记住了，以后不放香菜。"),
	("我在看量子计算的材料，退相干时间是个关键指标", "超导体系的相干时间通常在百微秒量级。"),
	("那离子阱呢，它的相干时间长一些吗", "离子阱可以到秒级，但门速度慢。"),
	("我平时喝茶比较多，咖啡喝得少", "茶也分很多种，你常喝哪种？"),
]
# master 只有 2 轮：**所以第 3 轮及以后是 friend 独占的**。受害方（master）被错记到
# friend 的第 3 轮上时，「`used_turns` 里出现 3」就是不需要辩解的硬信号。
MASTER_TURNS = [
	("我养了只猫，叫团子", "团子多大啦？"),
	("我睡前必须听白噪音", "哪种白噪音，雨声还是风扇？"),
]
FRIEND_PREF = "我不吃香菜，闻到就难受"
MASTER_PREF = "我睡前必须听白噪音"
FRIEND_PREF_TURN = 3
MASTER_PREF_TURN = 2
# 检索问题各自指向**另一轮**（friend 指向第 1 轮、master 指向第 1 轮），确保 `#L` 窗口
# 不覆盖各自的偏好轮——否则 `used_turns` 含自己的偏好轮是窗口带进来的，改前也绿。
FRIEND_QUESTION = "我最近学着做菜，先做哪道比较简单"
MASTER_QUESTION = "我家猫总在凌晨跑酷，正常吗"


def _setup_identity(db_path):
	"""预置一个朋友身份，并把 `bench-friend` 这个会话绑到它上面。

	产品在 `identityForSession` 里做的是「会话没绑定就绑 master」，所以只要先把这个会话
	绑好，之后 `turn('bench-friend', …)` 写出来的 l0 / events / facts 就都归 `friend1`。
	"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		con.execute(
			"INSERT INTO identities (id, name, role, status, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)",
			(ID_FRIEND, "朋友", "friend", "active", TS, TS),
		)
		con.execute(
			"INSERT INTO sessions (session_id, identity_id, started_at, last_active_at) VALUES (?, ?, ?, ?)",
			(SID_FRIEND, ID_FRIEND, TS, TS),
		)
		con.commit()
	finally:
		con.close()


def _clean_derived(db_path):
	"""清掉产品自抽的 facts / impressions / diary，**保留 events / l0 / preferences**。

	facts 必须清：产品 ingest 会把偏好原话同时写进 `facts(kind=preference)`，而
	`sources()` 的 facts 分支本来就能查到它——不清的话「偏好有没有来源」改前也是绿的，
	测不出本问题（尺子朝好里偏）。

	events 保留：反例现场就是「`who` 从 events 取」，清了反而落回默认 `'master'`，
	测不到真实取值。
	"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		counts = {}
		for table in ("facts", "impressions", "diary"):
			counts[table] = con.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0]
			con.execute("DELETE FROM %s" % table)
		con.commit()
		return counts
	finally:
		con.close()


def _insert_pref(db_path, identity_id, text, source_l0):
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		con.execute(
			"INSERT INTO preferences (identity_id, text, tokens, source_l0, created_at, active) VALUES (?, ?, ?, ?, ?, 1)",
			(identity_id, text, text, source_l0, TS),
		)
		con.commit()
	finally:
		con.close()


def _l0_of_turn(db_path, identity_id, turn):
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		row = con.execute(
			"SELECT id FROM l0 WHERE identity_id = ? AND turn = ? AND role = 'user' ORDER BY id LIMIT 1",
			(identity_id, turn),
		).fetchone()
	finally:
		con.close()
	if row is None:
		raise RuntimeError("%s 的第 %d 轮没有 user 行" % (identity_id, turn))
	return int(row[0])


def _turn_owners(db_path):
	"""`turn → 拥有该轮次的身份列表`。用来判断某个轮次号是不是某一方独占。"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		rows = con.execute("SELECT turn, identity_id FROM l0 GROUP BY turn, identity_id").fetchall()
	finally:
		con.close()
	out = {}
	for turn, iid in rows:
		out.setdefault(int(turn), []).append(iid)
	return {t: sorted(v) for t, v in out.items()}


def _inspect(db_path):
	"""**基线诊断**：这些字段描述的是原始查询（`events LIMIT 1`）的口径。

	不要把它当成「运行期实际用的 who」来读——变体（带 `ORDER BY` 那些）跑起来以后，
	代码里的 `who` 已经不是这条查询算出来的值了。实际取值请看 `probes[*]` 的行为反推
	（`first_span_l0_owner` / `span_covers_own_pref`）。
	"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		who = con.execute("SELECT identity_id FROM events LIMIT 1").fetchone()
		plan = [r[3] for r in con.execute("EXPLAIN QUERY PLAN SELECT identity_id FROM events LIMIT 1")]
		dist = con.execute("SELECT identity_id, COUNT(*) FROM events GROUP BY identity_id").fetchall()
		l0dist = con.execute("SELECT identity_id, COUNT(*) FROM l0 GROUP BY identity_id").fetchall()
		prefs = con.execute("SELECT identity_id, text, source_l0 FROM preferences ORDER BY id").fetchall()
		# 修法可行性（只验证查询，不改代码）：会话 → 身份在 sessions 表里是有记录的
		sessions = con.execute("SELECT session_id, identity_id FROM sessions ORDER BY session_id").fetchall()
	finally:
		con.close()
	return {
		"note": "基线诊断：以下 who_* 描述原始 `SELECT identity_id FROM events LIMIT 1`，不等于变体运行期实际取值",
		"baseline_diag_who_from_events_limit1": None if who is None else who[0],
		"baseline_diag_who_query_plan": plan,
		"events_by_identity": [[r[0], r[1]] for r in dist],
		"l0_by_identity": [[r[0], r[1]] for r in l0dist],
		"preferences": [{"identity_id": r[0], "text": r[1], "source_l0": r[2]} for r in prefs],
		"sessions": [[r[0], r[1]] for r in sessions],
	}


def _build(order, same_text):
	"""order: ("friend", "master") 或反过来；same_text: 两个身份是否用同一条偏好文本。"""
	wd = tempfile.mkdtemp(prefix="loom-ident-")
	db_path = os.path.join(wd, "loom.db")
	# 第一次开：建表（此时还没有 identities / sessions 行）
	ps.ls.LoomClient(db=db_path, work_dir=wd).close()
	_setup_identity(db_path)
	# 第二次开：按指定顺序灌两个身份
	client = ps.ls.LoomClient(db=db_path, work_dir=wd)
	try:
		for name in order:
			sid = SID_FRIEND if name == "friend" else SID_MASTER
			turns = FRIEND_TURNS if name == "friend" else MASTER_TURNS
			ps._ingest(ps._make_system(client, sid), turns)
	finally:
		client.close()
	cleaned = _clean_derived(db_path)
	master_text = FRIEND_PREF if same_text else MASTER_PREF
	_insert_pref(db_path, ID_FRIEND, FRIEND_PREF, _l0_of_turn(db_path, ID_FRIEND, FRIEND_PREF_TURN))
	_insert_pref(db_path, "master", master_text, _l0_of_turn(db_path, "master", MASTER_PREF_TURN))
	return {
		"work_dir": wd,
		"db": db_path,
		"order": list(order),
		"same_text": same_text,
		"cleaned": cleaned,
		"db_inspect": _inspect(db_path),
	}


def _probe_one(client, sysm, entry, sid, iid, pref_text, question):
	"""一个身份的全链路：block → sources → usedTurns，再跑一次真实 retrieve。"""
	now_ms = ps.ls._ms(ps._iso_at(120))
	block = client.rpc("block", sid=sid, now=now_ms)["text"]
	lines = ps.ls.content_lines(block)
	spans = client.rpc("sources", sid=sid, lines=lines)["spans"] if lines else []
	turns = client.rpc("usedTurns", sid=sid, spans=spans)["turns"] if spans else []

	other_iid = "master" if iid == ID_FRIEND else ID_FRIEND
	con = sqlite3.connect(entry["db"])
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		row = con.execute(
			"SELECT source_l0 FROM preferences WHERE identity_id = ? AND text = ? ORDER BY id LIMIT 1",
			(iid, pref_text),
		).fetchone()
		other_row = con.execute(
			"SELECT source_l0 FROM preferences WHERE identity_id = ? ORDER BY id LIMIT 1",
			(other_iid,),
		).fetchone()
		want_l0 = None if row is None else int(row[0])
		other_l0 = None if other_row is None else int(other_row[0])
		# 这条 l0 行到底属于谁：串记时 span 会指向另一个身份的行
		span_owner = None
		if spans:
			lo = min(int(s[0]) for s in spans)
			got = con.execute("SELECT identity_id FROM l0 WHERE id = ?", (lo,)).fetchone()
			span_owner = None if got is None else got[0]
		# 自己 / 对方偏好来源各自落在第几轮
		own_turn = None
		if want_l0 is not None:
			got = con.execute("SELECT turn FROM l0 WHERE id = ?", (want_l0,)).fetchone()
			own_turn = None if got is None else int(got[0])
		other_turn = None
		if other_l0 is not None:
			got = con.execute("SELECT turn FROM l0 WHERE id = ?", (other_l0,)).fetchone()
			other_turn = None if got is None else int(got[0])
	finally:
		con.close()

	# 完整封装链路：真实 `LoomSystem.retrieve()`
	ret = sysm.retrieve(question, ps._iso_at(120), cutoff_turn=entry["turn_counts"][iid])
	prompt_spans = [
		[int(a), int(b or a)] for a, b in ps.ls.re.findall(r"#L(\d+)(?:-(\d+))?", ret.prompt)
	]
	ret_turns = [int(t) for t in ret.used_turns]
	owners = entry["turn_owners"]
	# 「对方独占的轮次」：只有在轮次号互不重叠时才是硬信号
	other_only = sorted(
		t for t, who in owners.items() if who == [other_iid] and t in ret_turns
	)
	return {
		"sid": sid,
		"identity": iid,
		"other_identity": other_iid,
		"pref_text": pref_text,
		"pref_source_l0": want_l0,
		"other_pref_source_l0": other_l0,
		"own_pref_turn": own_turn,
		"other_pref_turn": other_turn,
		"block_has_pref": pref_text in block,
		"block_lines": lines,
		"sources_spans": spans,
		"used_turns": turns,
		"span_covers_own_pref": bool(
			want_l0 is not None and any(int(s[0]) <= want_l0 <= int(s[-1]) for s in spans)
		),
		"first_span_l0_owner": span_owner,
		# —— retrieve 侧 ——
		"question": question,
		"prompt_spans": prompt_spans,
		"prompt_covers_own_pref_l0": bool(
			want_l0 is not None and any(lo <= want_l0 <= hi for lo, hi in prompt_spans)
		),
		"ret_used_turns": ret_turns,
		"ret_own_pref_turn_present": bool(own_turn is not None and own_turn in ret_turns),
		# 归因守卫：`used_turns` 里那一轮**必须只能来自常驻块回查**。若检索段 #L 窗口
		# 本来就把偏好行圈进去了，那 `ret_own_pref_turn_present` 改前也是绿的（假绿）。
		"ret_pref_turn_from_block_only": bool(
			own_turn is not None
			and own_turn in ret_turns
			and not any(lo <= want_l0 <= hi for lo, hi in prompt_spans)
		),
		"ret_other_only_turns": other_only,
		"ret_prompt_has_pref": pref_text in ret.prompt,
	}


def _probe(entry):
	client = ps.ls.LoomClient(db=entry["db"], work_dir=entry["work_dir"])
	entry["turn_counts"] = {ID_FRIEND: len(FRIEND_TURNS), "master": len(MASTER_TURNS)}
	entry["turn_owners"] = _turn_owners(entry["db"])
	out = []
	try:
		master_text = FRIEND_PREF if entry["same_text"] else MASTER_PREF
		for sid, iid, pref_text, question in (
			(SID_FRIEND, ID_FRIEND, FRIEND_PREF, FRIEND_QUESTION),
			(SID_MASTER, "master", master_text, MASTER_QUESTION),
		):
			out.append(
				_probe_one(client, ps._make_system(client, sid), entry, sid, iid, pref_text, question)
			)
	finally:
		client.close()
	entry["probes"] = out
	# 谁的自查偏好行被正确覆盖，谁就是 bridge 实际选中的 `who`。
	# 不去读 bridge 的变量（读不到），用行为反推——判据落在「真实输出」而不是「源码写法」上。
	entry["inferred_who"] = [p["identity"] for p in out if p["span_covers_own_pref"]]
	return entry


def run():
	result = {"probe_version": PROBE_VERSION, "runs": []}
	# 臂归属指纹：`BRIDGE` 是 `loom_system` 在 import 期定下的模块常量，所以这里读到的
	# 就是**本进程真正会跑的**那一份。带着哈希交回去，复核方不必相信调用方说的臂名。
	bridge_path = os.path.abspath(ps.ls.BRIDGE)
	with open(bridge_path, "rb") as fh:
		bridge_bytes = fh.read()
	result["bridge"] = {
		"path": bridge_path,
		"sha256": hashlib.sha256(bridge_bytes).hexdigest(),
		"bytes": len(bridge_bytes),
	}
	result["bench22"] = ps.BENCH22_MODE
	for same_text in (False, True):
		for order in (("friend", "master"), ("master", "friend")):
			entry = _build(order, same_text)
			entry.pop("turn_counts", None)
			try:
				result["runs"].append(_probe(entry))
			finally:
				shutil.rmtree(entry.pop("work_dir"), ignore_errors=True)
	return result


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--out", default="", help="把结果写到这个文件（UTF-8 JSON）")
	args = ap.parse_args()
	try:
		payload = run()
		if args.out:
			with open(args.out, "w", encoding="utf-8") as fh:
				json.dump(payload, fh, ensure_ascii=False, indent=1)
		ps._emit(payload)
	except Exception as exc:  # noqa: BLE001
		ps._emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
		sys.exit(1)


if __name__ == "__main__":
	main()
