# -*- coding: utf-8 -*-
"""M2：提示词记忆文本的三栏字符构成，以及「当前轮行」占多少字符。

三栏（只量字符，不改产品、不重跑）：
  结构字符  引用指针 #F/#E/#L、方括号时间戳、【分区标题】、行首列表符、系统提示前缀。
             裁了会断 memory_expand 指针 / 分区语义。
  证据跨度  中文字符序列里，命中证据轮原文二元组的连续区间，向两侧各扩 k 字。
             k=0/8/20 三档看敏感性。
  其余上下文  内容字符 − 证据跨度。唯一可裁的部分。可裁比例 = 其余 / 全提示词。

「当前轮行」：#L 引用的 l0 区间覆盖 cutoff_turn 的检索行，量它的字符数占全提示词比例。
这是第 4 点要的量级 —— 问句那轮的话是否白占席位。

口径：全部按 len(str) 字符计；证据跨度只在中文字符序列上算（标点不计入证据），
因此偏保守（证据跨度只会低估，可裁比例只会高估）。

    python bench-22/probe-seat-chars.py --ctx work/ctx-0279
"""

import argparse
import json
import os
import re
import sqlite3
import statistics
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset")
DB = {"M01": os.path.join(HERE, "work", "db", "M01-5668.db"),
      "M02": os.path.join(HERE, "work", "db", "M02-5413.db")}
CJK = re.compile(r"[\u4e00-\u9fff]")
REF = re.compile(r"#[FEPL]\d+(?:-\d+)?")
TIME = re.compile(r"\[[^\]]*\]")
BULLET = re.compile(r"(?m)^\s*[-*]\s*")
HEADLINE = re.compile(r"^\s*【.*】\s*$")
LSPAN = re.compile(r"#L(\d+)(?:-(\d+))?")


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def bigrams(text):
    cjk = "".join(CJK.findall(text))
    return {cjk[i:i + 2] for i in range(len(cjk) - 1)}


def gold_chars_in_prompt(prompt, span, ev_id):
    """证据行在提示词里占的字符数（全文，含常驻块与检索区）：
    #E/#F<ev_id> 命中，或 #L 区间与 span 相交，或该行含证据 turn 的原话引用。
    用事件 span / 引用编号定位，不用题库原文做字面匹配（摘要改写后对不上，会全 0）。"""
    total = 0
    for line in prompt.split("\n"):
        refs = REF.findall(line)
        if not refs:
            continue
        hit = False
        for ref in refs:
            if ref == "#E%s" % ev_id or ref == "#F%s" % ev_id:
                hit = True
            m = LSPAN.match("#" + ref)
            if m and span is not None:
                a = int(m.group(1)); b = int(m.group(2) or a)
                if not (b < span[0] or a > span[1]):
                    hit = True
        if hit:
            total += len(line)
    return total


def split_struct(prompt):
    """返回 (结构字符数, 内容中文序列)。按行判结构，逐字符收集区间避免重复计数。"""
    struct_idx = set()
    content_cjk = []
    off = 0
    for line in prompt.split("\n"):
        n = len(line)
        if HEADLINE.match(line):
            struct_idx.update(range(off, off + n))
        else:
            for m in REF.finditer(line):
                struct_idx.update(range(off + m.start(), off + m.end()))
            for m in TIME.finditer(line):
                struct_idx.update(range(off + m.start(), off + m.end()))
            for m in BULLET.finditer(line):
                struct_idx.update(range(off + m.start(), off + m.end()))
            # 内容部分：去掉结构后的中文字符
            stripped = REF.sub("", TIME.sub("", BULLET.sub("", line)))
            content_cjk.extend(CJK.findall(stripped))
        off += n + 1  # +1 是 \n
    return len(struct_idx), "".join(content_cjk)


def span_chars(content, ev_grams, k):
    """命中二元组连续区间，两侧扩 k 字，命中的中文字符数。"""
    n = len(content)
    if n < 2 or not ev_grams:
        return 0
    hit = [False] * n
    for i in range(n - 1):
        if content[i:i + 2] in ev_grams:
            hit[i] = hit[i + 1] = True
    covered = set()
    i = 0
    while i < n:
        if hit[i]:
            j = i
            while j + 1 < n and hit[j + 1]:
                j += 1
            for p in range(max(0, i - k), min(n, j + 1 + k)):
                covered.add(p)
            i = j + 1
        else:
            i += 1
    return len(covered)


def current_turn_chars(prompt, con, cutoff):
    """检索区里 #L 区间覆盖 cutoff_turn 的整行字符数（含指针）。"""
    total = 0
    listing = prompt.split("【检索到的记忆】", 1)[-1].split("\n\n【原话】", 1)[0]
    for line in listing.split("\n"):
        m = LSPAN.search(line)
        if not m:
            continue
        a = int(m.group(1)); b = int(m.group(2) or a)
        rows = con.execute(
            "select distinct turn from l0 where id between ? and ?", (a, b)).fetchall()
        if any(int(r[0]) == cutoff for r in rows):
            total += len(line)
    return total


def pct(a, b):
    return 100.0 * a / b if b else 0.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ctx", default=os.path.join(HERE, "work", "ctx-0279"))
    ap.add_argument("--dump", default="")
    args = ap.parse_args()

    hist = {p: {int(r["轮次"]): (r.get("user", "") + " " + r.get("assistant", ""))
                for r in jl(os.path.join(DATA, "histories", "%s.jsonl" % p))}
            for p in ("M01", "M02")}
    key = {r["id"]: r for r in jl(os.path.join(DATA, "review-only", "answer-key.jsonl"))}
    histset = {p: set(hist[p]) for p in hist}

    for persona in ("M01", "M02"):
        path = os.path.join(args.ctx, persona, "contexts.jsonl")
        if not os.path.exists(path):
            continue
        rows = jl(path)
        con = sqlite3.connect(os.path.abspath(DB[persona]))
        ev_span = {"E%s" % eid: (f, t) for eid, f, t in con.execute(
            "select id, l0_from, l0_to from events")}
        gold = {r["id"]: r for r in jl(os.path.join(HERE, "work", "gate-why-%s.jsonl" % persona))}
        detail = []
        for r in rows:
            k = key.get(r["id"]) or {}
            ev = set(int(t) for t in k.get("evidence_turns") or []) & histset[persona]
            if not ev:
                continue
            g = gold.get(r["id"]) or {}
            ev_id = g.get("ev")
            span = ev_span.get("E%s" % ev_id) if ev_id is not None else None
            prompt = r["prompt"]
            struct, content = split_struct(prompt)
            n = len(prompt)
            # 证据行字符：提示词里承载证据的那一行整体（含它自带的上下文），
            # 这是「不可裁」的下界；其余内容行才是可裁候选。
            evc = gold_chars_in_prompt(prompt, span, ev_id)
            evc = min(evc, len(content))
            rest = len(content) - evc
            curb = current_turn_chars(prompt, con, int(r["cutoff_turn"]))
            detail.append(dict(
                id=r["id"], n=n, struct=struct, content=len(content),
                ev_id=ev_id, span=list(span) if span else None,
                evc=evc, rest=rest, trim=pct(rest, n),
                cur_turn=curb, cur_pct=pct(curb, n),
            ))
        con.close()
        if not detail:
            continue
        med = lambda key_: statistics.median(d[key_] for d in detail)
        mean = lambda key_: statistics.mean(d[key_] for d in detail)
        print("=== %s · %d 题 ===" % (persona, len(detail)))
        print("  提示词字符      中位 %6.0f   均值 %6.0f" % (med("n"), mean("n")))
        print("  结构字符        中位 %6.0f  占 %5.1f%%  (引用/时间戳/标题/列表符/系统前缀)" % (
            med("struct"), pct(mean("struct"), mean("n"))))
        print("  内容中文字符    中位 %6.0f  占 %5.1f%%" % (med("content"), pct(mean("content"), mean("n"))))
        print("  证据行字符      中位 %6.0f  占 %5.1f%%  (#E/#L 命中事件行)" % (
            med("evc"), pct(mean("evc"), mean("n"))))
        print("  其余可裁字符    中位 %6.0f  占 %5.1f%%  <-- 唯一可裁栏" % (
            med("rest"), mean("trim")))
        print("  可裁比例        中位 %5.1f%%  均值 %5.1f%%" % (med("trim"), mean("trim")))
        print("  当前轮行        中位 %6.0f  占中位 %5.1f%%  (>0 题 %d/%d)" % (
            med("cur_turn"), med("cur_pct"), sum(1 for d in detail if d["cur_turn"] > 0), len(detail)))
        buckets = Counter(min(10, int(d["trim"] // 10)) for d in detail)
        print("  可裁比例分布(10pt档) ", dict(sorted(buckets.items())))
        print()
        if args.dump:
            out = args.dump.replace(".jsonl", "-%s.jsonl" % persona)
            with open(out, "w", encoding="utf-8") as fh:
                for d in detail:
                    fh.write(json.dumps(d, ensure_ascii=False) + "\n")
            print("  逐题 -> %s" % out)


if __name__ == "__main__":
    main()
