#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""任务 B（preferences 来源记账）的收集器：起进程、收 JSON、逐条断言。

用法
----
    python bench-22/tests/run_pref_tests.py --out <目录>            # 改后
    python bench-22/tests/run_pref_tests.py --baseline --out <目录> # 改前（用 LOOM_SYSTEM_DIR 指旧代码）

断言分三类，混在一起会骗人：
1. **前提守卫**：`used_base` 不许含偏好来源轮。它一含，`used_turns` 天然带那一轮，
   本任务的所有改动都测不出来（尺子朝好里偏）。这条挂了，其余结论一律作废。
2. **主结论**：偏好来源能被 `sources()` 反查、并进入 `used_turns`。
3. **不回归 / 边界记录**：失效偏好不计、无来源不猜、facts 老路不坏、
   行尾括号在 D-1 之后是**功能断言**（必须命中来源），不再是「失败也记录」。
"""

import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CASE_SCRIPT = os.path.join(HERE, "pref_source.py")

CASES = [
	"pref_active",
	"pref_inactive",
	"pref_null_source",
	"pref_null_source_event_collision",
	"pref_paren",
	"pref_paren_verbatim",
	"pref_no_crosstalk",
	"pref_facts_control",
]


def _run_case(case, out_dir):
	began = time.time()
	env = dict(os.environ)
	env.setdefault("PYTHONIOENCODING", "utf-8")
	proc = subprocess.run(
		[sys.executable, CASE_SCRIPT, "--case", case],
		capture_output=True,
		text=True,
		encoding="utf-8",
		errors="replace",
		env=env,
		timeout=600,
	)
	wall = round(time.time() - began, 4)
	payload = None
	error = None
	for line in reversed((proc.stdout or "").strip().splitlines()):
		line = line.strip()
		if not line.startswith("{"):
			continue
		try:
			payload = json.loads(line)
			break
		except json.JSONDecodeError:
			continue
	if payload is None:
		error = "case 没吐出 JSON（rc=%s）\nstdout 尾：%s\nstderr 尾：%s" % (
			proc.returncode,
			(proc.stdout or "")[-800:],
			(proc.stderr or "")[-800:],
		)
	if os.path.isdir(out_dir):
		with open(os.path.join(out_dir, "%s.diag.txt" % case), "w", encoding="utf-8") as fh:
			fh.write("rc=%s wall=%s\n--- stdout ---\n%s\n--- stderr ---\n%s\n" % (proc.returncode, wall, proc.stdout or "", proc.stderr or ""))
	return {
		"case": case,
		"rc": proc.returncode,
		"wall_seconds": wall,
		"payload": payload,
		"error": error,
	}


def _has_span(spans, point):
	"""spans 里是否有某个区间覆盖 point（含端点）。"""
	for one in spans or []:
		try:
			lo, hi = int(one[0]), int(one[-1])
		except (TypeError, ValueError, IndexError):
			continue
		if lo <= point <= hi:
			return True
	return False


def judge(obs):
	out = []

	def add(name, ok, detail=""):
		out.append({"name": name, "ok": bool(ok), "detail": str(detail)})

	case = obs["case"]
	pay = obs.get("payload")
	if obs.get("error") or not pay:
		add("case 正常返回 JSON", False, obs.get("error") or "无 payload")
		return out
	add("bench22 用的是真实评测包", pay.get("bench22") == "real", pay.get("bench22"))

	src = pay.get("source_l0")
	spans = pay.get("sources_spans") or []
	used = pay.get("used_turns") or []
	base = pay.get("used_base") or []
	exp_turn = pay.get("source_turn_expected")

	if case == "pref_active":
		# —— 前提守卫：必须放在最前面，它挂了后面全部无意义。
		# 看的是 prompt 里 `#L` 那一份（纯检索段贡献），不是 `used_base`——后者已经
		# 并进了 `sources()` 的结果，改后必然含偏好轮，那样守卫会永远红、也永远无意义。
		add(
			"前提：检索段 #L 窗口未覆盖偏好来源行（归因才干净）",
			not _has_span(pay.get("prompt_spans"), src),
			"prompt_spans=%s 期望不覆盖 %s（used_base=%s）" % (pay.get("prompt_spans"), src, base),
		)
		add("偏好进了常驻块", pay.get("block_has_pref") is True, "block_has_pref=%r" % pay.get("block_has_pref"))
		add("偏好只出现一次（来源唯一）", pay.get("block_pref_hits") == 1, "hits=%s" % pay.get("block_pref_hits"))
		# —— 主结论
		add("sources 能反查到偏好来源行", _has_span(spans, src), "spans=%s 期望覆盖 %s" % (spans, src))
		add("used_turns 含偏好来源轮", exp_turn in used, "used_turns=%s 期望含 %s" % (used, exp_turn))
		add("prompt 里确有这条偏好", pay.get("prompt_has_pref") is True, "prompt_has_pref=%r" % pay.get("prompt_has_pref"))

	elif case == "pref_inactive":
		add("失效偏好不进常驻块", pay.get("block_has_pref") is False, "block_has_pref=%r" % pay.get("block_has_pref"))
		add("失效偏好不给出来源", spans == [], "spans=%s" % (spans,))
		add("失效偏好不占 used_turns", exp_turn not in used, "used_turns=%s" % (used,))

	elif case == "pref_null_source":
		add("无来源偏好仍进常驻块", pay.get("block_has_pref") is True, "block_has_pref=%r" % pay.get("block_has_pref"))
		add("无来源时不猜 span", spans == [], "spans=%s" % (spans,))
		add("无来源不占 used_turns", exp_turn not in used, "used_turns=%s" % (used,))

	elif case == "pref_null_source_event_collision":
		ev = pay.get("collide_event") or {}
		ev_turn = ev.get("turn")
		ev_l0 = ev.get("l0_from")
		# —— 前提守卫：检索段不能天然覆盖事件那一行，否则 `used_turns` 含事件轮次
		# 跟本改动无关。`prompt_spans` 是 **l0 行号**（prompt 里的 `#L`），不是轮次；
		# 拿轮次去比会永远不覆盖，守卫等于没写。
		add(
			"前提：检索段 #L 窗口未覆盖事件行",
			not _has_span(pay.get("prompt_spans"), ev_l0),
			"prompt_spans=%s 期望不覆盖 l0=%s（轮次 %s；used_base=%s）" % (pay.get("prompt_spans"), ev_l0, ev_turn, base),
		)
		# —— 隔离：那条事件不许出现在块里（archived 不进 recentEvents），
		# 否则事件行自身的正常来源会混进 spans，下面的 `spans == []` 就换了含义
		add("事件未进常驻块（隔离成立）", pay.get("block_has_event_title") is False, "block_has_event_title=%r" % pay.get("block_has_event_title"))
		# —— 自检：这条事件本身必须能被 events 分支命中。不命中则 spans==[] 是假绿：
		# 只能说明事件没搭上，不能说明回退出口被封住
		add(
			"自检：该事件确实可被 events 分支命中",
			_has_span(pay.get("event_probe_spans"), ev.get("l0_from")),
			"event_probe_spans=%s 期望覆盖 %s" % (pay.get("event_probe_spans"), ev.get("l0_from")),
		)
		add("无来源偏好仍进常驻块", pay.get("block_has_pref") is True, "block_has_pref=%r" % pay.get("block_has_pref"))
		# —— 主结论：偏好存在但 source_l0 为 NULL 时必须到此为止，不许被 events 接住
		add("无来源偏好不借 events 猜来源", spans == [], "spans=%s（无来源偏好=%r，碰撞事件=%s）" % (spans, pay.get("pref_text"), ev))
		add("used_turns 未混入事件轮次", ev_turn not in used, "used_turns=%s 期望不含 %s" % (used, ev_turn))

	elif case == "pref_paren":
		add("括号偏好进了常驻块", pay.get("block_has_pref") is True, "block_has_pref=%r" % pay.get("block_has_pref"))
		# 两版行必须逐行对齐，`rawLines` 的下标才对得上
		add("清理后与原文两版行数相同", pay.get("lines_aligned") is True, "lines=%s verbatim=%s" % (pay.get("block_lines"), pay.get("block_lines_verbatim")))
		# 对照证据：只按清理后的正文查会落空（D-1 的成因）。不参与通过判定，
		# 但必须存在，否则「修好了」可能只是因为这条用例本来就没复现问题。
		add(
			"对照：只用清理后正文时查不到（D-1 成因仍在，已被原文匹配绕开）",
			pay.get("spans_clean_only") == [],
			"spans_clean_only=%s（非空说明 LINE_NOTE 没剥到这条）" % (pay.get("spans_clean_only"),),
		)
		# —— 主结论（D-1 之后是功能断言，不再只是记录）
		add("括号偏好能反查到来源行", _has_span(spans, src), "spans=%s 期望覆盖 %s" % (spans, src))
		add("used_turns 含偏好来源轮", exp_turn in used, "used_turns=%s 期望含 %s" % (used, exp_turn))

	elif case == "pref_paren_verbatim":
		pair = pay.get("pair") or {}
		a_l0, b_l0 = pair.get("a_l0"), pair.get("b_l0")
		add("括号偏好进了常驻块", pay.get("block_has_pref") is True, "block_has_pref=%r" % pay.get("block_has_pref"))
		add("清理后与原文两版行数相同", pay.get("lines_aligned") is True, "lines=%s verbatim=%s" % (pay.get("block_lines"), pay.get("block_lines_verbatim")))
		# 对照：只按清理后的正文查，A 那行会落到 B 的来源上（两条正文都是「我不吃香菜」）。
		# 这条证明「误删会串到另一条」这个风险真实存在，不是假想。
		clean_only = pay.get("spans_clean_only") or []
		add(
			"对照：只用清理后正文时 A 的轮次查不到（会串到 B）",
			not _has_span(clean_only, a_l0),
			"spans_clean_only=%s 期望不覆盖 a_l0=%s" % (clean_only, a_l0),
		)
		# —— 主结论：原文优先，A 行必须指到 A 自己的轮次，不许被 B 顶替
		sa = pay.get("spans_a_line") or []
		add("A 行（原文带括号）只指到自己那一轮", _has_span(sa, a_l0) and not _has_span(sa, b_l0), "spans_a_line=%s（a_l0=%s，b_l0=%s）" % (sa, a_l0, b_l0))
		# 块里两行都在，整块反查必须两条来源都出现（各归各）
		add("整块反查同时含两条来源", _has_span(spans, a_l0) and _has_span(spans, b_l0), "spans=%s（a_l0=%s，b_l0=%s）" % (spans, a_l0, b_l0))

	elif case == "pref_no_crosstalk":
		pair = pay.get("pair") or {}
		a_l0, b_l0 = pair.get("a_l0"), pair.get("b_l0")
		sa, sb = pay.get("spans_a") or [], pay.get("spans_b") or []
		add("短偏好只指到自己那一轮", _has_span(sa, a_l0) and not _has_span(sa, b_l0), "spans_a=%s（a_l0=%s，b_l0=%s）" % (sa, a_l0, b_l0))
		add("长偏好只指到自己那一轮", _has_span(sb, b_l0) and not _has_span(sb, a_l0), "spans_b=%s（a_l0=%s，b_l0=%s）" % (sb, a_l0, b_l0))

	elif case == "pref_facts_control":
		fs = pay.get("fact_sources") or []
		add("facts 的来源记账未回归", len(fs) > 0, "fact_sources=%s（库内 fact 行=%s，原文=%s）" % (fs, pay.get("facts_in_db"), pay.get("fact_texts")))

	return out


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--out", required=True)
	ap.add_argument("--baseline", action="store_true", help="标记为改前基线")
	ap.add_argument("--only", default="", help="逗号分隔的 case 名")
	args = ap.parse_args()

	wanted = [c.strip() for c in args.only.split(",") if c.strip()] or CASES
	os.makedirs(args.out, exist_ok=True)

	results = []
	for case in wanted:
		print("=== case %s ===" % case, flush=True)
		obs = _run_case(case, args.out)
		checks = judge(obs)
		obs["checks"] = checks
		results.append(obs)
		failed = [c for c in checks if not c["ok"]]
		print("  rc=%s wall=%ss 断言 %d/%d" % (obs["rc"], obs["wall_seconds"], len(checks) - len(failed), len(checks)), flush=True)
		for one in checks:
			print("   %s %s %s" % ("PASS" if one["ok"] else "FAIL", one["name"], one["detail"]), flush=True)
		if obs.get("error"):
			print("   !!! %s" % obs["error"], flush=True)

	total = sum(len(r["checks"]) for r in results)
	ok = sum(1 for r in results for c in r["checks"] if c["ok"])
	summary = {
		"kind": "baseline" if args.baseline else "after",
		"cases": len(results),
		"checks": total,
		"passed": ok,
		"results": results,
	}
	path = os.path.join(args.out, "baseline.json" if args.baseline else "result.json")
	with open(path, "w", encoding="utf-8") as fh:
		json.dump(summary, fh, ensure_ascii=False, indent=1)
	print("\n合计：%d case / %d 断言，%d 通过，%d 未过" % (len(results), total, ok, total - ok), flush=True)
	print("写入 %s" % path, flush=True)
	if ok != total:
		sys.exit(1)


if __name__ == "__main__":
	main()
