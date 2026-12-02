# -*- coding: utf-8 -*-
"""D-2 补证：块里那两行同 title 的事件，到底是哪两个 event。

上一版探针把块内 `[MM-DD]` 剥掉了，只用「渲染后的正文」去 `events` 里捞候选。
M01 大量重复口头禅（`有道理`/`在吗 T_T`）候选可达 4~9 条，于是「两行同文」
只能证明「块里印了同样两句话」，不能证明「它们是两条不同的事件」。

这一版只用已落盘的 `raw/items.jsonl`（块文本 + 每行候选 + 候选的 `ended_at`），
**不再跑产品**，按产品的 `shortDate` 规则把日期配回去：

* `shortDate` = `dayKey(value, tz)`；与「现在」同年时只留 `MM-DD`，否则 `YYYY-MM-DD`。
* 时区不是猜的：`UTC+8` 下 1335/1335 行都有候选能对上，`UTC+0` 有 229 行对不上——
  两种都跑、两种都写进结果，用「对不上」的条数反过来证明用的是哪个时区。

判定规则（不做「强行选一个」）：

* 日期 + 正文都命中且只有一个候选 → `unique`，记 event id / l0 区间；
* 命中多个（同一天说了两遍同一句）→ `ambiguous`，把候选全列出来；
* 一个都没有 → `none`（正常应为 0；不为 0 说明日期规则或时区假设错了）。

组级结论只对「同文对」下：两条同文行若都 `unique` 且 id 不同、区间不同 →
`distinct`；有一条 `ambiguous` → 整组记 `ambiguous`，不算通过也不算失败。
"""

import argparse
import collections
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

ZONES = (
	("UTC+8", timezone(timedelta(hours=8))),  # Asia/Shanghai 无夏令时，固定 +8 即精确
	("UTC+0", timezone.utc),
)

SECTION_RE = re.compile(r"^【(.+?)】\s*$")
EVENT_LINE = re.compile(r"^-\s*\[([^\]]{0,40})\]\s*(.+)$")
EVENTS_HEADER = "我们一起经历过"
MIN_LEN = 4


def day_key(ms, tz):
	return datetime.fromtimestamp(ms / 1000.0, tz).strftime("%Y-%m-%d")


def block_lines(block):
	"""块 → [(日期字符串, 正文)]，只取「我们一起经历过」段，保留日期。"""
	out = []
	in_section = False
	for raw in block.splitlines():
		s = raw.strip()
		m = SECTION_RE.match(s)
		if m:
			in_section = m.group(1).strip() == EVENTS_HEADER
			continue
		if not in_section:
			continue
		mm = EVENT_LINE.match(s)
		if mm:
			out.append((mm.group(1).strip(), mm.group(2).strip()))
	return out


def resolve(date_text, candidates, tz):
	"""日期 + 正文 → 唯一候选 / 多候选 / 无候选。返回 (status, 命中列表)。"""
	hit = []
	for c in candidates:
		key = day_key(c["ended_at"], tz)
		if len(date_text) == 10:
			if key == date_text:
				hit.append(c)
		elif key[5:] == date_text:
			hit.append(c)
	if len(hit) == 1:
		return "unique", hit
	if len(hit) > 1:
		return "ambiguous", hit
	return "none", hit


def measure(rows, tz_name, tz):
	"""全量逐行定身份，再按组判「是不是两条不同事件」。"""
	items = {}
	for r in rows:
		dl = block_lines(r["block"])
		cl = r["lines"]
		assert len(dl) == len(cl), "%s 块内行数与落盘行数不齐：%d vs %d" % (r["id"], len(dl), len(cl))
		lines = []
		for (date_text, text), line in zip(dl, cl):
			status, hit = resolve(date_text, line["candidates"], tz)
			lines.append(
				{
					"date": date_text,
					"text": text,
					"len": len(line["clean"]),
					"n_candidates": len(line["candidates"]),
					"status": status,
					"event_id": hit[0]["id"] if status == "unique" else None,
					"l0": hit[0]["l0"] if status == "unique" else None,
					"status_of_ids": [c["status"] for c in hit],
					"date_matched_ids": [c["id"] for c in hit],
				}
			)
		items[r["id"]] = {"persona": r["persona"], "has_evidence": r["has_evidence"], "lines": lines}
	return items


def verdicts(rows, items):
	"""对每个「可达组」的每对同文行判身份。"""
	groups_out = []
	counter = collections.Counter()
	for r in rows:
		lines = items[r["id"]]["lines"]
		for g in r["groups"]:
			if not g["eligible"]:
				continue
			idx = g["line_indexes"]
			pairs = []
			for text in sorted({lines[i]["text"] for i in idx}):
				same = [i for i in idx if lines[i]["text"] == text]
				if len(same) < 2:
					continue
				for a in range(len(same)):
					for b in range(a + 1, len(same)):
						la, lb = lines[same[a]], lines[same[b]]
						if la["status"] != "unique" or lb["status"] != "unique":
							verdict = "ambiguous"
						elif la["event_id"] != lb["event_id"]:
							verdict = "distinct"
						else:
							verdict = "same_id"
						pairs.append(
							{
								"text": text,
								"a": {"date": la["date"], "status": la["status"], "event_id": la["event_id"], "l0": la["l0"]},
								"b": {"date": lb["date"], "status": lb["status"], "event_id": lb["event_id"], "l0": lb["l0"]},
								"verdict": verdict,
							}
						)
			if pairs:
				vs = {p["verdict"] for p in pairs}
				verdict = "same_id" if "same_id" in vs else ("ambiguous" if "ambiguous" in vs else "distinct")
			else:
				# 组里没有同文对（同 title、文本不同），身份问题不在这里判；
				# 但可以顺手记下每行的 id 是否唯一确认。
				vs = {lines[i]["status"] for i in idx}
				verdict = "distinct_text" if vs == {"unique"} else ("ambiguous" if "ambiguous" in vs else "none")
			counter[verdict] += 1
			groups_out.append(
				{
					"id": r["id"],
					"persona": r["persona"],
					"has_evidence": r["has_evidence"],
					"title": g["title"],
					"n_lines": g["n_lines"],
					"n_candidates": g["n_candidates"],
					"distinct_ranges": g["distinct_ranges"],
					"sources_collapsed": g["sources_collapsed"],
					"verdict": verdict,
					"pairs": pairs,
					"lines": [
						{
							"date": lines[i]["date"],
							"text": lines[i]["text"][:40],
							"status": lines[i]["status"],
							"event_id": lines[i]["event_id"],
							"l0": lines[i]["l0"],
							"n_candidates": lines[i]["n_candidates"],
							# 歧义组要能看出「候选池里到底是哪几条」，否则只能写「无法确认」，
							# 说不出是因为同日同文。这两个字段是给那种情况留的。
							"date_matched_ids": lines[i]["date_matched_ids"],
							"status_of_ids": lines[i]["status_of_ids"],
						}
						for i in idx
					],
				}
			)
	return groups_out, counter


def run(rows, label):
	out = {}
	for tz_name, tz in ZONES:
		items = measure(rows, tz_name, tz)
		status = collections.Counter(v["status"] for it in items.values() for v in it["lines"])
		out[tz_name] = {"items": items, "status": status}
	chosen_name = "UTC+8"
	items = out[chosen_name]["items"]
	groups, counter = verdicts(rows, items)
	return {
		"label": label,
		"tz_check": {
			name: {
				"lines": sum(data["status"].values()),
				"unique": data["status"].get("unique", 0),
				"ambiguous": data["status"].get("ambiguous", 0),
				"none": data["status"].get("none", 0),
			}
			for name, data in out.items()
		},
		"tz_used": chosen_name,
		"groups_eligible": len(groups),
		"verdicts": dict(counter),
		"groups": groups,
	}


def self_test():
	"""日期规则、时区、歧义三条都要能自己验出来。"""
	ok = True
	tz8 = timezone(timedelta(hours=8))
	base = datetime(2026, 9, 21, 3, 30, tzinfo=tz8)  # UTC 还是 9-20
	ms = int(base.timestamp() * 1000)
	ok &= day_key(ms, tz8) == "2026-09-21"
	ok &= day_key(ms, timezone.utc) == "2026-09-20"
	cands = [{"id": 1, "ended_at": ms, "l0": [1, 2], "status": "active"}]
	ok &= resolve("09-21", cands, tz8)[0] == "unique"
	ok &= resolve("09-20", cands, tz8)[0] == "none"
	cands2 = cands + [{"id": 2, "ended_at": ms, "l0": [9, 10], "status": "active"}]
	ok &= resolve("09-21", cands2, tz8)[0] == "ambiguous"
	ok &= resolve("2026-09-21", cands, tz8)[0] == "unique"
	block = "【我们一起经历过】\n- [09-21] 有道理\n\n【别的】\n- [09-01] 不算\n"
	ok &= block_lines(block) == [("09-21", "有道理")]
	print("自检 %s（%d 项）" % ("全过" if ok else "**有失败**", 7))
	return 0 if ok else 1


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--items", default="", help="D-2 测量落盘的 items.jsonl")
	ap.add_argument("--out", default="", help="输出 JSON")
	ap.add_argument("--self-test", action="store_true")
	args = ap.parse_args()
	if args.self_test:
		return self_test()
	if not args.items or not args.out:
		ap.error("--items 与 --out 都要给")

	rows = []
	with open(args.items, encoding="utf-8") as fh:
		for line in fh:
			if line.strip():
				rows.append(json.loads(line))

	result = {
		"source": os.path.abspath(args.items),
		"items": len(rows),
		"all_809": run(rows, "809"),
		"evidence_628": run([r for r in rows if r["has_evidence"]], "628"),
	}
	# 明细全量留在 JSON 里（组数不多，不截断），命令行只打摘要。
	os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
	with open(args.out, "w", encoding="utf-8") as oh:
		json.dump(result, oh, ensure_ascii=False, indent=1)

	for key in ("all_809", "evidence_628"):
		blk = result[key]
		print("%s：可达组 %d，判定 %s" % (blk["label"], blk["groups_eligible"], json.dumps(blk["verdicts"], ensure_ascii=False)))
		for tz_name, st in blk["tz_check"].items():
			print("  时区 %-6s 行 %d：唯一 %d / 多候选 %d / 无匹配 %d" % (
				tz_name, st["lines"], st["unique"], st["ambiguous"], st["none"]))
	none_total = sum(blk["tz_check"][blk["tz_used"]]["none"] for blk in (result["all_809"], result["evidence_628"]))
	return 1 if none_total else 0


if __name__ == "__main__":
	sys.exit(main())
