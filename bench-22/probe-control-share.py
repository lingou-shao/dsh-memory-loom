# -*- coding: utf-8 -*-
"""对照题占比与覆盖率交叉表（用户 2026-11-18「A桶首轮-口径裁决与收口」§5 的便宜查法）。

要回答两件事：
  1. 对照题（probe_type ∈ {no_due_control, condition_control}）在 323 题里占多少？
     A 桶里是 16/81 = 19.8%，但那是 shared=0 字面口径抽出来的子集，不代表全语料。
  2. 覆盖率是不是在给「不该浮现」记正分？把 cov>0 按对照/非对照拆开看就知道。

口径（钉死，别再用 >=1）：
  - 323 = work/gate-why-M02.jsonl 的 id 集合（有证据行且截止前可见），与 orig-token-M02.jsonl 同一批。
  - 628 = work/ctx-0279/ab-turns.jsonl 全集。
  - 覆盖 = cov_union > 0（并集口径，628 上为 321/628 = 51.1%）；
           cov_base > 0（老口径，628 上为 237/628 = 37.7%）。
    cov_union >= 1 只有 157/628 = 25.0%，不是项目在用的口径。

不改产品、不写库、不重跑取数。产物落 work/12-A桶抽样/对照题占比-323/。

    python bench-22/probe-control-share.py
"""

import argparse
import json
import os
import sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset")
WORK = "C:/Users/shaoz/Desktop/dsh-memory-loom-work"
OUT = os.path.join(WORK, "12-A桶抽样", "对照题占比-323")
CTRL = {"no_due_control", "condition_control"}


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def share(ids, items, label):
    ids = list(ids)
    c = sum(1 for i in ids if items.get(i, {}).get("probe_type") in CTRL)
    return dict(label=label, n=len(ids), control=c,
                pct=round(100.0 * c / len(ids), 2) if ids else None)


def covtab(rows, items, col, label):
    parts = {}
    for tag, sub in (
        ("control", [r for r in rows if items.get(r["id"], {}).get("probe_type") in CTRL]),
        ("legit", [r for r in rows if items.get(r["id"], {}).get("probe_type") not in CTRL]),
        ("all", rows),
    ):
        hit = sum(1 for r in sub if float(r[col]) > 0)
        parts[tag] = dict(hit=hit, n=len(sub),
                          pct=round(100.0 * hit / len(sub), 2) if sub else None)
    chit = parts["control"]["hit"]
    ahit = parts["all"]["hit"]
    parts["control_share_of_numerator_pct"] = round(100.0 * chit / ahit, 2) if ahit else None
    return dict(metric=col, label=label, **parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    ap.add_argument("--gold", default=os.path.join(HERE, "work", "gate-why-M02.jsonl"))
    ap.add_argument("--manifest", default=os.path.join(
        WORK, "12-A桶抽样", "sample-manifest.json"))
    args = ap.parse_args()

    sys.path[:0] = [DATA, os.path.join(os.path.dirname(DATA), "harness")]
    from bench22.release import load_items
    items = {r["id"]: r for r in load_items(DATA)}

    gold = {r["id"] for r in jl(args.gold)}
    ab = jl(os.path.join(args.ctx, "ab-turns.jsonl"))
    ab_ids = {r["id"] for r in ab}
    manifest = json.load(open(args.manifest, encoding="utf-8"))
    a81 = set(manifest["a_ids"])

    universes = [
        share(items, items, "全题库 (809)"),
        share([i for i in items if i.startswith("M02-")], items, "M02 全量 (392)"),
        share(ab_ids, items, "628 并集全集"),
        share(gold, items, "323 gold 集"),
        share(a81, items, "A 桶 81"),
    ]

    summary = dict(
        control_labels=sorted(CTRL),
        universes=universes,
        probe_type_323=dict(Counter(items[i].get("probe_type") for i in gold)),
        cov_323=[covtab([r for r in ab if r["id"] in gold], items, c, "323 gold 集")
                 for c in ("cov_union", "cov_base")],
        cov_628=[covtab(ab, items, c, "628 并集全集")
                 for c in ("cov_union", "cov_base")],
        caveat="cov 用 >0（项目口径）；>=1 不是项目口径，别混。对照题覆盖为 0 只说明诱饵事实没进提示词，不等于模型答案一定对。",
    )

    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "summary.json"), "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT, "per-question.jsonl"), "w", encoding="utf-8") as fh:
        for r in ab:
            pt = items.get(r["id"], {}).get("probe_type")
            fh.write(json.dumps(dict(
                id=r["id"], probe_type=pt, control=pt in CTRL,
                in_gold323=r["id"] in gold, in_a81=r["id"] in a81,
                cov_union=float(r["cov_union"]), cov_base=float(r["cov_base"]),
            ), ensure_ascii=False) + "\n")

    for u in universes:
        print("%-16s n=%3d ctrl=%2d  %.1f%%" % (u["label"], u["n"], u["control"], u["pct"]))
    print()
    for block in (summary["cov_323"], summary["cov_628"]):
        for t in block:
            print("%-10s %-16s ctrl %d/%d=%.1f%% | legit %d/%d=%.1f%% | 对照占分子 %.1f%%" % (
                t["label"], t["metric"],
                t["control"]["hit"], t["control"]["n"], t["control"]["pct"],
                t["legit"]["hit"], t["legit"]["n"], t["legit"]["pct"],
                t["control_share_of_numerator_pct"]))
    print("\n逐题产物：", os.path.join(OUT, "per-question.jsonl"))


if __name__ == "__main__":
    main()
