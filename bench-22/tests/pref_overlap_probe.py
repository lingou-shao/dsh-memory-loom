#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""观察：`sources()` 的 facts 分支会不会遮蔽 preferences 的来源。

**只读观察，不改产品、不改 bridge，也不进本轮 patch。** 复核方提的第二个检查点是：
`sources()` 先查 `facts`、命中就 `continue`，所以两类记录同文共存且来源不同时，
preferences 的来源会被遮蔽。修之前先回答两个更前置的问题：

1. 产品的 ingest 路径会不会让同一句偏好同时写进 `facts` 与 `preferences`？
2. 已经跑出来的真实库里，两类记录的文本到底有没有重合？

两个问题都答"不会"的话，这个边界就不该为它加分支。

用法
----
    python bench-22/tests/pref_overlap_probe.py                    # 只跑 ingest 观察
    python bench-22/tests/pref_overlap_probe.py --db A.db --db B.db  # 加真实库统计
"""

import argparse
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


def _ingest_observe():
	"""跑一遍真实 ingest，看产品自己怎么写偏好。"""
	wd = tempfile.mkdtemp(prefix="loom-overlap-")
	db_path = os.path.join(wd, "loom.db")
	first = None
	try:
		first = ps.ls.LoomClient(db=db_path, work_dir=wd)
		sysm = ps._make_system(first, "bench")
		ps._ingest(sysm, ps.TURNS)
		first.close()
		first = None
		con = sqlite3.connect(db_path)
		try:
			prefs = [
				{"id": r[0], "text": r[1], "source_l0": r[2], "active": r[3]}
				for r in con.execute("SELECT id, text, source_l0, active FROM preferences ORDER BY id")
			]
			facts = [
				{"id": r[0], "text": r[1], "kind": r[2], "source_ids": r[3]}
				for r in con.execute("SELECT id, text, kind, source_ids FROM facts ORDER BY id")
			]
		finally:
			con.close()
		return {
			"pref_sentence": ps.TURNS[1][0],
			"preferences_rows": len(prefs),
			"preferences": prefs,
			"facts_rows": len(facts),
			"facts_kind_preference": [f for f in facts if f["kind"] == "preference"],
			"overlap_texts": sorted({p["text"] for p in prefs} & {f["text"] for f in facts}),
		}
	finally:
		if first is not None:
			try:
				first.close()
			except Exception:  # noqa: BLE001
				pass
		shutil.rmtree(wd, ignore_errors=True)


def _real_observe(db_path):
	"""统计一个已存在库：preferences 的规模、NULL 来源占比、与 facts 的文本重合。"""
	con = sqlite3.connect(db_path)
	try:
		con.execute("PRAGMA busy_timeout = 5000")
		prefs = con.execute("SELECT id, text, source_l0 FROM preferences WHERE active = 1").fetchall()
		facts = con.execute("SELECT id, text, source_ids, kind FROM facts").fetchall()
		l0_rows = con.execute("SELECT COUNT(*) FROM l0").fetchone()[0]
		all_prefs = con.execute("SELECT COUNT(*) FROM preferences").fetchone()[0]
		null_src = con.execute("SELECT COUNT(*) FROM preferences WHERE source_l0 IS NULL").fetchone()[0]
		kinds = dict(con.execute("SELECT kind, COUNT(*) FROM facts GROUP BY kind").fetchall())
	finally:
		con.close()

	exact = 0
	substr = 0
	src_diff = 0
	samples = []
	for _pid, ptext, pl0 in prefs:
		hits = [f for f in facts if f[1] and (ptext == f[1])]
		if hits:
			exact += 1
		loose = [f for f in facts if f[1] and (ptext in f[1] or f[1] in ptext)]
		if loose:
			substr += 1
			for fact in loose:
				try:
					ids = json.loads(fact[2] or "[]")
				except Exception:  # noqa: BLE001
					ids = []
				first = ids[0] if ids else None
				if first is not None and pl0 is not None and int(first) != int(pl0):
					src_diff += 1
					if len(samples) < 3:
						samples.append(
							{
								"pref": ptext[:40],
								"pref_source_l0": pl0,
								"fact": fact[1][:40],
								"fact_source_ids": ids,
								"fact_kind": fact[3],
							}
						)
					break
	return {
		"db": db_path,
		"l0_rows": l0_rows,
		"preferences_all": all_prefs,
		"preferences_active": len(prefs),
		"preferences_null_source": null_src,
		"facts_rows": len(facts),
		"facts_by_kind": kinds,
		"exact_text_overlap": exact,
		"substring_overlap": substr,
		"overlap_with_different_source": src_diff,
		"overlap_samples": samples,
	}


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--db", action="append", default=[], help="真实库路径，可重复")
	args = ap.parse_args()
	try:
		payload = {"ingest": _ingest_observe(), "real": [_real_observe(p) for p in args.db]}
		ps._emit(payload)
	except Exception as exc:  # noqa: BLE001
		ps._emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
		sys.exit(1)


if __name__ == "__main__":
	main()
