# -*- coding: utf-8 -*-
"""z=(s-λ)/√λ 判据 vs containment：同召回点比精度 + 按问句长度分档诊断。

不改产品、不改原探针。 borrowed loader from probe-gate-why.py。
口径沿用 gate-why：每题取 gold 里按 (hit, contained, solid) 最好的那条证据行。
注意：best 按 contained 选，对 contained 有利、对 z 保守——若 z 仍胜则结论更强。

λ = Σ_{t∈q} df_t / N （N=l0 行数，df 来自 l0_vocab 终态快照）
z = (s - λ)/√λ
idf_ratio = Σ_{t∈shared} log(N/df_t) / Σ_{t∈q} log(N/df_t)

python bench-22/probe-gate-z.py --db bench-22/work/db/M02-5413.db --persona M02
"""

import argparse
import json
import math
import os
import statistics
from importlib.machinery import SourceFileLoader

HERE = os.path.dirname(os.path.abspath(__file__))
_lib = SourceFileLoader("bsim", os.path.join(HERE, "probe-body-sim.py")).load_module()
tokens_of = _lib.tokens_of
loose_match = _lib.loose_match
jl = _lib.jl


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--persona", default="M02")
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    ap.add_argument("--out", default="C:/Users/shaoz/Desktop/dsh-memory-loom-work/09-读数-2.2/gate-z-M02.jsonl")
    args = ap.parse_args()

    db = os.path.abspath(args.db)
    con = _lib.sqlite3.connect(db)
    N = con.execute("select count(*) from l0").fetchone()[0]
    df = dict(con.execute("select term, doc from l0_vocab").fetchall())
    events = con.execute(
        "select id, title, summary, aliases, turn_from, turn_to from events"
    ).fetchall()
    con.close()
    ev_row = {}
    for eid, title, summary, aliases, tf, tt in events:
        ev_row[eid] = dict(
            id=eid, text="%s：%s" % (title or "", summary or ""),
            aliases=aliases or "", turns=(tf, tt),
        )

    sys_path = _lib.DATA
    import sys
    sys.path.insert(0, sys_path)
    sys.path.insert(0, os.path.join(os.path.dirname(sys_path), "harness"))
    from bench22.release import load_items  # noqa: E402

    items = {r["id"]: r for r in load_items(sys_path)}
    cuts = {r["id"]: r["cutoff_turn"]
            for r in jl(os.path.join(args.ctx, args.persona, "contexts.jsonl"))}
    cov = {r["id"]: r.get("cov_union", 0)
           for r in jl(os.path.join(args.ctx, "ab-turns.jsonl"))
           if r["id"].startswith(args.persona)}

    rows = [r for r in jl(os.path.join(args.ctx, "ab-turns.jsonl"))
            if r["id"].startswith(args.persona)]

    def idf(term):
        return math.log(N / max(1, df.get(term, 0)))

    detail = []
    for r in rows:
        sid = r["id"]
        q = (items.get(sid) or {}).get("question") or r.get("question") or ""
        cut = cuts.get(sid)
        ev_turns = set(int(t) for t in (r.get("evidence") or []))
        if cut is None or not ev_turns or not q:
            continue
        avail = [e for e in ev_row.values()
                 if e["turns"][1] is not None and e["turns"][1] <= cut]
        gold = [e for e in avail
                if any(e["turns"][0] <= t <= e["turns"][1] for t in ev_turns)]
        if not gold:
            continue
        expr = loose_match(q, 12)
        if not expr:
            continue
        c2 = _lib.sqlite3.connect("file:%s?mode=ro" % db.replace("\\", "/"), uri=True)
        matched = set(x[0] for x in c2.execute(
            "select rowid from events_fts where events_fts match ?", (expr,)).fetchall())
        c2.close()

        qtok = set(tokens_of(q))
        if not qtok:
            continue
        lam = sum(df.get(t, 0) for t in qtok) / float(N)
        idf_all = sum(idf(t) for t in qtok)

        best = None
        for e in gold:
            hay = e["text"] + " " + e["aliases"]
            shared = qtok & set(tokens_of(hay))
            s = len(shared)
            contained = s / float(len(qtok))
            rec = dict(
                id=sid, ev=e["id"], esize=len(qtok), s=s, contained=contained,
                lam=lam, hit=e["id"] in matched,
                idf_ratio=(sum(idf(t) for t in shared) / idf_all) if idf_all else 0.0,
                max_idf=max([idf(t) for t in shared], default=0.0),
                is_answer=1 if cov.get(sid, 0) >= 1.0 else 0,
            )
            rec["z"] = (s - lam) / math.sqrt(lam) if lam > 0 else 0.0
            if best is None or (rec["hit"], rec["contained"], s) > \
                    (best["hit"], best["contained"], best["s"]):
                best = rec
        if best is not None:
            detail.append(best)

    # ---- 输出逐题 ----
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        for d in detail:
            fh.write(json.dumps(d, ensure_ascii=False) + "\n")

    n = len(detail)
    print("题 %d（%s，有证据轮且可见）· N(l0)=%d · 词表 %d 项" % (n, args.persona, N, len(df)))

    # ---- 三个统计量在相同召回点的精度（按分数降序取 top-k）----
    def precision_at(stat, k):
        top = sorted(detail, key=lambda x: -x[stat])[:k]
        return 100.0 * sum(x["is_answer"] for x in top) / k if k else 0.0

    print()
    print("  同召回点精度（分母=取到的题数，口径=cov_union>=1 即满覆盖）")
    print("  %-8s %8s %8s %8s" % ("取前k题", "contain", "idf_ratio", "z"))
    for k in (17, 42, 74, 120):
        if k > n:
            continue
        print("  %-8d %7.1f%% %7.1f%% %7.1f%%" % (
            k, precision_at("contained", k),
            precision_at("idf_ratio", k), precision_at("z", k)))

    # ---- 阈值曲线：各自取自然档位，看放行题数与精度 ----
    print()
    print("  阈值档：放行题数(精度)")
    for g in (0.05, 0.10, 0.15, 0.25):
        sub = [x for x in detail if x["contained"] >= g]
        if sub:
            print("    contain>=%.2f   %3d 题  %.1f%%" % (
                g, len(sub), 100.0 * sum(x["is_answer"] for x in sub) / len(sub)))
    for g in (1.0, 2.0, 3.0):
        sub = [x for x in detail if x["z"] >= g]
        if sub:
            print("    z>=%.1f         %3d 题  %.1f%%" % (
                g, len(sub), 100.0 * sum(x["is_answer"] for x in sub) / len(sub)))

    # ---- 对方 §0 的诊断：按问句长度分档重画 contain 曲线 ----
    print()
    print("  按问句二元组数分档，档内 contain>=0.25 的精度（检验「单调是否长度假象」）")
    for lo, hi, name in ((0, 12, "≤12"), (13, 20, "13-20"), (21, 999, "≥21")):
        band = [x for x in detail if lo <= x["esize"] <= hi]
        if not band:
            print("    %-6s 0 题" % name)
            continue
        passed = [x for x in band if x["contained"] >= 0.25]
        pct = (100.0 * sum(x["is_answer"] for x in passed) / len(passed)) if passed else 0.0
        base = 100.0 * sum(x["is_answer"] for x in band) / len(band)
        print("    %-6s %3d 题 · 过闸 %2d · 精度 %.1f%%（该档基线 %.1f%%）" % (
            name, len(band), len(passed), pct, base))

    print()
    print("  逐题产物 %s" % os.path.relpath(args.out, os.path.dirname(HERE)))


if __name__ == "__main__":
    main()


if __name__ == "__main__":
    main()
