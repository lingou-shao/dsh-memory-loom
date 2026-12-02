# -*- coding: utf-8 -*-
"""A 桶人工标注取数（不判、只拉表）。

口径（用户 2026-11-18 裁决，见 D:/download/A桶-抽样与编码口径.md）：
  - 抽严口径 81 题 = gate-why-M02.jsonl 里 shared==0（证据行与问句共享 0 二元组）
  - 不抽宽口径那 44 题（FTS 零命中但共享二元组）
  - 81 内分层：有实词锚点 56 / 无 25，按 56:25 抽 21+9
    实词锚点 = orig-token 的 hit_tokens 里经 solidToken 过滤（some 非虚字）后非空
  - 每题取数：题号/问句、证据轮原话、库内候选行（绕开 FTS，用原话二元组
    在表里朴素扫，取前 5；无候选标"库内无相关行"）、判定 A/B/C/D（留空）、
    borderline（B/C 拿不准打勾，留空）、备注（留空）
  - 抽样固定 seed，可复现；两层分别出率，按 56:25 加权回 81（报告时做，此脚本只拉表）
  - 开标前修正（2026-11-18，见 判读规则与预注册.md）：决策改三档
    ≥50% 开线 / ≤20% 关桶 / 20–50% 加抽；预留 30 题用 seed+2 从剩余 51 题锁名单

不改产品、不调 recall、不写库。产物落 work/12-A桶抽样。

  python bench-22/probe-a-bucket-sample.py
"""

import argparse
import json
import os
import random
import re
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset"
)
WORK = "C:/Users/shaoz/Desktop/dsh-memory-loom-work"
OUT = os.path.join(WORK, "12-A桶抽样")
DB = os.path.join(HERE, "work", "db", "M02-5413.db")
CTX = os.path.join(HERE, "work", "ctx-0279")
GATEWHY = os.path.join(HERE, "work", "gate-why-M02.jsonl")
ORIGTOK = os.path.join(OUT, "..", "09-读数-2.2", "orig-token-M02.jsonl")

THIN = set("怎么什哪几谁啥呀吗呢吧啊嘛的了是在和与就也都还又再只才而且或不没我你他她它们这那个些后前当时今明昨天年月日号点早晚最初先次来")
CJK_RUN = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+")
LATIN_RUN = re.compile(r"[A-Za-z][A-Za-z0-9_]+")
DIGIT_RUN = re.compile(r"[0-9]+")
SEED = 20261118  # 固定种子，抽样可复现


def tokens_of(text):
    out = []
    for run in CJK_RUN.findall(text or ""):
        ch = list(run)
        for i in range(len(ch) - 1):
            out.append(ch[i] + ch[i + 1])
        if len(ch) == 1:
            out.append(ch[0])
    for run in LATIN_RUN.findall(text or ""):
        out.append(run.lower())
    for run in DIGIT_RUN.findall(text or ""):
        out.append(run)
    return out


def solid(tok):
    """与 lib/index.js solidToken 一致：词里有一个非虚字就算实词。"""
    return any(c not in THIN for c in tok)


def solid_bg(text):
    return set(t for t in tokens_of(text) if solid(t))


def jl(path):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                yield json.loads(line)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=DB)
    ap.add_argument("--seed", type=int, default=SEED)
    ap.add_argument("--n-anchor", type=int, default=21)
    ap.add_argument("--n-noanchor", type=int, default=9)
    args = ap.parse_args()
    os.makedirs(OUT, exist_ok=True)

    # --- 1. 严口径 81 题（shared==0）---
    a_ids = [r["id"] for r in jl(GATEWHY) if r.get("shared") == 0]
    a_set = set(a_ids)

    # --- 2. 分层：orig-token hit_tokens 经 solidToken 过滤 ---
    ot = {r["id"]: r for r in jl(ORIGTOK)}
    anchor = [i for i in a_ids if any(solid(t) for t in ot.get(i, {}).get("hit_tokens", []))]
    noanchor = [i for i in a_ids if i not in set(anchor)]
    assert len(anchor) == 56 and len(noanchor) == 25, (len(anchor), len(noanchor))

    # --- 3. 固定种子分层抽样 ---
    rng = random.Random(args.seed)
    pick_a = rng.sample(sorted(anchor), args.n_anchor)
    pick_n = rng.sample(sorted(noanchor), args.n_noanchor)
    picked = [(i, "有实词锚点", ot[i]["q"]) for i in pick_a] + \
             [(i, "无实词锚点", ot[i]["q"]) for i in pick_n]

    # --- 3b. 预留 30 题（灰区加抽用，先锁名单再审；seed+2，不碰主抽样）---
    picked_set = set(pick_a) | set(pick_n)
    rest_anchor = [i for i in anchor if i not in picked_set]
    rest_noanchor = [i for i in noanchor if i not in picked_set]
    assert len(rest_anchor) == 35 and len(rest_noanchor) == 16, (len(rest_anchor), len(rest_noanchor))
    rng_reserve = random.Random(args.seed + 2)
    reserve_a = rng_reserve.sample(sorted(rest_anchor), args.n_anchor)
    reserve_n = rng_reserve.sample(sorted(rest_noanchor), args.n_noanchor)

    # --- 4. 题库：问句、证据轮、cutoff ---
    items = {}
    sys.path[:0] = [DATA, os.path.join(os.path.dirname(DATA), "harness")]
    from bench22.release import load_items  # noqa: E402
    for r in load_items(DATA):
        if r["id"] in a_set:
            items[r["id"]] = r
    # 历史原文
    from bench22.release import load_histories  # noqa: E402
    hist = {h["turn"]: h for h in load_histories(DATA)["M02"]}

    # --- 5. 库：绕开 FTS，缓存 facts/events 文本二元组，供朴素扫 ---
    db = sqlite3.connect(args.db)
    rows_fact = db.execute("SELECT id, text, aliases, source_ids FROM facts").fetchall()
    rows_ev = db.execute("SELECT id, title, summary, aliases, turn_to FROM events").fetchall()
    # 行可见轮：event 用 turn_to；fact 用 source_ids 指向的 l0 最大 turn
    l0_turn = {r[0]: r[1] for r in db.execute("SELECT id, turn FROM l0")}
    # 每行 (source, id, 展示文本, 二元组集合, 可见轮)
    index = []
    for rid, text, aliases, src_ids in rows_fact:
        disp = (text or "")[:400]
        turns = [l0_turn[s] for s in json.loads(src_ids or "[]") if s in l0_turn]
        vis = max(turns) if turns else None
        index.append(("fact", rid, disp, solid_bg((text or "") + " " + (aliases or "")), vis))
    for rid, title, summary, aliases, tt in rows_ev:
        t = (title or "").strip()
        s = (summary or "").strip()
        disp = s if s else t
        if t and s and t not in s:
            disp = t + " | " + s
        disp = disp[:400]
        index.append(("event", rid, disp, solid_bg((title or "") + " " + (summary or "") + " " + (aliases or "")), tt))
    db.close()

    def naive_scan(query_bg, cutoff, top=5):
        """用证据轮原话二元组在 facts/events 文本上朴素扫，取交集最大的前 top 行。
        不带 visible 过滤（保留信息），但标每行 cutoff 前是否可见，供人工判断。"""
        scored = []
        for src, rid, disp, bg, vis in index:
            inter = len(bg & query_bg)
            if inter > 0:
                visible = (vis is not None and vis <= cutoff)
                scored.append((inter, src, rid, disp, visible))
        scored.sort(key=lambda x: (-x[0], x[1], x[2]))
        return [dict(source=s, id=r, shared=n, text=t, visible_before_cutoff=v,
                     visible="截止前可见" if v else "截止后/未知")
                for n, s, r, t, v in scored[:top]]

    # --- 6. 逐题拉表 ---
    out_rows = []
    for sid, layer, q in picked:
        it = items[sid]
        ev_turns = sorted(int(t) for t in (it.get("evidence_turns") or []))
        ev_text = "\n".join(
            "[turn %s] 用户：%s\n         助手：%s" % (
                t, (hist.get(t, {}).get("user") or ""), (hist.get(t, {}).get("assistant") or "")
            ) for t in ev_turns
        )
        qbg = solid_bg(" ".join((hist.get(t, {}).get("user") or "") + " " +
                                (hist.get(t, {}).get("assistant") or "") for t in ev_turns))
        cands = naive_scan(qbg, int(it["cutoff_turn"]), 5)
        out_rows.append(dict(
            id=sid, layer=layer, question=q, cutoff_turn=int(it["cutoff_turn"]),
            evidence_turns=ev_turns, evidence_original=ev_text,
            query_solid_bigrams=sorted(qbg),
            candidates=cands if cands else [dict(source="-", id="-", shared=0, text="库内无相关行", visible="—")],
            n_candidates=len(cands),
            answer_span="", verdict="", borderline="", note="",  # 留空待人填（答案句先划；borderline 拿不准勾）
        ))

    # --- 7. 打乱顺序（盲标：分层标签不能从顺序泄漏）---
    # 抽样 rng 已用于 pick_a/pick_n；这里另起一个固定 seed 的实例，不影响抽样复现。
    rng_shuf = random.Random(args.seed + 1)
    order_ids = [r["id"] for r in out_rows]
    rng_shuf.shuffle(order_ids)
    by_id = {r["id"]: r for r in out_rows}
    out_rows = [by_id[i] for i in order_ids]

    # --- 8. 写产物 ---
    jl_path = os.path.join(OUT, "A桶-可标注表.jsonl")
    with open(jl_path, "w", encoding="utf-8") as fh:
        for r in out_rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    md = [
        "# A 桶人工标注表（严口径 81 抽 30）",
        "",
        "- 抽样：固定 seed=%d；30 题顺序已按 seed=%d 打乱，分层信息不出现在人读版" % (args.seed, args.seed + 1),
        "- 严口径 A 桶：`shared=0`（证据行与问句共享 0 二元组）共 81 题；宽口径那 44 题不进人工样本",
        "- 候选行：绕开 FTS，用证据轮原话实词二元组在 facts/events 文本上朴素扫，取交集最大的前 5 行",
        "- 判定码：**A**=事实在库且用了问句词（反常，先查口径）/ **B**=事实在库但措辞不同（有能直接回答的那句话，只是换了个说法）/ **C**=事实在库但抽偏了（行里没有能直接回答的那句话）/ **D**=事实不在库且原话也没说（出现即查证据轮标注）",
        "- **B/C 摇摆时**（只有一个决策变量：C 的加权占比，A/B/D 都描述性）：问「这行里到底有没有能直接回答这道题的那句话」——有→B，没有→C，两秒判完；不要比措辞像不像",
        "- 取数提醒①：候选行是用证据轮原话二元组扫出来的，原话本就是这些行的来源，故交集普遍很高（中位 40）；候选行回答的是「库里怎么写的」，判 B 看措辞是否不同、判 A 看是否反常用了问句词",
        "- 取数提醒②：判 D 看「证据轮原话」栏本身（用户是否说过那条事实），不要看「有没有候选行」——原话在库里必然有候选行，用它判 D 会系统性漏判；判 B/C 看候选行里有没有能直接回答的那句话",
        "- 取数提醒③：每条候选标了「截止前可见 / 截止后或未知」（event 用 turn_to、fact 用 source_ids 指向的最大 turn）。判 A/B 只采信「截止前可见」的行——截止后写入的不能证明答题当时事实已在库",
        "- 报告口径：两层分别出率，再按 56:25 加权回 81，不把 30 题合成一个数",
        "- **borderline 栏**：B/C 之间拿不准时打勾（判 A/D 不打）。出率报两个数：严口径=borderline 全算 C（上界）、松口径=全算 B（下界）；两层各算再加权回 81。详见 `判读规则与预注册.md`",
        "",
        "## 判决三档（开标前预注册，判完再对）",
        "",
        "- 加权 C **≥50%** → 开「摘要完整性」线；**≤20%** → A 桶关闭；**20%–50%** → 判不了，启用预留 30 题（共 60）合并重判",
        "- 松/严两数落进不同档 = 判据本身有问题，先修判据再判决",
        "",
        "## 判序纪律（务必按顺序，不可颠倒）",
        "",
        "1. **先在证据轮原话里划出「回答这道题的那句话/那个片段」**，填进下面的「答案句」栏 —— 此时**不要看候选行**；",
        "2. 再拿这句答案句去候选行里核对：信息在不在、是怎么写的；",
        "3. 最后填判定。反过来做（先看候选行再说「原话大概也是这个意思」）会让 B 系统性膨胀。",
        "",
        "**盲标**：① 全部 30 题判完之前，不要看 `机器覆盖判定-81题.jsonl`，也不要看 `A桶-可标注表.jsonl` 里的 `layer` 字段——分层标签（有/无锚点）会让人看到「无锚点」就倾向判 C；② 人读版顺序已按固定种子打乱，不要按 21+9 去还原；③ 判完再对覆盖结论。",
        "",
        "---",
        "",
    ]
    for idx, r in enumerate(out_rows, 1):
        md += [
            "## %d. %s" % (idx, r["id"]),
            "",
            "**问句**：%s" % r["question"],
            "",
            "**证据轮原话**（cutoff=%s）：" % r["cutoff_turn"],
            "",
            "```",
            r["evidence_original"],
            "```",
            "",
            "**① 答案句**（先在原话里划出回答这道题的那句，填完再看下面候选行）：",
            "",
            "> ____",
            "",
            "**② 库内候选行**（朴素扫，前 5；用上面的答案句去核对）：",
            "",
        ]
        for c in r["candidates"]:
            tag = "%s#%s" % (c["source"], c["id"])
            md.append("- `%s`（交集 %s，%s）%s" % (tag, c["shared"], c.get("visible", "—"), c["text"]))
        md += [
            "",
            "**③ 判定**（A/B/C/D）：____",
            "",
            "**④ borderline**（B/C 拿不准打勾；判 A/D 不打）：____",
            "",
            "**备注**（凭什么这么判）：____",
            "",
            "---",
            "",
        ]
    md_path = os.path.join(OUT, "A桶-可标注表.md")
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(md))

    manifest = dict(
        seed=args.seed, n_anchor_pool=56, n_noanchor_pool=25,
        n_pick_anchor=len(pick_a), n_pick_noanchor=len(pick_n),
        pick_anchor=pick_a, pick_noanchor=pick_n,
        a_ids=a_ids,
        judge="两层分别出率，按 56:25 加权回 81（抽样本身不判、不加权）",
        caveat="候选行绕开 FTS；判定/borderline/备注留空待人填",
        # 灰区加抽：先锁名单再审，只有第一轮落进 20%–50% 才启用
        reserve_seed=args.seed + 2,
        reserve_n_anchor=len(reserve_a), reserve_n_noanchor=len(reserve_n),
        reserve_pick_anchor=reserve_a, reserve_pick_noanchor=reserve_n,
        reserve_rule="仅当第一轮加权 C 落 20%-50% 启用；seed+2 从剩余 51 题(锚35+无16)按 56:25 抽 21+9，合并 60 题重判",
        decision_rule="开标前预注册三档：>=50% 开摘要完整性线 / <=20% A桶关闭 / 20%-50% 加抽；borderline 报严松两数，跨档先修判据",
        merged_calc="若启用第二批，必须用合并 60 题按同一加权口径算一个数落档；禁止两批分别报数（如 35%/28%）挑有利值；两批分列的数只留档不进判决",
    )
    with open(os.path.join(OUT, "sample-manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)

    # --- 8. 打印自检 ---
    print("严口径 A 桶 shared=0：%d 题 = 有锚点 %d + 无锚点 %d" % (len(a_ids), len(anchor), len(noanchor)))
    print("抽样：有锚点 %d + 无锚点 %d = %d（seed=%d）" % (len(pick_a), len(pick_n), len(picked), args.seed))
    n_nocand = sum(1 for r in out_rows if r["n_candidates"] == 0)
    print("候选行：有候选 %d 题 / 库内无相关行 %d 题" % (len(out_rows) - n_nocand, n_nocand))
    vis = sum(1 for r in out_rows for c in r["candidates"] if c.get("visible_before_cutoff"))
    tot = sum(len(r["candidates"]) for r in out_rows)
    f1 = sum(1 for r in out_rows if r["candidates"][0].get("visible_before_cutoff"))
    print("可见性：候选 %d 条，截止前可见 %d（%.0f%%）；首候选可见 %d/%d" % (
        tot, vis, 100.0 * vis / tot if tot else 0, f1, len(out_rows)))
    print("留空校验：answer_span 空 %d/%d，verdict 空 %d/%d，borderline 空 %d/%d，note 空 %d/%d" % (
        sum(1 for r in out_rows if r["answer_span"] == ""), len(out_rows),
        sum(1 for r in out_rows if r["verdict"] == ""), len(out_rows),
        sum(1 for r in out_rows if r["borderline"] == ""), len(out_rows),
        sum(1 for r in out_rows if r["note"] == ""), len(out_rows)))
    print("预留样本：seed=%d，锚点 %d + 无锚点 %d = %d（仅灰区启用）" % (
        args.seed + 2, len(reserve_a), len(reserve_n), len(reserve_a) + len(reserve_n)))
    md_text = open(md_path, encoding="utf-8").read()
    leak = [w for w in ("有实词锚点", "无实词锚点", "（有锚点", "（无锚点") if w in md_text]
    print("盲标去分层：人读版含分层字样 %s（应为空）；jsonl 保留 layer 字段 %s" % (
        leak if leak else "无", all("layer" in r for r in out_rows)))
    print("顺序：打乱后前 5 题 %s" % [r["id"] for r in out_rows[:5]])
    print("产物：%s" % OUT)


if __name__ == "__main__":
    main()
