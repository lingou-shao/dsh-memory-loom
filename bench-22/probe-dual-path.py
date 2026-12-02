# -*- coding: utf-8 -*-
"""覆盖率双路径归因验证（评审任务书，2026-11-19）。

本轮不改产品、不调参、不扩容、不改变候选集。只取证。

架构事实（已从 loom_system.py:189-252 逐行核过）：
  - block  → recallFor → recall，写 traces(operation='recall')，ids=候选池 C；
  - search → memory_search（不写 trace），结果的 #F/#E/#P 行经 turnsOfRefs 解回 refs；
  - used_base = #L 正则 + 常驻块 sources；used_turns = base ∪ refs。
  所以 base 路根本不经过 recall 候选池——P(E∈U)=P(E∈C)·P(E∈U|C) 对 base 路不成立。

每题同一次 retrieve 取齐：
  C    = 紧邻 recall trace 的 ids（行级 kind:id）+ 解回 turn
  base = meta.used_base；refs = meta.used_refs；used = used_turns
并逐题验证三条件（同源/并集关系/证据映射），不过就停，不扩全量。

必须在 00c16e5 的 worktree 里跑（脚本所在目录决定 bridge/lib 版本）：
  python bench-22/probe-dual-path.py --out <abs.jsonl> --limit 30
"""

import argparse
import datetime
import json
import os
import re
import sqlite3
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
from loom_system import LoomSystem, _ms  # noqa: E402

CTRL = {"no_due_control", "condition_control"}
SEARCH_SEG = "【检索到的记忆】\n"


def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def turns_of(ids, db):
    """kind:id 候选 → {id: set(turn)}；fact 解 source_ids，event 解 l0 区间。"""
    out = {}
    for raw in ids:
        kind, _, num = raw.partition(":")
        if kind not in ("fact", "event") or not str(num).isdigit():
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


def event_ids_for_turns(ev_turns, db):
    """独立从 events 表查覆盖证据轮的 event 行 id（不从候选池反推，避免循环论证）。"""
    if not ev_turns:
        return []
    ph = ",".join("?" * len(ev_turns))
    rids = [r[0] for r in db.execute(f"SELECT id FROM l0 WHERE turn IN ({ph})", tuple(ev_turns))]
    ridset = set(rids)
    out = []
    for eid, lo, hi in db.execute("SELECT id, l0_from, l0_to FROM events"):
        if lo is None:
            continue
        hi = hi if hi is not None else lo
        if any(lo <= r <= hi for r in ridset):
            out.append(int(eid))
    return out


def search_refs_from_prompt(prompt):
    """retrieve 把完整 search 文本原样放进 prompt；从该段取全部 refs（含被截断未展开的）。"""
    if SEARCH_SEG not in prompt:
        return []
    seg = prompt.split(SEARCH_SEG, 1)[1].split("\n\n", 1)[0]
    return list(dict.fromkeys(re.findall(r"#([FEPL]\d+(?:-\d+)?)", seg)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--persona", default="M02")
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--exclude-control", type=int, default=1, help="1=排对照题（与51.7%口径一致）")
    ap.add_argument("--first-n", type=int, default=0, help="调试：只跑前N题（不改变选择顺序）")
    ap.add_argument("--ctx-dir", default="", help="冻结产物 ctx-0279 所在目录（默认主仓库 bench-22/work）")
    args = ap.parse_args()

    # bridge/lib 用脚本所在 worktree；冻结产物从主仓库读（未纳入 git）
    CTX_DIR = args.ctx_dir or os.path.normpath(os.path.join(
        os.path.expanduser("~"), "Documents", "GitHub", "dsh-memory-loom", "bench-22", "work"))
    if not os.path.isdir(CTX_DIR):
        raise SystemExit(f"ctx-dir 不存在：{CTX_DIR}")

    items = [i for i in load_items(DATA)
             if i.get("split") == "dev" and i.get("persona") == args.persona]
    by_id = {i["id"]: i for i in items}
    hist = load_histories(DATA)[args.persona]
    hist_turns = {int(r["turn"]) for r in hist}

    key = {r["id"]: r for r in jl(os.path.join(DATA, "review-only", "answer-key.jsonl"))}
    ctx = {r["id"]: r for r in jl(os.path.join(
        CTX_DIR, "ctx-0279", args.persona, "contexts.jsonl"))}

    # 与 ab-turns 同批：有证据轮 ∩ 历史、在冻结产物里、按 cutoff 排序
    todo = []
    for iid, c in ctx.items():
        it = by_id.get(iid)
        if not it:
            continue
        if args.exclude_control and it.get("probe_type") in CTRL:
            continue
        turns = {int(t) for t in (key.get(iid, {}).get("evidence_turns") or [])} & hist_turns
        if not turns:
            continue
        todo.append((int(c["cutoff_turn"]), iid, turns))
    todo.sort(key=lambda x: (x[0], x[1]))
    if args.first_n:
        todo = todo[: args.first_n]
    elif args.limit:
        todo = todo[: args.limit]

    # 冻结产物取值（做跨跑旁证，不作判决）
    frozen = ctx  # 同一次冻结产物；跨跑旁证用

    sysm = LoomSystem(sid=args.persona)
    pos = 0
    t0 = time.time()
    n = 0
    with open(args.out, "a", encoding="utf-8") as fh:
        for cut, iid, ev_turns in todo:
            it = by_id[iid]
            # 灌历史到 cutoff（单调，不回退）
            while pos < cut:
                t = hist[pos]
                sysm.ingest({"user": t["user"], "assistant": t["assistant"], "time": t["time"]})
                pos += 1
            now = it["now"]
            # 与官方 run_persona 一致：问句只作为参数传给 retrieve，绝不 ingest 进历史。
            # （probe-seat-auc 为了给 block 造 query 才灌问句，那是 M1 的特殊口径；
            #   本探针要复刻冻结产物 ctx-0279 的 used/base/refs，必须同官方协议。）
            ret = sysm.retrieve(it["question"], now, cut, item_id=iid)
            meta = ret.meta
            base = sorted({int(t) for t in (meta.get("used_base") or [])})
            refs = sorted({int(t) for t in (meta.get("used_refs") or [])})
            used = sorted({int(t) for t in (ret.used_turns or [])})
            srefs = search_refs_from_prompt(ret.prompt)

            # 紧邻的 recall trace（同一次 retrieve 内 block 触发）
            db = sqlite3.connect("file:%s?mode=ro" % sysm.client.db.replace("\\", "/"), uri=True)
            try:
                row = db.execute(
                    "SELECT at, detail FROM traces WHERE operation='recall' ORDER BY at DESC LIMIT 1"
                ).fetchone()
                if row is None:
                    print(f"[{iid}] 无 recall trace，跳过", flush=True)
                    continue
                trace_at, detail = int(row[0]), json.loads(row[1])
                c_ids = list(detail.get("ids") or [])
                tmap = turns_of(c_ids, db)
                cand_turns = sorted({t for v in tmap.values() for t in v})
                ev_event_ids = event_ids_for_turns(ev_turns, db)
            finally:
                db.close()

            # 层 1：候选池 C（行级与轮级两把尺）
            c_event_ids = {int(raw.split(":")[1]) for raw in c_ids
                           if raw.startswith("event:") and raw.split(":")[1].isdigit()}
            in_c_row = bool(c_event_ids & set(ev_event_ids))
            in_c_turn = bool(set(cand_turns) & ev_turns)
            # 层 2/3
            in_base = bool(set(base) & ev_turns)
            in_refs = bool(set(refs) & ev_turns)
            in_used = bool(set(used) & ev_turns)
            # 同源验证量
            now_ms = _ms(now)
            rec = {
                "question_id": iid,
                "persona": args.persona,
                "probe_type": it.get("probe_type"),
                "cutoff_turn": cut,
                "evidence_turns": sorted(ev_turns),
                "evidence_event_ids": sorted(ev_event_ids),
                "recall_candidate_ids": c_ids,
                "recall_candidate_turns": cand_turns,
                "search_refs": srefs,
                "used_base_turns": base,
                "used_refs_turns": refs,
                "used_turns": used,
                "evidence_in_candidate_row": in_c_row,
                "evidence_in_candidate_turn": in_c_turn,
                "evidence_in_base": in_base,
                "evidence_in_refs": in_refs,
                "evidence_in_union": in_used,
                # 验证字段
                "v_trace_at_eq_now": trace_at == now_ms,
                "v_trace_at": trace_at,
                "v_now_ms": now_ms,
                "v_used_eq_base_union_refs": set(used) == (set(base) | set(refs)),
                "v_refs_subset_of_candidate_turn": set(refs) <= set(cand_turns),
                "v_evidence_event_maps_to_turn": bool(
                    {t for v in tmap.values() for t in v} & ev_turns
                ) or bool(ev_event_ids),
                "v_union_eq_frozen": (
                    set(used) == {int(t) for t in (frozen.get(iid, {}).get("used_turns") or [])}
                    if iid in frozen else None
                ),
            }
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
            fh.flush()
            n += 1
            if n % 5 == 0:
                print(f"{args.persona} {n}/{len(todo)}  {time.time()-t0:.0f}s", flush=True)

    sysm.close()
    print(f"完成 {n} 题，{time.time()-t0:.0f}s，产物 {args.out}", flush=True)


if __name__ == "__main__":
    main()
