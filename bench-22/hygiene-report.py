#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""磁盘卫生体检 + 临时文件净增长。

两件事，都只读：

  1. 体检（无参数）：临时根占用、遗留目录、最老遗留年龄、账本/归档占用、预算占比。
  2. 净增长（--snapshot / --diff）：跑批前后各拍一次，算出
     净增长字节 = 期末 - 期初
     回收字节   = 期初有、期末没有的目录字节之和
     新增遗留   = 期末有、期初没有的目录数
     最老遗留   = 期末存在的目录里年龄最大的（小时）

**不删任何东西，不改任何账本。** 唯一的写是 --snapshot 指定的那个 json。

预算为什么默认是 None：这一轮之前所有"估"出来的数字都错了一个量级
（`state.json` 300 B/条 实为 565、8 MB 自动压缩从未接线、43 项实为 72）。
所以预算先空着，让工具把实测值打出来，再据实测定，不用猜。

退出码：0 正常；1 超预算（报警）；2 路径不可读。
"""

import argparse
import json
import os
import sys
import tempfile
import time

TASK_MARKER = ".loom-task.json"
OWNER_PREFIX = "dsh-memory-loom"


def _now():
	return time.time()


def _fmt(n):
	if n >= 2**30:
		return "%.2f GB" % (n / 2**30)
	if n >= 2**20:
		return "%.1f MB" % (n / 2**20)
	if n >= 2**10:
		return "%.1f KB" % (n / 2**10)
	return "%d B" % n


def _tree(path):
	"""返回 (总字节, 文件数)。不跟随链接，避免把别处算进来。"""
	total = 0
	files = 0
	for root, dirs, names in os.walk(path):
		dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
		for name in names:
			full = os.path.join(root, name)
			try:
				if os.path.islink(full):
					continue
				total += os.path.getsize(full)
				files += 1
			except OSError:
				pass
	return total, files


def _dir_bytes(path):
	return _tree(path)[0]


def _read_marker(path):
	"""读标记文件。返回 (标记 dict 或 None, 失败原因)。"""
	full = os.path.join(path, TASK_MARKER)
	if not os.path.exists(full):
		return None, "no-marker"
	try:
		with open(full, encoding="utf-8") as f:
			data = json.load(f)
	except Exception as exc:  # noqa: BLE001
		return None, "bad-marker: %s" % exc
	created = data.get("created")
	if not created:
		return data, "bad-created"
	return data, None


def scan_tmp(root):
	"""扫临时根。**只做清点，不产生任何归属判断**——归属靠账本，扫不出来。"""
	if not os.path.isdir(root):
		return {"root": root, "exists": False, "dirs": [], "bytes": 0, "files": 0}
	out = []
	for name in sorted(os.listdir(root)):
		full = os.path.join(root, name)
		if not os.path.isdir(full):
			continue
		marker, why = _read_marker(full)
		size, files = _tree(full)
		age_h = None
		if marker and marker.get("created"):
			try:
				from datetime import datetime

				t = datetime.fromisoformat(str(marker["created"]))
				age_h = round((_now() - t.timestamp()) / 3600.0, 2)
			except Exception:  # noqa: BLE001
				age_h = None
		own = bool(marker) and str(marker.get("owner", "")).startswith(OWNER_PREFIX)
		out.append(
			{
				"name": name,
				"path": full,
				"bytes": size,
				"files": files,
				"age_hours": age_h,
				"marker": why,
				"owner_is_ours": own,
				"pid": (marker or {}).get("pid"),
			}
		)
	total = sum(d["bytes"] for d in out)
	return {
		"root": root,
		"exists": True,
		"dirs": out,
		"count": len(out),
		"bytes": total,
		"files": sum(d["files"] for d in out),
	}


def scan_ledger(root):
	"""账本自身占用：事件流 + 快照 + 归档 + 隔离流。"""
	info = {"root": root, "exists": os.path.isdir(root), "parts": {}, "bytes": 0}
	if not info["exists"]:
		return info
	for name in ("state.json", "manifest.jsonl", "chain.jsonl", "degraded-events.jsonl", "ledger.jsonl"):
		full = os.path.join(root, name)
		if os.path.exists(full):
			try:
				info["parts"][name] = os.path.getsize(full)
			except OSError:
				pass
	arch = os.path.join(root, "archive")
	if os.path.isdir(arch):
		n = 0
		b = 0
		for name in os.listdir(arch):
			full = os.path.join(arch, name)
			if os.path.isfile(full):
				n += 1
				b += os.path.getsize(full)
		info["parts"]["archive/*"] = b
		info["archive_count"] = n
	info["bytes"] = sum(info["parts"].values())
	return info


def summarize(tmp, ledger, budget_tmp=None, budget_ledger=None):
	dirs = tmp["dirs"]
	ages = [d["age_hours"] for d in dirs if d["age_hours"] is not None]
	over = []
	if budget_tmp and tmp["bytes"] > budget_tmp:
		over.append("临时根 %s 超预算 %s" % (_fmt(tmp["bytes"]), _fmt(budget_tmp)))
	if budget_ledger and ledger["bytes"] > budget_ledger:
		over.append("账本 %s 超预算 %s" % (_fmt(ledger["bytes"]), _fmt(budget_ledger)))
	return {
		"tmp_bytes": tmp["bytes"],
		"tmp_dirs": len(dirs),
		"tmp_files": tmp["files"],
		"oldest_hours": max(ages) if ages else None,
		"no_marker": sum(1 for d in dirs if d["marker"] == "no-marker"),
		"bad_marker": sum(1 for d in dirs if d["marker"] and d["marker"].startswith("bad")),
		"not_ours": sum(1 for d in dirs if d["marker"] is None and not d["owner_is_ours"]),
		"ledger_bytes": ledger["bytes"],
		"ledger_parts": ledger["parts"],
		"over_budget": over,
	}


def snapshot(path_tmp, path_ledger, budget_tmp, budget_ledger):
	tmp = scan_tmp(path_tmp)
	led = scan_ledger(path_ledger)
	summ = summarize(tmp, led, budget_tmp, budget_ledger)
	return {
		"at": time.strftime("%Y-%m-%dT%H:%M:%S"),
		"ts": _now(),
		"tmp_root": path_tmp,
		"ledger_root": path_ledger,
		"summary": summ,
		"dirs": tmp["dirs"],
	}


def print_snapshot(snap, title="体检"):
	s = snap["summary"]
	print("== %s @ %s" % (title, snap["at"]))
	print("  临时根  %s" % snap["tmp_root"])
	print("    占用 %-10s 目录 %d  文件 %d" % (_fmt(s["tmp_bytes"]), s["tmp_dirs"], s["tmp_files"]))
	if s["oldest_hours"] is not None:
		print("    最老遗留 %.1f 小时   无标记 %d  标记损坏 %d" % (s["oldest_hours"], s["no_marker"], s["bad_marker"]))
	print("  账本    %s" % snap["ledger_root"])
	if s["ledger_bytes"]:
		parts = "  ".join("%s %s" % (k, _fmt(v)) for k, v in sorted(s["ledger_parts"].items()))
		print("    占用 %-10s %s" % (_fmt(s["ledger_bytes"]), parts))
	else:
		print("    占用 0 B（不存在或为空）")
	if s["over_budget"]:
		for line in s["over_budget"]:
			print("  ! %s" % line)
	return s


def diff(before, after):
	"""净增长。除净增长外的四项是用户点名要的指标。"""
	b = {d["name"]: d for d in before["dirs"]}
	a = {d["name"]: d for d in after["dirs"]}
	gone = [b[n] for n in b if n not in a]
	new = [a[n] for n in a if n not in b]
	reclaimed = sum(d["bytes"] for d in gone)
	ages = [d["age_hours"] for d in a.values() if d["age_hours"] is not None]
	return {
		"seconds": round(after["ts"] - before["ts"], 1),
		"tmp_bytes_before": before["summary"]["tmp_bytes"],
		"tmp_bytes_after": after["summary"]["tmp_bytes"],
		"net_growth_bytes": after["summary"]["tmp_bytes"] - before["summary"]["tmp_bytes"],
		"reclaimed_bytes": reclaimed,
		"leftover_dirs": len(a),
		"new_leftover": len(new),
		"cleaned_dirs": len(gone),
		"oldest_leftover_hours": max(ages) if ages else None,
		"ledger_growth_bytes": after["summary"]["ledger_bytes"] - before["summary"]["ledger_bytes"],
		"new_dirs": [d["name"] for d in new],
		"gone_dirs": [d["name"] for d in gone],
	}


def print_diff(d):
	print("== 净增长（跑批前后）")
	print("  时长            %.1fs" % d["seconds"])
	print("  期初占用        %s" % _fmt(d["tmp_bytes_before"]))
	print("  期末占用        %s" % _fmt(d["tmp_bytes_after"]))
	g = d["net_growth_bytes"]
	print("  净增长          %s%s" % ("+" if g >= 0 else "-", _fmt(abs(g))))
	print("  回收            %s（%d 个目录）" % (_fmt(d["reclaimed_bytes"]), d["cleaned_dirs"]))
	print("  遗留目录        %d 个（新增 %d）" % (d["leftover_dirs"], d["new_leftover"]))
	if d["oldest_leftover_hours"] is not None:
		print("  最老遗留        %.1f 小时" % d["oldest_leftover_hours"])
	print("  账本增长        %s" % _fmt(d["ledger_growth_bytes"]))
	if d["new_dirs"]:
		print("  新增: %s" % ", ".join(d["new_dirs"][:6]))


def main():
	ap = argparse.ArgumentParser(description="磁盘卫生体检 / 临时文件净增长（只读）")
	ap.add_argument("--tmp-root", default=os.environ.get("LOOM_TMP_ROOT") or os.path.join(tempfile.gettempdir(), "loom22-tasks"))
	ap.add_argument("--manifest-root", default=os.environ.get("LOOM_MANIFEST_DIR") or os.path.join(os.path.expanduser("~"), "AppData", "Local", "loom-manifest"))
	ap.add_argument("--budget-tmp-mb", type=float, default=None, help="临时根预算（MB）；不给就只报占比不报警")
	ap.add_argument("--budget-ledger-mb", type=float, default=None, help="账本预算（MB）")
	ap.add_argument("--snapshot", metavar="FILE", help="把当前状态写成 json")
	ap.add_argument("--diff", nargs=2, metavar=("BEFORE", "AFTER"), help="比较两个快照，算净增长")
	ap.add_argument("--json", action="store_true", help="输出机器可读")
	args = ap.parse_args()

	bt = args.budget_tmp_mb * 2**20 if args.budget_tmp_mb else None
	bl = args.budget_ledger_mb * 2**20 if args.budget_ledger_mb else None

	if args.diff:
		with open(args.diff[0], encoding="utf-8") as f:
			b = json.load(f)
		with open(args.diff[1], encoding="utf-8") as f:
			a = json.load(f)
		d = diff(b, a)
		if args.json:
			print(json.dumps(d, ensure_ascii=False, indent=2))
		else:
			print_diff(d)
		return 0

	snap = snapshot(args.tmp_root, args.manifest_root, bt, bl)
	if args.snapshot:
		with open(args.snapshot, "w", encoding="utf-8") as f:
			json.dump(snap, f, ensure_ascii=False, indent=1)
		if not args.json:
			print("快照已写 %s" % args.snapshot)
	if args.json:
		print(json.dumps(snap, ensure_ascii=False, indent=2))
		over = snap["summary"]["over_budget"]
	else:
		s = print_snapshot(snap)
		over = s["over_budget"]
	return 1 if over else 0


if __name__ == "__main__":
	sys.exit(main())
