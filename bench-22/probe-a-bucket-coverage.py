# -*- coding: utf-8 -*-
"""A 桶补丁一：证据轮覆盖判定（机器可判的 C 的一半）。

补丁原文写「l0_from <= t <= l0_to，t 是证据轮」，但 l0_from/to 是 l0 表的
rowid 区间、t 是 turn 号，数域不同。本脚本用与 probe-body-input.py / 
probe-orig-token.py 同源的正确判法：展开 [l0_from, l0_to] 的 rowid，
取每个 rowid 的 turn，判其中是否含证据轮 t。

两种判据都算，打印差异（坐实补丁表述的口径问题）：
  A) 正确：rowid 展开 -> turn 集合，判 t in turns
  B) 补丁字面：l0_from <= t <= l0_to（数域不同，预期系统性偏差）

不判 A/B/C/D，不写标注表。只给：
  - 每题每个证据轮的覆盖状态（正确判据）
  - 全 81 题 + 抽样 30 题的覆盖分布（C 的独立估计）
产物落 work/12-A桶抽样。

  python bench-22/probe-a-bucket-coverage.py
"""

import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset"
)
WORK = "C:/Users/shaoz/Desktop/dsh-memory-loom-work"
OUT = os.path.join(WORK, "12-A桶抽样")
DB = os.path.join(HERE, "work", "db", "M02-5413.db")
GATEWHY = os.path.join(HERE, "work", "gate-why-M02.jsonl")


def jl(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                yield json.loads(line)


def main():
    sys.path[:0] = [DATA, os.path.join(os.path.dirname(DATA), "harness")]
    from bench22.release import load_items  # noqa: E402

    # 81 题 + 抽样 30 题
    a_ids = [r["id"] for r in jl(GATEWHY) if r.get("shared") == 0]
    manifest = json.load(open(os.path.join(OUT, "sample-manifest.json"), encoding="utf-8"))
    pick = set(manifest["pick_anchor"] + manifest["pick_noanchor"])
    items = {r["id"]: r for r in load_items(DATA) if r["id"] in set(a_ids)}

    db = sqlite3.connect(DB)
    l0_turn = {r[0]: r[1] for r in db.execute("SELECT id, turn FROM l0")}
    events = db.execute(
        "SELECT id, l0_from, l0_to, turn_from, turn_to FROM events"
    ).fetchall()
    db.close()

    # 每个 event 覆盖的 turn 集合（正确判据），及其 rowid 区间（补丁字面判据）
    ev_turns = []
    for eid, lo, hi, tf, tt in events:
        turns = set(l0_turn[rid] for rid in range(lo, hi + 1) if rid in l0_turn)
        ev_turns.append((eid, lo, hi, turns, tt))

    rows = []
    for sid in a_ids:
        it = items[sid]
        cut = int(it["cutoff_turn"])
        evs = sorted(int(t) for t in (it.get("evidence_turns") or []))
        per_turn = []
        for t in evs:
            # A) 正确判据
            covering = [(eid, tt) for eid, lo, hi, turns, tt in ev_turns if t in turns]
            covered = bool(covering)
            visible = any(tt is not None and tt <= cut for eid, tt in covering)
            # B) 补丁字面判据（数域不同）
            literal = any(lo <= t <= hi for eid, lo, hi, turns, tt in ev_turns)
            per_turn.append(dict(turn=t, covered=covered, visible_before_cutoff=visible,
                                 n_cover_rows=len(covering), literal_covered=literal))
        n_cov = sum(1 for p in per_turn if p["covered"])
        rows.append(dict(
            id=sid, in_sample=sid in pick, cutoff_turn=cut,
            evidence_turns=evs, n_ev=len(evs), n_covered=n_cov,
            all_uncovered=(n_cov == 0),
            per_turn=per_turn,
        ))

    jl_path = os.path.join(OUT, "机器覆盖判定-81题.jsonl")
    with open(jl_path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    # --- 打印 C 的独立估计 ---
    def report(subset, label):
        n = len(subset)
        unc = sum(1 for r in subset if r["all_uncovered"])
        part = sum(1 for r in subset if 0 < r["n_covered"] < r["n_ev"])
        full = sum(1 for r in subset if r["n_covered"] == r["n_ev"])
        print("%s：%d 题 — 全未覆盖(机器判C) %d (%.1f%%) · 部分覆盖 %d · 全覆盖 %d" % (
            label, n, unc, 100.0 * unc / n if n else 0, part, full))

    report(rows, "全 81 题")
    report([r for r in rows if r["in_sample"]], "抽样 30 题")
    # 分层
    manifest_layer = {i: "有实词锚点" for i in manifest["pick_anchor"]}
    manifest_layer.update({i: "无实词锚点" for i in manifest["pick_noanchor"]})
    for layer in ("有实词锚点", "无实词锚点"):
        sub = [r for r in rows if manifest_layer.get(r["id"]) == layer]
        report(sub, "  " + layer)

    # 口径对照：正确 vs 补丁字面
    mis = sum(1 for r in rows for p in r["per_turn"] if p["covered"] != p["literal_covered"])
    tot_turns = sum(r["n_ev"] for r in rows)
    print("判据对照：正确判据 vs 补丁字面判据，证据轮级不一致 %d/%d (%.1f%%)" % (
        mis, tot_turns, 100.0 * mis / tot_turns if tot_turns else 0))

    # 机器判 C 的题里，抽样的有哪些（这些是补丁一说「不占人工」的）
    samp_unc = [r["id"] for r in rows if r["in_sample"] and r["all_uncovered"]]
    print("抽样 30 题里机器可直接判 C 的：%d 题" % len(samp_unc))
    print("  " + "、".join(samp_unc[:20]))
    print("产物：%s" % jl_path)


if __name__ == "__main__":
    main()
