#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""C（多身份 `sources()` 身份归属）的收集器：起进程、收 JSON、逐条断言。

用法
----
    python bench-22/tests/run_identity_tests.py --out <目录> --expect-sha256 <改后的 bridge sha256>
    LOOM_BRIDGE=<改前 bridge> python bench-22/tests/run_identity_tests.py --baseline \
        --out <目录> --expect-sha256 <改前的 bridge sha256>

为什么必须传 `--expect-sha256`
------------------------------
`LOOM_BRIDGE` 是 `loom_system` 在 import 期读一次的模块常量。臂名（`--baseline`）是我
自己说的，臂内容是不是我以为的那份，得由**子进程自己报上来的哈希**来核。少了这一步，
「改前 4 个断言挂」和「改后 0 个挂」可能只是同一份代码跑了两次（尺子朝好里偏的老毛病）。

断言分四类，混在一起会骗人
--------------------------
1. **前提守卫**：块里必须真有那行偏好、库里必须真有该身份的来源行、检索段 `#L` 窗口
   必须**不覆盖**该行。任一条挂了，后面的「来源对上了」都可能是别的原因造成的。
2. **主结论**：`sources()` 命中的是自己的来源行、且没串到另一身份。
3. **完整链路**：真实 `LoomSystem.retrieve()` 的 `used_turns` 里，自己的偏好轮只能来自
   常驻块回查；另一身份**独占**的轮次一个都不许出现。
4. **臂自洽**：四个组跑下来，两个身份都必须被推断成「命中的是自己的来源」。
"""

import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROBE = os.path.join(HERE, "identity_sources_probe.py")


def _run_probe(out_dir, tag):
	began = time.time()
	env = dict(os.environ)
	env.setdefault("PYTHONIOENCODING", "utf-8")
	proc = subprocess.run(
		[sys.executable, PROBE],
		capture_output=True,
		text=True,
		encoding="utf-8",
		errors="replace",
		env=env,
		timeout=900,
	)
	wall = round(time.time() - began, 4)
	payload = None
	for line in reversed((proc.stdout or "").strip().splitlines()):
		line = line.strip()
		if not line.startswith("{"):
			continue
		try:
			payload = json.loads(line)
			break
		except json.JSONDecodeError:
			continue
	if os.path.isdir(out_dir):
		with open(os.path.join(out_dir, "%s.diag.txt" % tag), "w", encoding="utf-8") as fh:
			fh.write(
				"rc=%s wall=%s\nLOOM_BRIDGE=%s\n--- stdout ---\n%s\n--- stderr ---\n%s\n"
				% (proc.returncode, wall, env.get("LOOM_BRIDGE", "(未设置)"), proc.stdout or "", proc.stderr or "")
			)
	return {"rc": proc.returncode, "wall_seconds": wall, "payload": payload}


def _group_label(run):
	return "%s/%s" % ("same_text" if run["same_text"] else "distinct", "+".join(run["order"]))


def judge(obs, expect_sha256):
	out = []

	def add(name, ok, detail=""):
		out.append({"name": name, "ok": bool(ok), "detail": str(detail)})

	pay = obs.get("payload")
	if not pay or not pay.get("ok"):
		add("探针正常返回 JSON", False, (pay or {}).get("error") or "无 payload（rc=%s）" % obs.get("rc"))
		return out
	add("bench22 用的是真实评测包", pay.get("bench22") == "real", pay.get("bench22"))

	bridge = pay.get("bridge") or {}
	add(
		"臂归属：子进程实际加载的 bridge 哈希等于预期",
		bridge.get("sha256") == expect_sha256,
		"实际 %s（%s B，%s）期望 %s" % (bridge.get("sha256"), bridge.get("bytes"), bridge.get("path"), expect_sha256),
	)

	runs = pay.get("runs") or []
	add("四组场景齐全", len(runs) == 4 and {r["same_text"] for r in runs} == {False, True}, "%d 组" % len(runs))

	for run in runs:
		label = _group_label(run)
		probes = {p["identity"]: p for p in run["probes"]}
		add(
			"[%s] 两个身份都被推断为命中自己的来源" % label,
			sorted(run["inferred_who"]) == sorted(probes),
			"inferred_who=%s，期望 %s" % (run["inferred_who"], sorted(probes)),
		)
		for iid in sorted(probes):
			p = probes[iid]
			tag = "[%s] %s" % (label, iid)
			# —— 前提守卫 ——
			add("%s 前提：块里印着这行偏好" % tag, p["block_has_pref"], "block_lines=%s" % (p["block_lines"],))
			add(
				"%s 前提：库里存在该身份自己的来源行" % tag,
				p["pref_source_l0"] is not None,
				"pref_source_l0=%s own_turn=%s" % (p["pref_source_l0"], p["own_pref_turn"]),
			)
			# —— 主结论（sources 层）——
			add(
				"%s sources 命中自己的来源" % tag,
				p["span_covers_own_pref"],
				"spans=%s 期望覆盖 %s" % (p["sources_spans"], p["pref_source_l0"]),
			)
			add(
				"%s span 没有串到另一身份" % tag,
				p["first_span_l0_owner"] == iid,
				"first_span_l0_owner=%s 期望 %s" % (p["first_span_l0_owner"], iid),
			)
			# —— 完整链路（retrieve 层）——
			add(
				"%s 前提：检索段 #L 窗口未覆盖偏好行（归因才干净）" % tag,
				not p["prompt_covers_own_pref_l0"],
				"prompt_spans=%s 期望不覆盖 %s" % (p["prompt_spans"], p["pref_source_l0"]),
			)
			add(
				"%s retrieve 的 used_turns 含自己的偏好轮（来自块回查）" % tag,
				p["ret_pref_turn_from_block_only"],
				"used_turns=%s own_turn=%s prompt_spans=%s" % (p["ret_used_turns"], p["own_pref_turn"], p["prompt_spans"]),
			)
			add(
				"%s retrieve 的 used_turns 不含另一身份独占轮次" % tag,
				p["ret_other_only_turns"] == [],
				"出现 %s（另一身份 %s 的偏好轮=%s）" % (p["ret_other_only_turns"], p["other_identity"], p["other_pref_turn"]),
			)
	return out


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--out", required=True)
	ap.add_argument("--baseline", action="store_true", help="标记为改前基线")
	ap.add_argument("--expect-sha256", required=True, help="本臂应当加载的 bridge 的 sha256")
	args = ap.parse_args()

	os.makedirs(args.out, exist_ok=True)
	print("=== 起探针（LOOM_BRIDGE=%s）===" % os.environ.get("LOOM_BRIDGE", "(默认)"), flush=True)
	obs = _run_probe(args.out, "baseline" if args.baseline else "after")
	checks = judge(obs, args.expect_sha256.strip().lower())
	obs["checks"] = checks

	failed = [c for c in checks if not c["ok"]]
	print(
		"  rc=%s wall=%ss 断言 %d/%d" % (obs["rc"], obs["wall_seconds"], len(checks) - len(failed), len(checks)),
		flush=True,
	)
	for one in checks:
		print("   %s %s  %s" % ("PASS" if one["ok"] else "FAIL", one["name"], one["detail"]), flush=True)

	ok = sum(1 for c in checks if c["ok"])
	summary = {
		"kind": "baseline" if args.baseline else "after",
		"expect_sha256": args.expect_sha256.strip().lower(),
		"bridge": (obs.get("payload") or {}).get("bridge"),
		"groups": 4,
		"checks": len(checks),
		"passed": ok,
		"results": [obs],
	}
	path = os.path.join(args.out, "baseline.json" if args.baseline else "result.json")
	with open(path, "w", encoding="utf-8") as fh:
		json.dump(summary, fh, ensure_ascii=False, indent=1)
	print("\n合计：4 组 / %d 断言，%d 通过，%d 未过" % (len(checks), ok, len(checks) - ok), flush=True)
	print("写入 %s" % path, flush=True)
	if ok != len(checks):
		sys.exit(1)


if __name__ == "__main__":
	main()
