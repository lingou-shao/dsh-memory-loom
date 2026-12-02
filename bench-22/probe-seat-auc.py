# -*- coding: utf-8 -*-
"""M1：recall 的逐行 score 对「这条是不是证据行」有没有信息（AUC）。

不改产品。走产品真实作答路径：灌历史到 cutoff（含证据轮），把问句作为最后一轮
user turn 灌进去，再 block —— block → recallFor → recall，在 traces 表里留下
ids / scores 两个平行数组（selected + subjective）。

标签：把每个 id 解回 l0 轮次集合，与题库 evidence_turns 有交集即证据行(1)。
score：只用参与排名的 fact: / event: 行；subjective（impression/preference/diary）
不进 selected 排序，尺度也不同，排除。

AUC 用 Mann-Whitney（等价 rank-sum），逐题算再平均；只有同题里同时有正例和
负例才算一题。两个口径：
  - all   全部 fact/event 行
  - fact  仅 fact: 行

    python bench-22/probe-seat-auc.py --out bench-22/work/seat-auc-M02.jsonl --persona M02
"""

import argparse
import json
import os
import sqlite3
import statistics
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset"
)
sys.path.insert(0, DATA)
sys.path.insert(0, os.path.join(os.path.dirname(DATA), "harness"))
sys.path.insert(0, HERE)

from bench22.release import load_histories, load_items  # noqa: E402
from loom_system import LoomClient, _ms  # noqa: E402


def auc_of(pairs):
    """pairs=[(score,label)] → Mann-Whitney AUC；单类返回 None。"""
    pos = [s for s, y in pairs if y == 1]
    neg = [s for s, y in pairs if y == 0]
    if not pos or not neg:
        return None
    wins = 0.0
    for p in pos:
        for n in neg:
            wins += 1.0 if p > n else (0.5 if p == n else 0.0)
    return wins / (len(pos) * len(neg))


def turns_of(ids, db):
    """ids（kind:id）→ {id: set(turn)}；只解 fact/event。"""
    out = {}
    for raw in ids:
        kind, _, num = raw.partition(":")
        if kind not in ("fact", "event") or not num.isdigit():
            continue
        n = int(num)
        got = set()
        if kind == "fact":
            row = db.execute("SELECT source_ids FROM facts WHERE id = ?", (n,)).fetchone()
            if row and row[0]:
                try:
                    for rid in json.loads(row[0]):
                        t = db.execute("SELECT turn FROM l0 WHERE id = ?", (int(rid),)).fetchone()
                        if t:
                            got.add(int(t[0]))
                except (ValueError, TypeError):
                    pass
        else:
            row = db.execute("SELECT l0_from, l0_to FROM events WHERE id = ?", (n,)).fetchone()
            if row and row[0] is not None:
                lo, hi = int(row[0]), int(row[1] if row[1] is not None else row[0])
                for t in db.execute("SELECT DISTINCT turn FROM l0 WHERE id BETWEEN ? AND ?", (lo, hi)):
                    got.add(int(t[0]))
        out[raw] = got
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--persona", default="M02")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--cov-min", type=float, default=0.0,
                    help="只跑 ab-turns 的 cov_union >= 这个值的题（确认标签时用 1.0）")
    ap.add_argument("--ids", default="", help="只跑这些 id（逗号分隔），用于定点确认")
    args = ap.parse_args()

    items = [i for i in load_items(DATA) if i.get("split") == "dev" and i.get("persona") == args.persona]
    hist = load_histories(DATA)[args.persona]
    # 与 ab-turns.jsonl 同批：只测有证据轮、截止时可见的题
    CTX = os.path.join(HERE, "work", "ctx-0279", args.persona, "contexts.jsonl")
    cuts = {}
    if os.path.exists(CTX):
        for line in open(CTX, encoding="utf-8"):
            if line.strip():
                r = json.loads(line)
                cuts[r["id"]] = int(r["cutoff_turn"])
    ev_by_id = {}
    cov_by_id = {}
    AB = os.path.join(HERE, "work", "ctx-0279", "ab-turns.jsonl")
    if os.path.exists(AB):
        for line in open(AB, encoding="utf-8"):
            if line.strip():
                r = json.loads(line)
                if r["id"].startswith(args.persona):
                    ev_by_id[r["id"]] = [int(t) for t in (r.get("evidence") or [])]
                    cov_by_id[r["id"]] = r.get("cov_union")

    only_ids = set(x for x in args.ids.split(",") if x.strip())
    todo = sorted(
        [i for i in items
         if i["id"] in cuts and ev_by_id.get(i["id"])
         and (cov_by_id.get(i["id"]) or 0) >= args.cov_min
         and (not only_ids or i["id"] in only_ids)],
        key=lambda x: (cuts[x["id"]], x["id"]),
    )
    if args.limit:
        todo = todo[: args.limit]

    client = LoomClient()
    pos = 0
    t0 = time.time()
    results = []
    for n, it in enumerate(todo, 1):
        cut = cuts[it["id"]]
        ev = set(ev_by_id[it["id"]])
        while pos < cut:
            t = dict(hist[pos])
            client.rpc("turn", sid=args.persona, user=t["user"], assistant=t["assistant"], at=_ms(t["time"]))
            pos += 1
        now = _ms(it["now"])
        # 问句作为最后一轮灌入 → recallFor 用它当 query
        client.rpc("turn", sid=args.persona, user=it["question"], assistant="", at=now)
        client.rpc("block", sid=args.persona, now=now)

        db = sqlite3.connect("file:%s?mode=ro" % client.db.replace("\\", "/"), uri=True)
        try:
            row = db.execute(
                "SELECT detail FROM traces WHERE operation='recall' ORDER BY at DESC LIMIT 1"
            ).fetchone()
            if row is None:
                continue
            d = json.loads(row[0])
            ids = d.get("ids", [])
            scores = d.get("scores", [])
            tmap = turns_of(ids, db)
        finally:
            db.close()

        pairs_all, pairs_fact = [], []
        for raw, sc in zip(ids, scores):
            if raw not in tmap:  # subjective 或没解出来
                continue
            y = 1 if (tmap[raw] & ev) else 0
            pairs_all.append((float(sc), y))
            if raw.startswith("fact:"):
                pairs_fact.append((float(sc), y))
        a_all = auc_of(pairs_all)
        a_fact = auc_of(pairs_fact)
        results.append({
            "id": it["id"], "cut": cut, "n_ev": len(ev),
            "cov_union": cov_by_id.get(it["id"]),
            "n_ranked": len(pairs_all), "n_pos": sum(y for _, y in pairs_all),
            "n_fact": len(pairs_fact), "auc_all": a_all, "auc_fact": a_fact,
        })
        if n % 40 == 0:
            print("%s %d/%d  %.0fs" % (args.persona, n, len(todo), time.time() - t0), flush=True)

    client.close()

    with open(args.out, "a", encoding="utf-8") as fh:
        for r in results:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    aa = [r["auc_all"] for r in results if r["auc_all"] is not None]
    af = [r["auc_fact"] for r in results if r["auc_fact"] is not None]
    print("\n%s 题 %d（同时有正/负例的） · %.0fs" % (args.persona, len(aa), time.time() - t0))
    print("  总行 AUC  : n=%d  mean=%.4f  median=%.4f  >0.55 的题=%d  <0.45 的题=%d" % (
        len(aa), statistics.mean(aa) if aa else float("nan"),
        statistics.median(aa) if aa else float("nan"),
        sum(1 for a in aa if a > 0.55), sum(1 for a in aa if a < 0.45)))
    print("  仅事实 AUC: n=%d  mean=%.4f  median=%.4f  >0.55 的题=%d  <0.45 的题=%d" % (
        len(af), statistics.mean(af) if af else float("nan"),
        statistics.median(af) if af else float("nan"),
        sum(1 for a in af if a > 0.55), sum(1 for a in af if a < 0.45)))
    # 参与排名行的规模：判断 trace 够不够 top-20
    nr = [r["n_ranked"] for r in results]
    print("  参与排名行数：中位 %.0f  p90 %.0f  max %d" % (
        statistics.median(nr), sorted(nr)[int(len(nr) * 0.9)], max(nr)))
    print("  逐题产物 %s" % os.path.relpath(args.out, os.path.dirname(HERE)))


if __name__ == "__main__":
    main()
