# -*- coding: utf-8 -*-
"""覆盖率两因子分解：入池率 × 席位率（小样本验证）。

用户架构评估修订版 §4：覆盖率 = 入池率 × 席位率
  - 入池率：证据轮对应的 events 行，在该题候选列表里出现的比例
  - 席位率：在池子里的题中，它被选中（进 used_turns）的比例
  - 两者乘积应接近实测覆盖率；对上了分解才成立。

取数前提（已核查，写死在这里防再踩）：
  - gate-why-M02.jsonl 没有逐题行列表（只有 ev 单轮号 / esize / contained / shared）。
  - traces 表 recall 行数为 0（recall 走内存，不落库）；M1 产物只留 AUC 聚合。
  - 唯一能拿候选池的路径 = 现跑 block → recall，读 traces.detail.ids（probe-seat-auc 同款）。
  - 3 题约 30s；默认 30 题验证，逐题落盘防中断。

口径（钉死）：
  - 证据 = ab-turns.evidence（该题 evidence_turns ∩ 历史）的**轮号集合**；
    用户说的「证据轮对应的 events 行」= 覆盖这些轮的 events 行（用 DB 反查）。
  - 候选池 = trace.ids 解回的 fact/event 行；入池 = 证据行 ∈ 候选池。
  - 席位 = contexts.used_turns（已渲染进 prompt 的轮）；席位命中 = 证据轮 ∈ used_turns。
  - 两个口径都报：
      (A) 按 events 行：入池率 = 证据行数中入池的比例；席位率 = 入池行中进 used 的比例
      (B) 按轮号：入池率 = 证据轮中「其所在行入池」的比例；席位率 = 入池轮中进 used 的比例
  - 实测覆盖率 = ab-turns.cov_union（证据轮进 used_turns 的比例）。
  - 用户定义的乘积用题级二值更稳：P(入池) × P(进used|入池) 对 P(进used) 需按轮比例算，避免单题 0/1 退化。

不改产品、不写库（只读 db）。产物落 work/12-A桶抽样/覆盖率两因子分解/。

    python bench-22/probe-cov-factor.py --limit 30
"""

import argparse
import json
import os
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset")
WORK = "C:/Users/shaoz/Desktop/dsh-memory-loom-work"
OUT = os.path.join(WORK, "12-A桶抽样", "覆盖率两因子分解")
sys.path.insert(0, DATA)
sys.path.insert(0, os.path.join(os.path.dirname(DATA), "harness"))
sys.path.insert(0, HERE)

from bench22.release import load_items, load_histories  # noqa: E402
from loom_system import LoomClient, _ms  # noqa: E402


def turns_of(ids, db):
    """ids（kind:id）→ {id: set(turn)}；只解 fact/event。内联自 probe-seat-auc。"""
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


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(x) for x in fh if x.strip()]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--persona", default="M02")
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--out", default=os.path.join(OUT, "sample.jsonl"))
    ap.add_argument("--cov-min", type=float, default=0.0)
    args = ap.parse_args()

    ctx_dir = os.path.join(HERE, "work", "ctx-0279", args.persona)
    cuts = {r["id"]: int(r["cutoff_turn"]) for r in jl(os.path.join(ctx_dir, "contexts.jsonl"))}
    used = {r["id"]: set(int(t) for t in r["used_turns"])
            for r in jl(os.path.join(ctx_dir, "contexts.jsonl"))}
    ab = {r["id"]: r for r in jl(os.path.join(HERE, "work", "ctx-0279", "ab-turns.jsonl"))
          if r["id"].startswith(args.persona)}
    items = {r["id"]: r for r in load_items(DATA) if r.get("split") == "dev"}

    todo = sorted([i for i in items.values() if i["id"] in cuts and ab.get(i["id"], {}).get("evidence")
                   and (ab[i["id"]]["cov_union"] or 0) >= args.cov_min],
                  key=lambda x: (cuts[x["id"]], x["id"]))[:args.limit]
    print("待跑 %d 题（%s）" % (len(todo), args.persona), flush=True)

    client = LoomClient()
    hist = load_histories(DATA)[args.persona]
    db = sqlite3.connect("file:%s?mode=ro" % client.db.replace("\\", "/"), uri=True)

    # 证据轮 -> 覆盖它的 events 行（用 DB 反查 l0 区间）
    def ev_rows_for(turn_set):
        rows = set()
        for t in turn_set:
            for eid, lo, hi in db.execute(
                    "SELECT id,l0_from,l0_to FROM events WHERE l0_from<=? AND l0_to>=?", (t, t)):
                rows.add("event:%d" % eid)
        return rows

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    t0 = time.time()
    done = 0
    with open(args.out, "w", encoding="utf-8") as fout:
        for n, it in enumerate(todo, 1):
            sid = it["id"]
            cut = cuts[sid]
            ev = set(int(t) for t in ab[sid]["evidence"])
            # 灌历史到 cutoff（含）：probe-seat-auc 同款，hist 按 turn 有序
            for h in hist:
                if int(h["turn"]) > cut:
                    break
                client.rpc("turn", sid=args.persona, user=h["user"],
                           assistant=h["assistant"], at=_ms(h["time"]))
            now = _ms(it["now"])
            client.rpc("turn", sid=args.persona, user=it["question"], assistant="", at=now)
            client.rpc("block", sid=args.persona, now=now)

            tr = db.execute(
                "SELECT detail FROM traces WHERE operation='recall' ORDER BY at DESC LIMIT 1"
            ).fetchone()
            ids = json.loads(tr[0]).get("ids", []) if tr else []
            pool_turns = turns_of(ids, db)          # row -> set(turn)
            pool_rows = {k: v for k, v in pool_turns.items() if k.startswith(("fact:", "event:"))}
            pool_all_turns = set()
            for ts in pool_rows.values():
                pool_all_turns |= ts

            ev_rows = ev_rows_for(ev)
            u = used[sid]
            # 按轮：证据轮中「其所在行入池」/「进 used」
            in_pool = [t for t in ev if t in pool_all_turns]
            in_used = [t for t in ev if t in u]
            # 行级：证据行入池 / 入池行中进 used（行覆盖轮与 used 有交集算进）
            rows_hit = [r for r in ev_rows if r in pool_rows]
            rows_used = [r for r in rows_hit if pool_rows[r] & u]

            rec = dict(
                id=sid, cut=cut, ev=sorted(ev), n_pool_rows=len(pool_rows),
                n_pool_turns=len(pool_all_turns), n_ev_rows=len(ev_rows),
                in_pool_turns=len(in_pool), in_used_turns=len(in_used),
                ev_rows_in_pool=len(rows_hit), ev_rows_in_pool_used=len(rows_used),
                cov_union=float(ab[sid]["cov_union"]),
            )
            fout.write(json.dumps(rec, ensure_ascii=False) + "\n")
            fout.flush()
            done += 1
            if n % 5 == 0:
                print("  %d/%d  %.0fs" % (n, len(todo), time.time() - t0), flush=True)
    db.close()

    # 汇总
    rows = jl(args.out)
    def rate(num_key, den_key):
        num = sum(r[num_key] for r in rows)
        den = sum(r[den_key] for r in rows)
        return num, den, (num / den if den else 0.0)
    ip, evn, ir = rate("in_pool_turns", "ev")
    iu, evn2, ur = rate("in_used_turns", "ev")
    ipr, dpr, seat = 0, 0, 0.0
    for r in rows:
        ipr += r["ev_rows_in_pool"]
        dpr += r["in_pool_turns"]
    seat = (sum(r["ev_rows_in_pool_used"] for r in rows) /
            sum(r["ev_rows_in_pool"] for r in rows)) if sum(r["ev_rows_in_pool"] for r in rows) else 0.0
    print("\n=== 分解（n=%d 题，%.0fs）===" % (done, time.time() - t0))
    print("证据轮数 %d；入池 %d = %.1f%%" % (evn, ip, 100 * ir))
    print("进 used %d = %.1f%%（= 实测覆盖率口径，对照 cov_union 均值 %.1f%%）" % (
        iu, 100 * ur, 100 * sum(r["cov_union"] for r in rows) / len(rows)))
    print("条件席位率（入池行进 used，按行）= %.1f%%" % (100 * seat))
    print("乘积 入池 × 席位 = %.1f%%" % (100 * ir * seat))
    print("逐题产物：", args.out)


if __name__ == "__main__":
    main()
