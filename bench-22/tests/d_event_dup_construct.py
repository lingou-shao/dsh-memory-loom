#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""D 盘点用：同标题、不同来源区间的两条事件同时进块，`sources()` 是否区分。

只读于产品代码：不改 `lib/`、不改 bridge、不改适配器。这里只
1) 建一个临时库并灌 6 轮对话；
2) 往 `events` 插两条**同标题、不同 l0 区间**的事件（模拟真实库里
   「小满，见信如晤——。」重复 251 次那种形态）；
3) 调真实 `block` → `content_lines` → `sources`，看两行拿到的是不是同一个 span。

用法：
    python bench-22/tests/d_event_dup_construct.py --out <json>
"""

import argparse
import json
import os
import sqlite3
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
	sys.path.insert(0, HERE)

import pref_source as ps  # noqa: E402

TURNS = [
	("我最近在学着做菜，先从简单的开始", "听起来不错，想先做哪道？"),
	("我周末一般在家待着，不太出门", "那你周末想吃点什么？"),
	("我在看量子计算的材料，退相干时间是个关键指标", "超导体系的相干时间通常在百微秒量级。"),
	("那离子阱呢，它的相干时间长一些吗", "离子阱可以到秒级，但门速度慢。"),
	("我平时喝茶比较多，咖啡喝得少", "茶也分很多种，你常喝哪种？"),
	("今天有点困，先睡了", "好，早点休息。"),
]
TITLE = "小满，见信如晤——。"
SID = "bench-dup"


def _insert_event(con, identity, session, title, l0_from, l0_to, ended_at):
	cols = {r[1]: r for r in con.execute("PRAGMA table_info(events)")}
	row = {
		"identity_id": identity,
		"session_id": session,
		"title": title,
		"summary": title,
		"tokens": title,
		"started_at": ended_at - 1000,
		"ended_at": ended_at,
		"turn_from": 1,
		"turn_to": 1,
		"l0_from": l0_from,
		"l0_to": l0_to,
		"created_at": ended_at,
	}
	keys = [k for k in row if k in cols]
	sql = "INSERT INTO events (%s) VALUES (%s)" % (",".join(keys), ",".join("?" * len(keys)))
	cur = con.execute(sql, [row[k] for k in keys])
	return cur.lastrowid


def run(out_path):
	wd = tempfile.mkdtemp(prefix="d-dup-build-")
	db = os.path.join(wd, "loom.db")
	ps.ls.LoomClient(db=db, work_dir=wd).close()
	client = ps.ls.LoomClient(db=db, work_dir=wd)
	entry = {"db": db, "sid": SID, "title": TITLE}
	try:
		ps._ingest(ps._make_system(client, SID), TURNS)
		# 取两轮的 l0 行号：第 1 轮（早）与第 5 轮（晚）
		con = sqlite3.connect(db)
		rows = con.execute(
			"SELECT id, turn FROM l0 WHERE session_id = ? ORDER BY id", (SID,)
		).fetchall()
		by_turn = {}
		for rid, turn in rows:
			by_turn.setdefault(turn, []).append(rid)
		early = (min(by_turn[1]), max(by_turn[1]))
		late = (min(by_turn[5]), max(by_turn[5]))
		now_ms = ps.ls._ms(ps._iso_at(120))
		id_early = _insert_event(con, "master", SID, TITLE, early[0], early[1], now_ms - 20000)
		id_late = _insert_event(con, "master", SID, TITLE, late[0], late[1], now_ms - 10000)
		# 灌轮会为每轮生成一条事件；只留我插的两条，块才会走
		# `recentEvents(3)` 兜底把「同标题两条」一起端出来。
		con.execute("DELETE FROM events WHERE id NOT IN (?, ?)", (id_early, id_late))
		con.commit()
		# 确认两条都在、且区间不同
		entry["events"] = [
			{"id": r[0], "l0": [r[1], r[2]], "ended_at": r[3]}
			for r in con.execute(
				"SELECT id, l0_from, l0_to, ended_at FROM events WHERE title = ? ORDER BY ended_at",
				(TITLE,),
			)
		]
		con.close()

		block = client.rpc("block", sid=SID, now=now_ms)["text"]
		lines = ps.ls.content_lines(block)
		dup = [ln for ln in lines if ln.startswith(TITLE)]
		entry["block_lines"] = len(lines)
		entry["dup_lines_in_block"] = len(dup)
		entry["dup_line_text"] = dup[0] if dup else None
		entry["sources_all_lines"] = client.rpc("sources", sid=SID, lines=lines)["spans"] if lines else []
		entry["sources_one_dup"] = client.rpc("sources", sid=SID, lines=[dup[0]])["spans"] if dup else []
		if len(dup) >= 2:
			entry["sources_two_dup"] = client.rpc("sources", sid=SID, lines=[dup[0], dup[1]])["spans"]
	finally:
		client.close()

	with open(out_path, "w", encoding="utf-8") as fh:
		json.dump(entry, fh, ensure_ascii=False, indent=1)
	print(json.dumps(entry, ensure_ascii=False)[:1500])
	return entry


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--out", required=True)
	args = ap.parse_args()
	run(args.out)


if __name__ == "__main__":
	main()
