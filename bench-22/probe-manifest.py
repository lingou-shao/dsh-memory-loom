# -*- coding: utf-8 -*-
"""第二期 A 的五道技术验收（对应裁决里的「比赶进度更重要」那五条）。

    python bench-22/probe-manifest.py            # 全跑，全部通过退出码 0
    python bench-22/probe-manifest.py --only 3   # 只跑第 3 条

跑在临时目录里，**不碰真账本**（`LOOM_MANIFEST_DIR` 会被临时改写）。

| # | 验收 | 怎么算过 |
|---|---|---|
| 1 | 并发 | 8 个进程各登记 200 个文件，事件数 = 1600、坏行 0、资产数 = 1600；再加 8 进程抢同一批路径，资产数仍 = 200 |
| 2 | 异常退出 | 子进程写 begin + 登记文件后被强制杀死；重放判为 ORPHAN，且它登记的文件仍在「待清理」清单里 |
| 3 | 重复记录 | 同一路径登记 3 次只算 1 个资产、1 份字节；两个任务登记同一路径也只算 1 份 |
| 4 | 文件移交 | 临时 → 正式成果后：文件真的到位、资产数不变、状态 RETAINED、原任务与经手人都在链上 |
| 5 | 账本自身 | 低阈值连续压缩：归档数 ≤ 保留份数、事件流不再增长、压缩前后逻辑状态逐字段相同 |
"""

import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import loom_manifest as mf  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
	RESULTS.append((name, bool(ok), detail))
	print("  %s %s%s" % ("PASS" if ok else "FAIL", name, ("  " + detail) if detail else ""))
	return ok


def _mk(root, rel, text="x"):
	path = os.path.join(root, rel)
	os.makedirs(os.path.dirname(path), exist_ok=True)
	with open(path, "w", encoding="utf-8") as f:
		f.write(text)
	return path


def _count_events(path):
	n = 0
	with open(path, encoding="utf-8") as f:
		for _ in f:
			n += 1
	return n


# ── 1. 并发 ───────────────────────────────────────────────────────────────────


def worker_concurrent(root, tag, n, same=False):
	led = mf.Ledger(root)
	for i in range(n):
		rel = ("shared/f%03d.bin" % i) if same else ("w%s/f%03d.bin" % (tag, i))
		path = _mk(root + "-files", rel, "y" * (i % 23 + 1))
		led.register_file(path, task_id="t-%s" % tag, owner="probe-manifest")


def t1_concurrent(tmp):
	"""并发：8 进程 × 200 文件；再让 4 进程抢同一批路径"""
	root = os.path.join(tmp, "t1")
	os.makedirs(root + "-files", exist_ok=True)
	n, procs = 200, 8

	began = time.time()
	waits = [
		subprocess.Popen(
			[sys.executable, os.path.abspath(__file__), "--worker-concurrent", "--root", root, "--tag", str(i), "--n", str(n)],
			stdout=subprocess.PIPE,
			stderr=subprocess.PIPE,
		)
		for i in range(procs)
	]
	for p in waits:
		out, err = p.communicate()
		if p.returncode != 0:
			check("1a 8 进程 × 200 文件：子进程退出码", False, err.decode("utf-8", "replace")[-300:])
			return
	span = time.time() - began

	led = mf.Ledger(root)
	state = led.replay()
	events = _count_events(led.events_path)
	assets = len(state["assets"])
	bad = len(state["_bad_lines"])
	check("1a 事件数 = %d（实际 %d）" % (procs * n, events), events == procs * n)
	check("1b 坏行 = 0（实际 %d）——没有被截断的行" % bad, bad == 0)
	check("1c 资产数 = %d（实际 %d）——每条记录都落下来了" % (procs * n, assets), assets == procs * n)

	# 抢同一批路径：8 个进程登记同样的 200 个文件，任何一个都不许变成两份
	root2 = os.path.join(tmp, "t1b")
	os.makedirs(root2 + "-files", exist_ok=True)
	waits = [
		subprocess.Popen(
			[sys.executable, os.path.abspath(__file__), "--worker-concurrent", "--root", root2, "--tag", str(i), "--n", str(n), "--same"],
			stdout=subprocess.PIPE,
			stderr=subprocess.PIPE,
		)
		for i in range(4)
	]
	for p in waits:
		p.communicate()
	st2 = mf.Ledger(root2).replay()
	check(
		"1d 4 进程抢同一批 200 个路径 → 资产仍 = 200（实际 %d），事件 %d 条"
		% (len(st2["assets"]), _count_events(os.path.join(root2, "manifest.jsonl"))),
		len(st2["assets"]) == n,
	)
	print("     并发写 1600 条耗时 %.1fs" % span)


# ── 2. 异常退出 ───────────────────────────────────────────────────────────────


def worker_orphan(root, marker):
	os.environ["LOOM_MANIFEST_DIR"] = root
	led = mf.Ledger(root)
	tid = led.begin_task(task_id="killed-task", owner="probe-orphan")
	path = _mk(root + "-files", "loom.db", "z" * 4096)
	led.register_file(path, task_id=tid, file_class="db")
	_mk(marker, "ready")
	time.sleep(120)


def t2_kill(tmp):
	"""异常退出：被 TerminateProcess 之后，账本还能认出遗留任务"""
	root = os.path.join(tmp, "t2")
	marker = os.path.join(tmp, "t2.ready")
	p = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker-orphan", "--root", root, "--marker", marker])
	for _ in range(300):
		if os.path.exists(marker):
			break
		time.sleep(0.02)
	if not os.path.exists(marker):
		p.kill()
		check("2a 子进程写出 ready 标记", False, "等不到 ready")
		return
	p.kill()  # Windows 上是 TerminateProcess，等价 SIGKILL：走不到 atexit
	p.wait(timeout=10)
	time.sleep(0.1)

	led = mf.Ledger(root)
	tasks, assets = mf.resolve(led.replay())
	task = next((x for x in tasks if x["task_id"] == "killed-task"), None)
	check("2a 被强杀的任务被识别为 ORPHAN（实际 %s）" % (task or {}).get("status"), bool(task) and task.get("status") == "ORPHAN")
	check("2b 没有 task.end 记录（这是判据，不是猜测）", bool(task) and task.get("status") == "ORPHAN" and "没有 task.end" in (task.get("why") or ""))
	live = [a for a in assets if a.get("status") in mf.STATUS_LIVE]
	check("2c 它登记的文件仍在账上（%d 个，未被误标 CLEANED）" % len(live), len(live) == 1)
	check("2d 该文件的当前路径确实还在盘上", live and os.path.exists(live[0]["file_path"]))
	# 只在内存里改过 os.environ 的是子进程；父进程要确认没被污染
	check("2e 父进程的环境没被子进程污染", os.environ.get("LOOM_MANIFEST_DIR") != root)


# ── 3. 重复记录 ───────────────────────────────────────────────────────────────


def t3_dupes(tmp):
	"""重复记录：同一路径登记多次只算一份"""
	root = os.path.join(tmp, "t3")
	led = mf.Ledger(root)
	path = _mk(os.path.join(tmp, "t3-files"), "same.jsonl", "a" * 1000)
	for _ in range(3):
		led.register_file(path, task_id="task-a", owner="probe")
	led.register_file(path, task_id="task-b", owner="probe")
	state = led.replay()
	_tasks, assets = mf.resolve(state)
	t = mf.totals(assets)
	check("3a 4 次登记 → 1 个资产（实际 %d）" % len(assets), len(assets) == 1)
	check("3b 字节只算 1 份（实际 %d，期望 1000）" % t["live_bytes"], t["live_bytes"] == 1000)
	check("3c 两个任务都记在责任链上（%s）" % assets[0].get("tasks"), set(assets[0].get("tasks") or []) == {"task-a", "task-b"})
	check("3d 第二次登记把它标成 ACTIVE（实际 %s）" % assets[0].get("status"), assets[0].get("status") == "ACTIVE")


# ── 4. 移交 ───────────────────────────────────────────────────────────────────


def t4_retain(tmp):
	"""文件移交：临时 → 正式成果，责任链不断"""
	root = os.path.join(tmp, "t4")
	led = mf.Ledger(root)
	files = os.path.join(tmp, "t4-files")
	src = _mk(os.path.join(files, "tmp-task"), "report.md", "# 结果\n" + "b" * 500)
	led.register_file(src, task_id="task-tmp", file_class="temp", owner="pilot-run.py")
	dst = os.path.join(files, "project", "reports", "report.md")
	led.retain(src, dst, task_id="task-tmp", file_class="report", owner="pilot-run.py")

	_tasks, assets = mf.resolve(led.replay())
	t = mf.totals(assets)
	check("4a 文件真的到了正式目录", os.path.exists(dst))
	check("4b 临时位置已消失（move，不是复制）", not os.path.exists(src))
	check("4c 资产数仍是 1（实际 %d）——移交不是新增" % len(assets), len(assets) == 1)
	check("4d 状态 = RETAINED（实际 %s）" % assets[0].get("status"), assets[0].get("status") == "RETAINED")
	check("4e 原任务没断（tasks=%s）" % assets[0].get("tasks"), "task-tmp" in (assets[0].get("tasks") or []))
	check("4f 移出路径留在链上（moved_from=%s）" % assets[0].get("moved_from"), assets[0].get("moved_from"))
	check("4g 字节只算 1 份（实际 %d）" % t["live_bytes"], t["live_bytes"] == os.path.getsize(dst))
	check("4h 保留策略变成 keep（实际 %s）" % assets[0].get("retention"), assets[0].get("retention") == "keep")


# ── 5. 账本自身 ───────────────────────────────────────────────────────────────


def t5_self(tmp):
	"""账本自身：压缩、归档上限、不登记自己"""
	root = os.path.join(tmp, "t5")
	led = mf.Ledger(root)
	base = os.path.join(tmp, "t5-files")
	os.makedirs(base, exist_ok=True)
	compact_at = []
	for i in range(120):
		p = _mk(base, "f%03d.jsonl" % i, "c" * (i % 40 + 1))
		led.register_file(p, task_id="task-loop", owner="probe")
		if i % 10 == 9:
			r = led.maybe_compact(max_bytes=6144, keep=3)
			if r:
				compact_at.append((i, r["archives"], os.path.getsize(led.events_path)))

	state_before = led.replay()
	logic_before = _logic(state_before)
	led.compact(keep=3)
	state_after = led.replay()
	logic_after = _logic(state_after)

	archives = sorted(n for n in os.listdir(led.archive_dir)) if os.path.isdir(led.archive_dir) else []
	check("5a 压缩真的触发了（%d 次）" % len(compact_at), len(compact_at) >= 2)
	check("5b 归档只留 3 份（实际 %d：%s）" % (len(archives), ",".join(archives[-3:])), len(archives) <= 3)
	check("5c 压缩前后逻辑状态逐字段相同", logic_before == logic_after, "" if logic_before == logic_after else "差异 %d 处" % _diff_count(logic_before, logic_after))
	check("5d 事件流没有随写入线性增长（压缩后大小 %s）" % [s[2] for s in compact_at], all(s[2] < 6144 + 4096 for s in compact_at))
	check("5e state.json 已生成，重放不再依赖旧归档", os.path.exists(led.state_path))
	check("5f 账本目录总占用有界（%s）" % _h(led.size_bytes()), led.size_bytes() < 200 * 1024)
	# 账本目录不登记自己：把账本根当目录扫，应该一个都不登记
	before = len(led.replay()["assets"])
	got = led.register_dir(root, task_id="self")
	check("5g 扫账本根不会把它自己登记进来（登记 %d 个）" % len(got), len(got) == 0 and len(led.replay()["assets"]) == before)
	print("     压缩点（第 i 条 / 归档数 / 事件流字节）：%s" % compact_at)


def _logic(state):
	"""只保留会影响读数的字段，用来比较压缩前后。"""
	assets = {}
	for a in state["assets"].values():
		assets[a["asset_id"]] = {
			k: a.get(k)
			for k in ("file_path", "file_class", "size_bytes", "status", "tasks", "moved_from", "retention", "owner")
		}
	tasks = {}
	for tid, t in state["tasks"].items():
		tasks[tid] = {k: t.get(k) for k in ("status", "end_status", "workdirs", "begins")}
	return json.dumps({"assets": assets, "tasks": tasks}, sort_keys=True, ensure_ascii=False)


def _diff_count(a, b):
	if a == b:
		return 0
	ja, jb = json.loads(a), json.loads(b)
	return sum(1 for k in set(ja["assets"]) | set(jb["assets"]) if ja["assets"].get(k) != jb["assets"].get(k))


def _h(n):
	return "%.1f KB" % (n / 1024.0)


# ── 入口 ──────────────────────────────────────────────────────────────────────


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--only", default="")
	ap.add_argument("--worker-concurrent", action="store_true")
	ap.add_argument("--worker-orphan", action="store_true")
	ap.add_argument("--root", default=None)
	ap.add_argument("--tag", default="0")
	ap.add_argument("--n", type=int, default=200)
	ap.add_argument("--same", action="store_true")
	ap.add_argument("--marker", default=None)
	args = ap.parse_args()

	if args.worker_concurrent:
		worker_concurrent(args.root, args.tag, args.n, same=args.same)
		return 0
	if args.worker_orphan:
		worker_orphan(args.root, args.marker)
		return 0

	tmp = tempfile.mkdtemp(prefix="mf-accept-")
	os.environ["LOOM_MANIFEST_DIR"] = os.path.join(tmp, "_default")
	print("临时根 %s" % tmp)
	plan = {"1": t1_concurrent, "2": t2_kill, "3": t3_dupes, "4": t4_retain, "5": t5_self}
	only = [s.strip() for s in args.only.split(",") if s.strip()]
	for key, fn in plan.items():
		if only and key not in only:
			continue
		print("\n[%s] %s" % (key, fn.__doc__ or ""))
		try:
			fn(tmp)
		except Exception as exc:  # noqa: BLE001
			import traceback

			traceback.print_exc()
			check("%s 未抛异常" % key, False, str(exc))

	bad = [r for r in RESULTS if not r[1]]
	print("\n%d 项检查：通过 %d，失败 %d" % (len(RESULTS), len(RESULTS) - len(bad), len(bad)))
	for name, _ok, detail in bad:
		print("  ✗ %s  %s" % (name, detail))
	log = os.environ.get("MF_ACCEPT_KEEP")
	if log:
		print("保留临时根：%s" % tmp)
	else:
		shutil.rmtree(tmp, ignore_errors=True)
	return 1 if bad else 0


if __name__ == "__main__":
	raise SystemExit(main())
