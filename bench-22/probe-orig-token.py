# -*- coding: utf-8 -*-
"""外部第 2 份回复 §2.4 的证伪测量（方向 B）：

  原话独有 token（在证据轮原话里、不在摘要里）有多大概率出现在问句里？

与 probe-body-input.py 的区别：那个脚本量的是方向 A「问句 token 有多少是
摘要没有、原文有」；这里反过来，分母是原话独有 token，分子是其中命中问句的。

判断依据（外部原话）：若原话独有 token 主要是「你还记得不 / 上次说的」这类
填充，则 facts 加 orig_tokens 列救不了 A 桶，应接受 38.7% 天花板。

两个口径都算：
  宽：整个事件覆盖的所有 l0 行（和 probe-body-input.py 一致）
  严：只取含证据轮的那几行（真正要召回的目标原话）

不改产品、不改原探针。产物落工作目录。

  python bench-22/probe-orig-token.py --db bench-22/work/db/M02-5413.db --persona M02
"""

import argparse
import json
import os
import sqlite3
import statistics

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset"
)
OUT = "C:/Users/shaoz/Desktop/dsh-memory-loom-work/09-读数-2.2"

# 与 lib/index.js tokensOf 同一套切分（copy from probe-body-input.py）
import re
CJK_RUN = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+")
LATIN_RUN = re.compile(r"[A-Za-z][A-Za-z0-9_]+")
DIGIT_RUN = re.compile(r"[0-9]+")


def tokens_of(text):
    out = []
    for run in CJK_RUN.findall(text or ""):
        chars = list(run)
        for i in range(len(chars) - 1):
            out.append(chars[i] + chars[i + 1])
        if len(chars) == 1:
            out.append(chars[0])
    for run in LATIN_RUN.findall(text or ""):
        out.append(run.lower())
    for run in DIGIT_RUN.findall(text or ""):
        out.append(run)
    return out


def jl(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                yield json.loads(line)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--persona", default="M02")
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    args = ap.parse_args()

    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row
    events = con.execute(
        "SELECT id, summary, tokens, l0_from, l0_to, turn_to FROM events"
    ).fetchall()
    l0 = {r["id"]: r for r in con.execute("SELECT id, turn, tokens FROM l0")}
    con.close()

    row_turn = {rid: row["turn"] for rid, row in l0.items()}
    row_tok = {rid: set((row["tokens"] or "").split()) for rid, row in l0.items()}

    # 每个事件：摘要 token 集、整段原话 token 集
    ev_meta = {}
    for ev in events:
        stok = set((ev["tokens"] or "").split())
        wide = set()
        for rid in range(ev["l0_from"], ev["l0_to"] + 1):
            wide |= row_tok.get(rid, set())
        ev_meta[ev["id"]] = dict(stok=stok, wide=wide, tt=ev["turn_to"])

    cuts = {}
    for r in jl(os.path.join(args.ctx, args.persona, "contexts.jsonl")):
        cuts[r["id"]] = r["cutoff_turn"]
    keys = {}
    for r in jl(os.path.join(DATA, "review-only", "answer-key.jsonl")):
        keys[r["id"]] = [int(t) for t in (r.get("evidence_turns") or [])]
    items = [r for r in jl(os.path.join(DATA, "exam-inputs.jsonl"))
             if r.get("persona") == args.persona]

    rows = []
    for item in items:
        sid = item["id"] if "id" in item else item.get("item_id")
        if sid not in cuts or sid not in keys:
            continue
        cut, ev_turns = cuts[sid], set(keys[sid])
        qtok = set(tokens_of(item["question"]))
        if not qtok:
            continue

        # 含证据轮、且截止前可见的事件行 = 我们真正想召回的目标行
        wide_only_all, wide_hit_all = set(), set()
        strict_only_all, strict_hit_all = set(), set()
        n_target = 0
        for ev in events:
            eid = ev["id"]
            m = ev_meta[eid]
            if m["tt"] is None or m["tt"] > cut:
                continue
            # 该事件是否覆盖证据轮
            ev_rows = [rid for rid in range(ev["l0_from"], ev["l0_to"] + 1)
                       if row_turn.get(rid) in ev_turns]
            if not ev_rows:
                continue
            n_target += 1

            # 宽口径：整段原话独有
            bo_w = m["wide"] - m["stok"]
            wide_only_all |= bo_w
            wide_hit_all |= (bo_w & qtok)

            # 严口径：只证据轮那几行的原话独有
            body_strict = set()
            for rid in ev_rows:
                body_strict |= row_tok.get(rid, set())
            bo_s = body_strict - m["stok"]
            strict_only_all |= bo_s
            strict_hit_all |= (bo_s & qtok)

        rows.append(dict(
            id=sid, q=item["question"], n_target=n_target,
            wide_only=len(wide_only_all), wide_hit=len(wide_hit_all),
            strict_only=len(strict_only_all), strict_hit=len(strict_hit_all),
            hit_tokens=sorted(strict_hit_all),  # 命中的字面，供人工判读是否填充
        ))

    # 只保留有目标事件行的题（没目标行无处谈"被洗掉"）
    rows = [r for r in rows if r["n_target"] > 0]
    n = len(rows)

    os.makedirs(OUT, exist_ok=True)
    outp = os.path.join(OUT, "orig-token-M02.jsonl")
    with open(outp, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    print("题 %d（%s，截止前可见且有证据轮事件行）" % (n, args.persona))
    print()

    # 逐题命中率分布（严口径）：分母=该题所有目标行的原话独有 token，分子=其中命中问句
    rates = [r["strict_hit"] / r["strict_only"] for r in rows if r["strict_only"]]
    print("== 严口径逐题：原话独有 token 命中问句的比例 ==")
    print("  有原话独有 token 的题：%d / %d" % (len(rates), n))
    if rates:
        print("  命中率 中位 %.1f%% · 均值 %.1f%%" % (
            statistics.median(rates) * 100, statistics.mean(rates) * 100))
    print("  每题原话独有 token 数 中位 %d" % int(statistics.median(
        [r["strict_only"] for r in rows])))
    print("  每题命中问句数 中位 %d · 为 0 的题 %d / %d = %.1f%%" % (
        int(statistics.median([r["strict_hit"] for r in rows])),
        sum(1 for r in rows if r["strict_hit"] == 0), n,
        100.0 * sum(1 for r in rows if r["strict_hit"] == 0) / n))

    print()
    print("== 宽口径（整段原话，与 probe-body-input 一致）==")
    wrates = [r["wide_hit"] / r["wide_only"] for r in rows if r["wide_only"]]
    print("  命中率 中位 %.1f%% · 均值 %.1f%%" % (
        statistics.median(wrates) * 100, statistics.mean(wrates) * 100))

    # 汇总字面池：所有被洗掉但问句用到的 token，看它们长什么样
    all_hit = {}
    for r in rows:
        for t in r["hit_tokens"]:
            all_hit[t] = all_hit.get(t, 0) + 1
    print()
    print("== 命中的原话独有字面（严口径，去重后 %d 个，按出现题数排序）==" % len(all_hit))
    print("  " + "  ".join("%s(%d)" % (t, c)
                          for t, c in sorted(all_hit.items(), key=lambda x: -x[1])[:80]))

    # 抽样：前 12 题的问句 + 命中 token，直接看是不是"你还记得不"填充
    print()
    print("== 逐题样本（前 12 题）==")
    for r in rows[:12]:
        print("  [%s] %s" % (r["id"], r["q"][:46]))
        print("       命中原话独有字面: %s" % (
            "、".join(r["hit_tokens"]) if r["hit_tokens"] else "（无）"))

    print()
    print("逐题产物 %s" % outp)


if __name__ == "__main__":
    main()
