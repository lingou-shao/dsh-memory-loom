# -*- coding: utf-8 -*-
"""架构评估 §3 的先验检验：覆盖率是否随对话长度衰减（用现有读数，不跑新实验）。

用户的推论链：行与轮 1:1（81/81）+ 席位固定恒满（331/392）+ 池子中位 23
  → 覆盖率 ≈ 席位/候选行数 → 应随对话轮数衰减，大致 10/轮数。

预注册判据（用户原话）：
  明显下降 → 结构性问题确认；
  基本持平 → 池子不随轮数增长（窗口截断），推论作废，天花板就是现在这样。

必须排掉的混杂：题型随轮数漂移（实测 M02 implicit 54→68、regular 20→14）。
所以分两层：①全部 legit；②只留最大两个题型 implicit/regular（控制题型）。
两层各按 persona 分开（M01/M02 cutoff_turn 范围不同，合并会出生态谬误）。

口径：覆盖 = cov_union > 0（并集口径，项目在用）；排对照题型；
      会话轮数 = contexts.cutoff_turn；池子行数 = len(ab.union)。
      同时报"按池子行数分桶"——那是公式的直接自变量。

不改产品、不写库。产物落 work/12-A桶抽样/覆盖率衰减检验/。

    python bench-22/probe-coverage-decay.py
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
OUT = os.path.join(WORK, "12-A桶抽样", "覆盖率衰减检验")
CTRL = {"no_due_control", "condition_control"}
CORE = {"implicit", "regular"}


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def median(xs):
    s = sorted(xs)
    n = len(s)
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2


def pearson(xs, ys):
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    num = sum((a - mx) * (b - my) for a, b in zip(xs, ys))
    den = (sum((a - mx) ** 2 for a in xs) * sum((b - my) ** 2 for b in ys)) ** .5
    return num / den if den else 0.0


def ols_slope(xs, ys):
    """cov ~ turn 的 OLS 斜率（每 1000 轮），返回斜率百分点。"""
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    den = sum((a - mx) ** 2 for a in xs)
    return 1000.0 * sum((a - mx) * (b - my) for a, b in zip(xs, ys)) / den if den else 0.0


def slope_boot(xs, ys, n_boot=2000, seed=7):
    """bootstrap 95% CI（按题有放回重抽）。"""
    import random
    rnd = random.Random(seed)
    boots = []
    n = len(xs)
    for _ in range(n_boot):
        idx = [rnd.randrange(n) for _ in range(n)]
        boots.append(ols_slope([xs[i] for i in idx], [ys[i] for i in idx]))
    boots.sort()
    return boots[int(n_boot * .025)], boots[int(n_boot * .975)]


def buckets(rows, key, n_bins=5):
    s = sorted(rows, key=lambda r: r[key])
    n = len(s)
    out = []
    for b in range(n_bins):
        sub = s[b * n // n_bins:(b + 1) * n // n_bins]
        if not sub:
            continue
        out.append(dict(bin=b + 1, key_lo=sub[0][key], key_hi=sub[-1][key], n=len(sub),
                        pool_med=median([r["pool"] for r in sub]),
                        cov_pct=round(100.0 * sum(r["cov"] for r in sub) / len(sub), 1)))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    ap.add_argument("--gold", default=os.path.join(HERE, "work", "gate-why-M02.jsonl"))
    args = ap.parse_args()

    sys.path[:0] = [DATA, os.path.join(os.path.dirname(DATA), "harness")]
    from bench22.release import load_items
    items = {r["id"]: r for r in load_items(DATA)}

    ctx = {}
    for p in ("M01", "M02"):
        for r in jl(os.path.join(args.ctx, p, "contexts.jsonl")):
            ctx[r["id"]] = r
    gold = {r["id"] for r in jl(args.gold)}

    rows = []
    for r in jl(os.path.join(args.ctx, "ab-turns.jsonl")):
        c = ctx[r["id"]]
        pt = items[r["id"]]["probe_type"]
        rows.append(dict(id=r["id"], P=r["id"][:3], turn=c["cutoff_turn"],
                         pool=len(r["union"]), cov=float(r["cov_union"]) > 0,
                         pt=pt, ctrl=pt in CTRL, in_gold=r["id"] in gold))

    legit = [r for r in rows if not r["ctrl"]]
    core = [r for r in legit if r["pt"] in CORE]

    report = dict(
        caveat="覆盖=cov_union>0；排对照；按 persona 分开（cutoff_turn 量纲不同）。题型随轮数漂移，故加 CORE 层控制。",
        n_ab=len(rows), n_legit=len(legit), n_core=len(core),
        probe_type_drift={},
        by_turn={}, by_pool={}, corr={}, trend={},
    )
    for p in ("M01", "M02"):
        early = sorted([r for r in legit if r["P"] == p], key=lambda r: r["turn"])
        h = len(early) // 3
        report["probe_type_drift"][p] = dict(
            early=dict(Counter(r["pt"] for r in early[:h])),
            late=dict(Counter(r["pt"] for r in early[-h:])))

    for tag, src in (("legit", legit), ("core", core)):
        for p in ("M01", "M02"):
            sub = [r for r in src if r["P"] == p]
            report["by_turn"]["%s_%s" % (p, tag)] = buckets(sub, "turn")
            report["by_pool"]["%s_%s" % (p, tag)] = buckets(sub, "pool")
            xs = [r["turn"] for r in sub]
            yc = [float(r["cov"]) for r in sub]
            lo, hi = slope_boot(xs, yc)
            first, last = report["by_turn"]["%s_%s" % (p, tag)][0], \
                          report["by_turn"]["%s_%s" % (p, tag)][-1]
            report["corr"]["%s_%s" % (p, tag)] = dict(
                turn_pool=round(pearson(xs, [r["pool"] for r in sub]), 3),
                turn_cov=round(pearson(xs, yc), 3),
                pool_cov=round(pearson([r["pool"] for r in sub], yc), 3),
                pool_p10_p50_p90=[sorted(r["pool"] for r in sub)[int(len(sub) * q)]
                                  for q in (.1, .5, .9)])
            report["trend"]["%s_%s" % (p, tag)] = dict(
                slope_pp_per_1000turn=round(ols_slope(xs, yc), 2),
                ci95=[round(lo, 2), round(hi, 2)],
                first_bin_cov=first["cov_pct"], last_bin_cov=last["cov_pct"],
                first_last_gap_pp=round(last["cov_pct"] - first["cov_pct"], 1),
                verdict=("下降" if hi < 0 else "上升" if lo > 0 else "判不了/持平"))

    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT, "per-question.jsonl"), "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    for tag in ("legit", "core"):
        for p in ("M01", "M02"):
            k = "%s_%s" % (p, tag)
            print("=== %s by turn ===" % k)
            for b in report["by_turn"][k]:
                print("  b%d %d-%d n=%d pool=%.0f cov=%.1f%%" % (
                    b["bin"], b["key_lo"], b["key_hi"], b["n"], b["pool_med"], b["cov_pct"]))
            print("  corr:", report["corr"][k])
            print("  trend:", report["trend"][k])
    print("\n产物：", OUT)


if __name__ == "__main__":
    main()
