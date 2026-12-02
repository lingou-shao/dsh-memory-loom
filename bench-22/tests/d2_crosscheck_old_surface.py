# -*- coding: utf-8 -*-
"""D-2 交叉核对：用**上一版取面已经存下来的提示词**再算一遍「块内重复事件行」。

为什么要有这一步：主测量是现跑的（产品 = D-1/D-7 之后），如果只有一个来源，
「628 题里 0 个自然触发」和「探针根本没量到事件行」长得一样。
这里换一份**独立产物**（`work/surface-22-v3.jsonl`，809 题，2026-11-12 取的）
只做一件事：块里「我们一起经历过」段有没有两行完全相同的正文。

口径差别必须先说清：

* 这份产物只有提示词，没有库，因此**只能**比渲染后的整行文本；
  「同 title、不同 summary」那一类它看不见 —— 所以它的数是**下界**。
* 它不是基线（那一版的库与当前跑法未必逐字节相同），只用来交叉核对
  「重复行是否存在、在哪些题上」。结论以现跑那份为准。
"""

import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

SECTION_RE = re.compile(r"^【(.+?)】\s*$")
EVENT_LINE = re.compile(r"^-\s*\[[^\]]{0,40}\]\s*(.+)$")
EVENTS_HEADER = "我们一起经历过"


def block_of(prompt):
	"""从提示词里切出常驻块（`【常驻记忆】` 到 `【检索到的记忆】` 之间）。"""
	start = prompt.find("【常驻记忆】")
	if start < 0:
		return ""
	start += len("【常驻记忆】")
	end = prompt.find("【检索到的记忆】", start)
	return prompt[start:end if end >= 0 else len(prompt)]


def event_lines(block):
	out = []
	title = None
	for raw in block.splitlines():
		m = SECTION_RE.match(raw.strip())
		if m:
			title = m.group(1).strip()
			continue
		if title != EVENTS_HEADER:
			continue
		m = EVENT_LINE.match(raw.strip())
		if m:
			out.append(m.group(1).strip())
	return out


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--surface", default=os.path.join(HERE, "..", "work", "surface-22-v3.jsonl"))
	ap.add_argument("--out", default=os.path.join(HERE, "..", "work", "d2", "crosscheck.json"))
	args = ap.parse_args()

	items = []
	with open(args.surface, encoding="utf-8") as fh:
		for line in fh:
			if line.strip():
				items.append(json.loads(line))

	rows = []
	for it in items:
		lines = event_lines(block_of(it.get("prompt") or ""))
		seen = {}
		for one in lines:
			seen[one] = seen.get(one, 0) + 1
		dups = {k: v for k, v in seen.items() if v > 1}
		rows.append(
			{
				"id": it["id"],
				"persona": it["persona"],
				"n_event_lines": len(lines),
				"dup_texts": dups,
			}
		)

	hit = [r for r in rows if r["dup_texts"]]
	summary = {
		"surface": os.path.abspath(args.surface),
		"items": len(rows),
		"items_with_dup_line": len(hit),
		"event_lines": sum(r["n_event_lines"] for r in rows),
		"dup_groups": sum(len(r["dup_texts"]) for r in hit),
		"hit_ids": [r["id"] for r in hit],
		"detail": hit,
		"note": "只有渲染文本，不含同 title 不同 summary；因此是下界，不是基线。",
	}
	os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
	with open(args.out, "w", encoding="utf-8") as oh:
		json.dump(summary, oh, ensure_ascii=False, indent=1)
	print(
		"%d 题，事件行 %d，有重复行的题 %d，重复组 %d"
		% (summary["items"], summary["event_lines"], summary["items_with_dup_line"], summary["dup_groups"])
	)
	for r in hit[:10]:
		print("  %s  %s" % (r["id"], list(r["dup_texts"].items())[:2]))
	return 0


if __name__ == "__main__":
	sys.exit(main())
