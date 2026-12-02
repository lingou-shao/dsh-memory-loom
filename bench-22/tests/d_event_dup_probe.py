#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""D 盘点用：真实库上「同文多来源」是否已经在块里造成错记。

只读——把真实库复制到临时目录再开，原库不动。

判据：
1. 块里是否**同时**出现两行相同文本；
2. `sources()` 给这两行的是否是**同一个** span（即无法区分）；
3. 该 span 对应的是哪一条事件（按 `byEvent` 的 `LIMIT 1` 取到的那条），
   以及块里这两行各自**真正**来自哪条事件（用事件表按同文反查）。

用法：
    python bench-22/tests/d_event_dup_probe.py --db <库> --out <json>
"""

import argparse
import collections
import json
import os
import shutil
import sqlite3
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
	sys.path.insert(0, HERE)

import pref_source as ps  # noqa: E402  （`ps.ls` 就是 loom_system）


def _dup_lines(lines):
	seen = collections.Counter(lines)
	return {text: n for text, n in seen.items() if n > 1}


def run(db, out_path):
	src = os.path.abspath(db)
	wd = tempfile.mkdtemp(prefix="d-dup-")
	copy = os.path.join(wd, "copy.db")
	shutil.copyfile(src, copy)
	for suffix in ("-wal", "-shm"):
		if os.path.exists(src + suffix):
			shutil.copyfile(src + suffix, copy + suffix)

	con = sqlite3.connect("file:%s?mode=ro" % copy.replace("\\", "/"), uri=True)
	sid = con.execute("SELECT session_id FROM sessions LIMIT 1").fetchone()
	sid = "" if sid is None else sid[0]
	con.close()

	client = ps.ls.LoomClient(db=copy, work_dir=wd)
	entry = {"db": src, "sid": sid, "copy": copy}
	try:
		now_ms = ps.ls._ms(ps._iso_at(120))
		block = client.rpc("block", sid=sid, now=now_ms)["text"]
		lines = ps.ls.content_lines(block)
		dups = _dup_lines(lines)
		entry["block_lines"] = len(lines)
		entry["duplicate_line_texts"] = dups

		# 对每个重复文本：问 sources 要 span，再回事件表看它其实对应哪几条
		probe = []
		con = sqlite3.connect("file:%s?mode=ro" % copy.replace("\\", "/"), uri=True)
		for text in list(dups)[:3]:
			spans = client.rpc("sources", sid=sid, lines=[text])["spans"]
			cands = con.execute(
				"""SELECT id, l0_from, l0_to, ended_at, status FROM events
				   WHERE identity_id = 'master' AND (instr(title, ?) > 0 OR instr(?, title) > 0)
				   ORDER BY ended_at DESC""",
				(text, text),
			).fetchall()
			probe.append({
				"text": text,
				"occurrences_in_block": dups[text],
				"sources_spans": spans,
				"event_candidates": [
					{"id": r[0], "l0": [r[1], r[2]], "ended_at": r[3], "status": r[4]} for r in cands
				],
				"candidate_count": len(cands),
				"all_ranges_identical": len({(r[1], r[2]) for r in cands}) <= 1,
			})
		con.close()
		entry["probes"] = probe
	finally:
		client.close()
		shutil.rmtree(wd, ignore_errors=True)

	with open(out_path, "w", encoding="utf-8") as fh:
		json.dump(entry, fh, ensure_ascii=False, indent=1)
	print(json.dumps(entry, ensure_ascii=False)[:1200])
	return entry


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--db", required=True)
	ap.add_argument("--out", required=True)
	args = ap.parse_args()
	run(args.db, args.out)


if __name__ == "__main__":
	main()
