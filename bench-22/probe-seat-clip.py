# -*- coding: utf-8 -*-
"""M3a：离线裁检索行，只出一个数 —— k=10 时整段记忆文本省字符比例的分布。

不碰产品、不重跑、不写 DB。在 ctx-0279 现成 prompt 上按「命中跨度」裁检索列表区。

裁剪对象 = 这行当初为什么被选中 = 问句二元组在行正文里的命中位置。
不需要金标证据、不需要 #E/#L 对齐、不需要任何标注。

真实行格式（与裁决伪代码不同，按实际来）：
  "1. [2026-09-03 · 原话] 「正文…」  (#L295-296)"
  引用 (#REF) 在行尾；[元数据] 和 (#REF) 都要原样保留；只裁中间正文。
  跨行原话：一条记录可能占多行，按 "N. " 切分逻辑行，续行并进当前记录。

保留率自检：裁后行里，原命中二元组仍在的比例（必须 100%）。

    python bench-22/probe-seat-clip.py --ctx work/ctx-0279
"""

import argparse
import json
import os
import re
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset")
sys.path.insert(0, DATA)
sys.path.insert(0, os.path.join(os.path.dirname(DATA), "harness"))
sys.path.insert(0, HERE)

from bench22.release import load_items  # noqa: E402

CJK = re.compile(r"[\u4e00-\u9fff]")
REF = re.compile(r"\(#[FEPL]\d+(?:-\d+)?\)\s*$")
ITEM_HEAD = re.compile(r"^\d+\.\s")


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def bigrams(text):
    cjk = "".join(CJK.findall(text))
    return {cjk[i:i + 2] for i in range(len(cjk) - 1)}


def listing_region(prompt):
    """返回 (检索区起始下标, 检索区字符串)。只裁这一段。"""
    m = re.search(r"【检索到的记忆】\n", prompt)
    if not m:
        return None, ""
    start = m.end()
    # 检索区结束于「【原话】」展开块之前；若无展开块则到 prompt 末尾
    tail = prompt.find("\n【原话】", start)
    end = tail if tail >= 0 else len(prompt)
    return start, prompt[start:end]


def split_records(listing):
    """按 ^N. 切逻辑行。返回 (records, prefix)。
    每条 = (head, body, raw, body_start, body_end, trail)。
    head="N. [元数据] "，body_start/end 是 body 在 raw 内的字符偏移。
    prefix 是第一个 N. 之前的引导行（"找到 N 条记忆："）。"""
    starts = [m.start() for m in re.finditer(r"(?m)^\d+\.\s", listing)]
    if not starts:
        return [], listing
    prefix = listing[:starts[0]]
    recs = []
    for i, s in enumerate(starts):
        e = starts[i + 1] if i + 1 < len(starts) else len(listing)
        raw = listing[s:e]
        trail = ""
        while raw.endswith("\n"):
            trail = "\n" + trail
            raw = raw[:-1]
        m = REF.search(raw)
        core_end = m.start() if m else len(raw)
        core = raw[:core_end]
        hm = re.match(r"^(\d+\.\s+\[[^\]]*\]\s*)", core)
        bs = hm.end() if hm else 0
        head, body = raw[:bs], raw[bs:core_end]
        recs.append((head, body, raw, bs, core_end, trail))
    return recs, prefix


def clip_body(body, qbg, k, head=8, fallback=80):
    """返回 (裁后body, 保留率分母命中数, 裁后仍命中数)。命中按 CJK 字符位。"""
    cjk = "".join(CJK.findall(body))
    hits = [i for i in range(len(cjk) - 1) if cjk[i:i + 2] in qbg]
    if not hits:
        # 无命中：保前 80 个中文字符对应的原文（近似按 body 字符位）
        cut = body[:fallback]
        return cut + ("…" if len(body) > fallback else ""), 0, 0
    first, last = min(hits), max(hits)
    lo = 0 if first <= head else max(0, first - k)
    hi = min(len(cjk), last + 2 + k)
    # CJK 位 → 原文位：正文里中文字符按出现顺序映射
    cjk_pos = [i for i, ch in enumerate(body) if CJK.match(ch)]
    if not cjk_pos:
        return body, len(hits), len(hits)
    s = cjk_pos[lo] if lo < len(cjk_pos) else len(body)
    e = (cjk_pos[hi - 1] + 1) if hi - 1 < len(cjk_pos) else len(body)
    out = body[s:e]
    if lo > 0:
        out = "…" + out
    if e < len(body):
        out = out + "…"
    # 自检：裁后 CJK 二元组里，原命中集合还在多少
    out_cjk = "".join(CJK.findall(out))
    out_bg = {out_cjk[i:i + 2] for i in range(len(out_cjk) - 1)}
    kept = sum(1 for i in hits if cjk[i:i + 2] in out_bg)
    return out, len(hits), kept


def rebuild(records, clipped_bodies, prefix=""):
    """未裁记录 + 引导行原样；被裁记录只换 body 段。"""
    parts = [prefix]
    for rec, newbody in zip(records, clipped_bodies):
        head, body, raw, bs, be, trail = rec
        parts.append((raw[:bs] + newbody + raw[be:]) if newbody is not None else raw)
        parts.append(trail)
    return "".join(parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    ap.add_argument("--n", type=int, default=100, help="取前 N 题")
    ap.add_argument("--dump", default="")
    args = ap.parse_args()

    items = {r["id"]: r for r in jl(os.path.join(DATA, "review-only", "answer-key.jsonl"))}
    # 问句在题库 dev 集里；ctx 的 contexts.jsonl 不含 question，从 dataset 读
    qs = {r["id"]: r["question"] for r in load_items(DATA) if r.get("split") == "dev"}

    KS = [None, 0, 5, 10, 20, 40]  # None = 不裁基线
    detail = []
    for persona in ("M01", "M02"):
        path = os.path.join(args.ctx, persona, "contexts.jsonl")
        if not os.path.exists(path):
            continue
        rows = jl(path)[:args.n]
        for r in rows:
            qbg = bigrams(qs.get(r["id"], ""))
            prompt = r["prompt"]
            start, region = listing_region(prompt)
            if start is None or not region:
                continue
            recs, prefix = split_records(region)
            if not recs:
                continue
            row = dict(id=r["id"], persona=persona, n_rec=len(recs),
                       region_chars=len(region), prompt_chars=len(prompt))
            for k in KS:
                if k is None:
                    clipped_len = len(rebuild(recs, [None] * len(recs), prefix))
                    den = kept = 0
                else:
                    bodies, den, kept = [], 0, 0
                    for rec in recs:
                        head, body, raw, bs, be, trail = rec
                        nb, d, kp = clip_body(body, qbg, k)
                        bodies.append(nb)
                        den += d
                        kept += kp
                    new_region = rebuild(recs, bodies, prefix)
                    clipped_len = len(new_region)
                saved = len(region) - clipped_len
                row["save_%s" % ("base" if k is None else k)] = 100.0 * saved / len(prompt)
                row["saved_%s" % ("base" if k is None else k)] = saved
                if k is not None:
                    row["keep_%s" % k] = (100.0 * kept / den) if den else None
            detail.append(row)

    if not detail:
        print("无数据")
        return
    print("M3a · N=%d 题（M01 %d / M02 %d）· 分母 = 整段 prompt 字符" % (
        len(detail), sum(1 for d in detail if d["persona"] == "M01"),
        sum(1 for d in detail if d["persona"] == "M02")))
    print("检索区占 prompt：中位 %.1f%%" % statistics.median(
        100.0 * d["region_chars"] / d["prompt_chars"] for d in detail))
    print()
    for k in KS:
        label = "不裁基线" if k is None else "k=%d" % k
        vals = [d["save_%s" % ("base" if k is None else k)] for d in detail]
        vals_sorted = sorted(vals)
        n = len(vals_sorted)
        p10 = vals_sorted[int(n * 0.10)]
        p90 = vals_sorted[min(n - 1, int(n * 0.90))]
        print("  %-8s 省字符比例 中位 %5.1f%%  P10 %5.1f%%  P90 %5.1f%%  均值 %5.1f%%" % (
            label, statistics.median(vals), p10, p90, statistics.mean(vals)))
    print()
    for k in (0, 5, 10, 20, 40):
        keeps = [d["keep_%d" % k] for d in detail if d.get("keep_%d" % k) is not None]
        if keeps:
            print("  保留率 k=%-3d 中位 %6.2f%%  最小 %6.2f%%  <100%% 的题 %d" % (
                k, statistics.median(keeps), min(keeps),
                sum(1 for v in keeps if v < 99.99)))
    print()
    # 停止条件：k=10 省字符比例中位数是否 >= 15%
    k10 = [d["save_10"] for d in detail]
    med10 = statistics.median(k10)
    print("=== 停止条件：k=10 中位 %.1f%% %s 15%% ===" % (
        med10, ">=" if med10 >= 15 else "<"))

    if args.dump:
        with open(args.dump, "w", encoding="utf-8") as fh:
            for d in detail:
                fh.write(json.dumps(d, ensure_ascii=False) + "\n")
        print("逐题 -> %s" % args.dump)


if __name__ == "__main__":
    main()
