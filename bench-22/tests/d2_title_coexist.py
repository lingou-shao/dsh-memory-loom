# -*- coding: utf-8 -*-
"""D-2 只读测量：真实块里「同 title 的两个事件」到底会不会同时出现。

**不改产品**。只做三件事：按 809 题逐题灌历史、取真实 block、把块里
「我们一起经历过」那一段的事件行反查回 `events` 表。

为什么要反查而不是直接比整行文本：

`byEvent` 只比 `title`（见 `loom-bridge.mjs` 的 `sources()`），块里印的却是
`eventText(event)`（`title` 是 `summary` 前缀时只留 `summary`，否则 `title：summary`）。
所以两条渲染出来**不一样**的行，可能挂在同一个 `title` 上——只统计「块内重复文本」
会漏掉这一整类。

判据（全部落在「块里真的出现了几行同 title 的事件」上，不推测）：

1. `lines`：本块「我们一起经历过」段里的事件行（`- [MM-DD] 正文`）。
2. 每行去掉 `- `、`[日期]` 与行尾括号注记（与产品 `content_lines` 同一套正则），
   再按 `eventText` 的全量映射反查 `events` 行。
3. **同 title 组** = 两条或以上不同的块内行，其反查结果里有同一个 `title`。
4. 每组再记：`summary` 是否不同、`l0_from..l0_to` 是否不同、渲染文本是否相同。
5. 对每组再问一次 `sources()`（只读 RPC），看它给这两行返回的是不是同一个 span——
   这是「错记」的**直接观测**，不是推断。

自检（不过就不许出结论）：

* 每条块内事件行都必须能被**某一条** `events` 行复现（`eventText` 相等）。
  反查不上的行数 > 0 时打出前 5 条原文，并在汇总里标 `unresolved > 0`。
  这条自检是防「文本匹配悄悄一条都没匹配上，于是分母看着很干净」。
* 分母分别报 809（exam 全量）与 628（`evidence_turns` 非空，用户指定的口径）。

用法：

    python bench-22/tests/d2_title_coexist.py --out work/d2/items.jsonl \\
        --summary work/d2/summary.json
"""

import argparse
import collections
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)


def _pick(env, *parts):
	cands = []
	if os.environ.get(env):
		cands.append(os.environ[env])
	cands.append(os.path.join(BENCH, "..", "..", "cmb-2.2", *parts))
	cands.append(os.path.join(os.path.expanduser("~"), "Desktop", "cmb-2.2", *parts))
	for c in cands:
		if os.path.isdir(c):
			return os.path.abspath(c)
	return os.path.abspath(cands[-1])


HARNESS = _pick("BENCH22_HARNESS", "benchmark-2.2", "harness")
DATA = _pick("BENCH22_DATA", "benchmark-2.2", "dataset")
sys.path.insert(0, HARNESS)
sys.path.insert(0, BENCH)

os.environ.setdefault("LOOM_EXPAND_CHARS", "0")

from loom_system import LoomSystem, _ms  # noqa: E402

EVENTS_HEADER = "我们一起经历过"
SECTION_RE = re.compile(r"^【(.+?)】\s*$")
EVENT_LINE = re.compile(r"^-\s*\[[^\]]{0,40}\]\s*(.+)$")


def jl(path):
	with open(path, encoding="utf-8") as fh:
		return [json.loads(line) for line in fh if line.strip()]


def event_sections(block):
	"""把块按 `【标题】` 切开，返回 [(标题, [行…])]。"""
	out = []
	title = None
	buf = []
	for raw in (block or "").splitlines():
		m = SECTION_RE.match(raw.strip())
		if m:
			if title is not None:
				out.append((title, buf))
			title = m.group(1).strip()
			buf = []
			continue
		if title is not None:
			buf.append(raw)
	if title is not None:
		out.append((title, buf))
	return out


def clean_body(text):
	"""与 `loom_system.content_lines` 同一套清理：去行首 `[日期]`、去行尾括号注记。"""
	body = text.strip()
	body = re.sub(r"^\[[^\]]{0,40}\]\s*", "", body).strip()
	body = re.sub(r"[（(][^）)]{0,60}[）)]\s*$", "", body).strip()
	return body


def identity_for(db_path, sid):
	"""会话归属的身份。

	不能拿 `sid`（M01/M02）当 `identity_id`：产品里未绑定的会话归 `master`，
	真实库的 `events.identity_id` 就是 `master`。按 C 那次修复的链路走
	`sid → sessions.identity_id`，取不到再退回库里实际出现的那个身份。
	顺手把「库里有几个身份」也报出来——多个身份就得按会话分开算。
	"""
	import sqlite3

	con = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
	try:
		row = con.execute("SELECT identity_id FROM sessions WHERE session_id = ?", (sid,)).fetchone()
		seen = [r[0] for r in con.execute("SELECT DISTINCT identity_id FROM events").fetchall()]
	finally:
		con.close()
	return (row[0] if row else None) or (seen[0] if seen else "master"), seen


def build_index(db_path, identity):
	"""`eventText` → [事件行]。**全量**建，不按相似度筛——筛的是检索，不是身份。"""
	import sqlite3

	con = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
	try:
		rows = con.execute(
			"""SELECT id, title, summary, l0_from, l0_to, ended_at, status
			   FROM events WHERE identity_id = ?""",
			(identity,),
		).fetchall()
	finally:
		con.close()
	idx = collections.defaultdict(list)
	for rid, title, summary, l0f, l0t, ended, status in rows:
		title = (title or "").strip()
		summary = (summary or "").strip()
		if not title:
			text = summary
		elif not summary or summary == title:
			text = title
		elif summary.startswith(title):
			text = summary
		else:
			text = "%s：%s" % (title, summary)
		idx[text].append(
			{
				"id": rid,
				"title": title,
				"summary": summary,
				"l0": [l0f, l0t],
				"ended_at": ended,
				"status": status,
			}
		)
	return idx, len(rows)


def measure_block(block, idx, client, sid, used_turns=None):
	"""一块 → 事件行、反查结果、同 title 组。

	`used_turns` 给了就算影响面：某条真区间被 `LIMIT 1` 压掉之后，它的轮次还有没有
	从别的地方（检索展开、别的块行）进 `used_turns`。这一步不加，只能说「错了」，
	说不出「少记了哪个轮」。
	"""
	used = set(int(t) for t in (used_turns or []))
	lines = []
	unresolved = []
	n_events = 0
	for title, body_lines in event_sections(block):
		if title != EVENTS_HEADER:
			continue
		for raw in body_lines:
			m = EVENT_LINE.match(raw.strip())
			if not m:
				continue
			n_events += 1
			full = m.group(1).strip()
			cands = idx.get(full) or idx.get(clean_body(full)) or []
			if not cands:
				unresolved.append(full)
			lines.append(
				{
					"text": full,
					"clean": clean_body(full),
					"unresolved": not cands,
					"candidates": cands,
				}
			)

	by_title = collections.defaultdict(list)
	for i, line in enumerate(lines):
		for cand in line["candidates"]:
			by_title[cand["title"]].append(i)

	groups = []
	for title, who in sorted(by_title.items()):
		who = sorted(set(who))
		if len(who) < 2:
			continue
		cands = [c for i in who for c in lines[i]["candidates"]]
		ranges = {(c["l0"][0], c["l0"][1]) for c in cands}
		summaries = {c["summary"] for c in cands}
		texts = {lines[i]["text"] for i in who}
		# 「可不可达」：Python 的 `content_lines` 与桥的 `if (line.length < 4) continue`
		# **两处都**要求正文 ≥ 4 字。短于 4 字的行根本不会进 `sources()`，
		# 也就不可能被错记——把它们和真正能错记的分开算，是这条测量的关键。
		eligible = [i for i in who if len(lines[i]["clean"]) >= 4]
		group = {
			"title": title,
			"line_indexes": who,
			"n_lines": len(who),
			"n_eligible": len(eligible),
			"eligible": len(eligible) >= 2,
			"n_candidates": len(cands),
			"distinct_ranges": sorted([list(r) for r in ranges]),
			"distinct_summaries": len(summaries),
			"same_range": len(ranges) <= 1,
			"same_summary": len(summaries) <= 1,
			"same_rendered_text": len(texts) <= 1,
			"event_ids": sorted({c["id"] for c in cands}),
			"lines": [lines[i]["clean"] for i in who],
			"line_lens": [len(lines[i]["clean"]) for i in who],
		}
		# 直接观测：**逐行**问 `sources()`（不能去重——去重了就看不出「两行拿到同一个
		# span」，而那正是错记的形状）。每一行再做一次「答案是否唯一」的判断。
		per_line = []
		for i in who:
			body = lines[i]["clean"]
			item = {"text": body, "len": len(body), "reachable": len(body) >= 4}
			if item["reachable"]:
				try:
					spans = client.rpc("sources", sid=sid, lines=[body]).get("spans") or []
				except Exception as error:  # noqa: BLE001 - 取证失败不该带走整题
					spans = ["ERR: %s" % error]
				item["spans"] = spans
				item["span"] = spans[0] if spans else None
			else:
				item["spans"] = []
				item["span"] = None
			item["candidate_ranges"] = sorted([list(c["l0"]) for c in lines[i]["candidates"]])
			per_line.append(item)
		group["sources_by_line"] = per_line
		# 折叠 = 两行及以上可达、拿到的 span 完全相同，而这一组候选事件的真区间不止一个。
		# 此时「两行各自来自哪条事件」由 span 已无法区分 —— 至少有一行是错记。
		# （不能拿「每行的 candidate_ranges 不同」当条件：同文的两行反查结果天然一样，
		#  那正是歧义本身，用它当条件是循环论证。）
		reached = [x for x in per_line if x["reachable"] and isinstance(x["span"], list)]
		sigs = {json.dumps(x["span"], sort_keys=True) for x in reached}
		group["sources_collapsed"] = bool(
			len(reached) >= 2 and len(sigs) == 1 and len(ranges) > 1
		)
		# 影响面：被压掉的区间 → 轮次 → 有没有仍进 used_turns
		got_sigs = {json.dumps(x["span"], sort_keys=True) for x in reached}
		lost = [list(r) for r in sorted(ranges) if json.dumps([r[0], r[1]]) not in got_sigs]
		group["lost_ranges"] = []
		for rg in lost:
			entry = {"range": rg, "turns": [], "turns_in_used": [], "turns_missing": []}
			try:
				turns = [int(t) for t in client.rpc("usedTurns", sid=sid, spans=[rg]).get("turns") or []]
			except Exception as error:  # noqa: BLE001
				entry["error"] = str(error)
				turns = []
			entry["turns"] = turns
			entry["turns_in_used"] = [t for t in turns if t in used]
			entry["turns_missing"] = [t for t in turns if t not in used]
			group["lost_ranges"].append(entry)
		group["loses_turn"] = bool(any(e["turns_missing"] for e in group["lost_ranges"]))
		groups.append(group)

	return {
		"n_event_lines": n_events,
		"unresolved": unresolved,
		"lines": lines,
		"groups": groups,
	}


class _FakeClient:
	"""自检用：`sources()` 按 title 匹配，所以同 title 的两行永远拿同一个 span。"""

	def __init__(self, span):
		self.span = span
		self.calls = []

	def rpc(self, op, **kw):
		self.calls.append((op, kw))
		if op == "sources":
			return {"spans": [self.span for _ in kw.get("lines") or []]}
		if op == "usedTurns":
			return {"turns": []}
		raise AssertionError("自检不该调 %s" % op)


def self_test():
	"""证明三件事：短行不算可达、异 summary 也能被抓到、折叠能判出来。

	一个只会报 0 的探针比没有更糟——它给出「查过了，没有」的错觉。
	"""
	ok = True

	def check(name, got, want):
		nonlocal ok
		flag = got == want
		ok = ok and flag
		print("  %s %-36s got=%r want=%r" % ("✓" if flag else "✗", name, got, want))

	# 1) 短行（<4 字）：两条「嗯」不可达
	idx = {
		"嗯": [
			{"id": 1, "title": "嗯", "summary": "嗯", "l0": [1, 2], "ended_at": 0, "status": "active"},
			{"id": 2, "title": "嗯", "summary": "嗯", "l0": [3, 4], "ended_at": 0, "status": "active"},
		]
	}
	block = "【长期记忆】\n【我们一起经历过】\n- [09-01] 嗯\n- [09-02] 嗯\n"
	got = measure_block(block, idx, _FakeClient([1, 2]), "s")
	check("短行：1 组", len(got["groups"]), 1)
	check("短行：不可达", got["groups"][0]["eligible"], False)

	# 2) 同 title 同 summary、异区间：可达，且 sources 折叠
	text = "说说看这件事"
	idx = {
		text: [
			{"id": 1, "title": text, "summary": text, "l0": [1, 2], "ended_at": 0, "status": "active"},
			{"id": 2, "title": text, "summary": text, "l0": [9, 10], "ended_at": 0, "status": "active"},
		]
	}
	block = "【长期记忆】\n【我们一起经历过】\n- [09-01] %s\n- [09-02] %s\n" % (text, text)
	got = measure_block(block, idx, _FakeClient([9, 10]), "s")
	g = got["groups"][0]
	check("同文：可达", g["eligible"], True)
	check("同文：异区间", g["same_range"], False)
	check("同文：sources 折叠", g["sources_collapsed"], True)

	# 3) 同 title、**不同 summary**（渲染文本不同）：这正是「只比整行文本」会漏掉的那类
	title = "去菜市场"
	idx = {
		"去菜市场：买了三斤排骨，老板还多给了一把葱": [
			{"id": 1, "title": title, "summary": "买了三斤排骨，老板还多给了一把葱", "l0": [5, 6], "ended_at": 0, "status": "active"}
		],
		"去菜市场：回来的路上碰见了老周，聊了半小时": [
			{"id": 2, "title": title, "summary": "回来的路上碰见了老周，聊了半小时", "l0": [40, 41], "ended_at": 0, "status": "active"}
		],
	}
	block = (
		"【长期记忆】\n【我们一起经历过】\n"
		"- [09-01] 去菜市场：买了三斤排骨，老板还多给了一把葱\n"
		"- [09-05] 去菜市场：回来的路上碰见了老周，聊了半小时\n"
	)
	got = measure_block(block, idx, _FakeClient([40, 41]), "s")
	g = got["groups"][0]
	check("异 summary：1 组", len(got["groups"]), 1)
	check("异 summary：可达", g["eligible"], True)
	check("异 summary：渲染不同文", g["same_rendered_text"], False)
	check("异 summary：summary 不同", g["same_summary"], False)
	check("异 summary：异区间", g["same_range"], False)
	check("异 summary：sources 折叠", g["sources_collapsed"], True)

	# 4) 反查自检：对不上的行必须记进 unresolved
	got = measure_block("【长期记忆】\n【我们一起经历过】\n- [09-01] 库里没有这句\n", idx, _FakeClient([1, 2]), "s")
	check("反查不上：记账", len(got["unresolved"]), 1)
	return 0 if ok else 1


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--self-test", action="store_true", help="只跑合成自检，证明探针会响")
	ap.add_argument("--out", default=os.path.join(BENCH, "work", "d2", "items.jsonl"))
	ap.add_argument("--summary", default=os.path.join(BENCH, "work", "d2", "summary.json"))
	ap.add_argument("--log", default=os.path.join(BENCH, "work", "d2", "run.log"))
	ap.add_argument("--limit", type=int, default=0)
	ap.add_argument("--persona", default="both", choices=["M01", "M02", "both"])
	args = ap.parse_args()

	if args.self_test:
		return self_test()

	key = {k["id"]: k for k in jl(os.path.join(DATA, "review-only", "answer-key.jsonl"))}
	items = []
	for row in jl(os.path.join(DATA, "exam-inputs.jsonl")):
		k = key.get(row["id"])
		if k is None:
			continue
		items.append(
			{
				"id": row["id"],
				"persona": row["persona"],
				"cutoff_turn": row["cutoff_turn"],
				"question": row["question"],
				"now": row["now"],
				"has_evidence": bool(k.get("evidence_turns")),
			}
		)
	personas = ["M01", "M02"] if args.persona == "both" else [args.persona]
	items = [i for i in items if i["persona"] in personas]
	if args.limit:
		keep = []
		for p in personas:
			keep += sorted([i for i in items if i["persona"] == p], key=lambda x: x["cutoff_turn"])[: args.limit]
		items = keep
	items.sort(key=lambda x: (x["persona"], x["cutoff_turn"]))

	hist = {}
	for p in personas:
		hist[p] = [
			{"turn": r["轮次"], "time": r["逻辑时间"], "user": r["用户消息"], "assistant": r["助手回复"]}
			for r in jl(os.path.join(DATA, "histories", "%s.jsonl" % p))
		]

	for path in (args.out, args.summary, args.log):
		os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
	fh = open(args.out, "w", encoding="utf-8")
	log = open(args.log, "w", encoding="utf-8")

	def say(line):
		print(line, flush=True)
		log.write(line + "\n")
		log.flush()

	rows = []
	started = time.time()
	for p in personas:
		person = [i for i in items if i["persona"] == p]
		if not person:
			continue
		system = LoomSystem()
		system.sid = p
		pos = 0
		say("%s: %d 题，历史 %d 轮" % (p, len(person), len(hist[p])))
		t0 = time.time()
		for n, item in enumerate(person):
			while pos < item["cutoff_turn"]:
				row = hist[p][pos]
				system.ingest({"turn": row["turn"], "time": row["time"], "user": row["user"], "assistant": row["assistant"]})
				pos += 1
			ret = system.retrieve(item["question"], item["now"], item["cutoff_turn"], item["id"])
			# 与 retrieve() 内部同参数再取一次：同一个 now、同一个库状态，
			# 返回就是提示词里那一份块（`retrieve` 第 693 行调的就是它）。
			block = system.client.rpc("block", sid=p, now=_ms(item["now"]))["text"]
			# 库路径：`LoomClient` 自己建的临时目录里的 loom.db
			who, identities = identity_for(system.client.db, p)
			if len(identities) != 1:
				say("  ⚠ %s 库里有 %d 个身份 %s，按 %s 统计" % (item["id"], len(identities), identities, who))
			idx, n_events_total = build_index(system.client.db, who)
			got = measure_block(block, idx, system.client, p, used_turns=ret.used_turns)
			rows.append(
				{
					"id": item["id"],
					"persona": p,
					"cutoff_turn": item["cutoff_turn"],
					"has_evidence": item["has_evidence"],
					"block_lines": ret.meta.get("block_lines", 0),
					"block_chars": len(block),
					"identity": who,
					"identities_in_db": identities,
					"n_events_total": n_events_total,
					"n_event_lines": got["n_event_lines"],
					"unresolved": got["unresolved"],
					"groups": got["groups"],
					"n_groups": len(got["groups"]),
					"used_turns": sorted(int(t) for t in (ret.used_turns or [])),
					"used_base": ret.meta.get("used_base", []),
					"used_refs": ret.meta.get("used_refs", []),
					"block": block,
					"lines": got["lines"],
				}
			)
			fh.write(json.dumps(rows[-1], ensure_ascii=False) + "\n")
			fh.flush()
			if (n + 1) % 20 == 0 or n + 1 == len(person):
				say(
					"  [%d/%d] 灌到第 %d 轮，本段 %.0fs / 全程 %.0fs，命中组 %d"
					% (n + 1, len(person), pos, time.time() - t0, time.time() - started, sum(r["n_groups"] for r in rows))
				)
		system.close()
		say("%s 完成 %.0fs" % (p, time.time() - t0))
	fh.close()

	# ── 汇总：分母、命中、自检 ────────────────────────────────────────────
	unresolved_all = [(r["id"], u) for r in rows for u in r["unresolved"]]
	with_dup = [r for r in rows if r["n_groups"] > 0]
	with_dup_ev = [r for r in with_dup if r["has_evidence"]]


	def block_stats(subset):
		return {
			"blocks": len(subset),
			"blocks_with_events": sum(1 for r in subset if r["n_event_lines"] > 0),
			"event_lines": sum(r["n_event_lines"] for r in subset),
			"blocks_with_group": sum(1 for r in subset if r["n_groups"] > 0),
			"groups": sum(r["n_groups"] for r in subset),
			"groups_eligible": sum(1 for r in subset for g in r["groups"] if g["eligible"]),
			"blocks_with_eligible": sum(1 for r in subset if any(g["eligible"] for g in r["groups"])),
			"eligible_diff_range": sum(1 for r in subset for g in r["groups"] if g["eligible"] and not g["same_range"]),
			"eligible_same_range": sum(1 for r in subset for g in r["groups"] if g["eligible"] and g["same_range"]),
			"eligible_diff_summary": sum(1 for r in subset for g in r["groups"] if g["eligible"] and not g["same_summary"]),
			"short_only_groups": sum(1 for r in subset for g in r["groups"] if not g["eligible"]),
			"groups_same_range": sum(1 for r in subset for g in r["groups"] if g["same_range"]),
			"groups_diff_range": sum(1 for r in subset for g in r["groups"] if not g["same_range"]),
			"groups_same_summary": sum(1 for r in subset for g in r["groups"] if g["same_summary"]),
			"groups_diff_summary": sum(1 for r in subset for g in r["groups"] if not g["same_summary"]),
			"groups_same_rendered": sum(1 for r in subset for g in r["groups"] if g["same_rendered_text"]),
			"groups_sources_collapsed": sum(1 for r in subset for g in r["groups"] if g["sources_collapsed"]),
			"elig_lost_turn": sum(1 for r in subset for g in r["groups"] if g["eligible"] and g.get("loses_turn")),
			"missing_turns": sum(
				len(e["turns_missing"]) for r in subset for g in r["groups"] for e in g.get("lost_ranges") or []
			),
		}

	summary = {
		"ts": time.strftime("%Y-%m-%d %H:%M:%S"),
		"items_total": len(rows),
		"event_lines_total": sum(r["n_event_lines"] for r in rows),
		"unresolved_lines": len(unresolved_all),
		"unresolved_samples": unresolved_all[:5],
		"all_809": block_stats(rows),
		"evidence_628": block_stats([r for r in rows if r["has_evidence"]]),
		"hit_ids": [r["id"] for r in with_dup],
		"hit_ids_evidence": [r["id"] for r in with_dup_ev],
	}
	with open(args.summary, "w", encoding="utf-8") as oh:
		json.dump(summary, oh, ensure_ascii=False, indent=1)

	say("\n=== 汇总 ===")
	say("题数 %d，块内事件行 %d，反查不上 %d" % (len(rows), summary["event_lines_total"], len(unresolved_all)))
	for name, st in (("809 全量", summary["all_809"]), ("628 有证据轮", summary["evidence_628"])):
		say(
			"%s: 块 %d（有事件段 %d），事件行 %d；同 title 组 %d，其中**可达**（≥2 行 ≥4 字）%d 组 / %d 块（%.1f%%）；"
			"可达里异区间 %d、同区间 %d、异 summary %d；短文本组（<4 字，桥不进）%d；"
			"渲染同文 %d；sources 折叠 %d；折叠后真丢了轮次 %d 组（共 %d 个轮次）"
			% (
				name,
				st["blocks"],
				st["blocks_with_events"],
				st["event_lines"],
				st["groups"],
				st["groups_eligible"],
				st["blocks_with_eligible"],
				100.0 * st["blocks_with_eligible"] / max(1, st["blocks"]),
				st["eligible_diff_range"],
				st["eligible_same_range"],
				st["eligible_diff_summary"],
				st["short_only_groups"],
				st["groups_same_rendered"],
				st["groups_sources_collapsed"],
				st["elig_lost_turn"],
				st["missing_turns"],
			)
		)
	if unresolved_all:
		say("⚠ 反查不上 %d 行，前 5 条：%s" % (len(unresolved_all), unresolved_all[:5]))
	log.close()
	return 1 if unresolved_all else 0


if __name__ == "__main__":
	sys.exit(main())
