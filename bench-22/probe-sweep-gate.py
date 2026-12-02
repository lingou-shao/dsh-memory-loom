# -*- coding: utf-8 -*-
"""第二期 C-0 验收：tmp-sweep 的删除授权闸门。

只用独立临时目录里的合成现场，**不碰** `%LOCALAPPDATA%\\loom-manifest`、
不碰真实的 `loom22-tasks`、不碰 `lib/`。

    python bench-22/probe-sweep-gate.py
    python bench-22/probe-sweep-gate.py --only 3,5

每条都写清：前置 / 注入点 / 预期 / 实测。判定看退出码。
"""

import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SWEEP = os.path.join(HERE, "tmp-sweep.py")
sys.path.insert(0, HERE)
import loom_manifest as mf  # noqa: E402

TASK_OWNER = "dsh-memory-loom/bench-22"
MARKER = ".loom-task.json"
RECORDS = []
FAILS = []


def check(cid, name, cond, detail="", expect="", got=""):
	RECORDS.append({"id": cid, "name": name, "ok": bool(cond), "detail": detail})
	print(("  [%s] %s" % ("PASS" if cond else "FAIL", name)) + (("  → " + detail) if detail else ""))
	if expect or got:
		print("         预期：%s\n         实测：%s" % (expect, got))
	if not cond:
		FAILS.append("%s %s" % (cid, name))


def iso(dt):
	return dt.astimezone().isoformat(timespec="seconds")


def sandbox(tmp, tag, make_manifest=True):
	base = os.path.join(tmp, tag)
	root = os.path.join(base, "loom22-tasks")
	man = os.path.join(base, "manifest")
	os.makedirs(root, exist_ok=True)
	if make_manifest:
		os.makedirs(man, exist_ok=True)
	return root, man


def mk_dir(root, name, age_h=30.0, pid=None, payload=None, write_marker=True):
	path = os.path.join(root, name)
	os.makedirs(path, exist_ok=True)
	if write_marker:
		info = {
			"owner": TASK_OWNER,
			"created": iso(datetime.datetime.now() - datetime.timedelta(hours=age_h)),
			"pid": pid if pid is not None else 999999,
			"argv": ["probe"],
		}
		if payload:
			info.update(payload)
		with open(os.path.join(path, MARKER), "w", encoding="utf-8") as f:
			json.dump(info, f, ensure_ascii=False)
	with open(os.path.join(path, "loom.db"), "wb") as f:
		f.write(b"z" * 4096)
	with open(os.path.join(path, "backups"), "wb") as f:
		f.write(b"y" * 2048)
	return path


def begin(man, tid, workdir, pid=999999, boot=None, at=None, owner=TASK_OWNER):
	led = mf.Ledger(man)
	led.append(
		{
			"event": "task.begin",
			"task_id": tid,
			"owner": owner,
			"pid": pid,
			"boot": boot if boot is not None else mf._boot_id(),
			"workdir": workdir,
			"argv": ["probe"],
			"meta": {},
			**({"at": iso(at)} if at else {}),
		}
	)


def end(man, tid, at=None, status="completed"):
	led = mf.Ledger(man)
	led.append({"event": "task.end", "task_id": tid, "status": status, **({"at": iso(at)} if at else {})})


def tmp_kept(root, path, event="kept", bytes_=4096):
	row = {"event": event, "at": iso(datetime.datetime.now()), "path": path, "bytes": bytes_}
	with open(os.path.join(root, "ledger.jsonl"), "a", encoding="utf-8") as f:
		f.write(json.dumps(row, ensure_ascii=False) + "\n")


def sweep(root, man, *extra):
	env = dict(os.environ, LOOM_TMP_ROOT=root, LOOM_MANIFEST_DIR=man)
	cmd = [sys.executable, SWEEP, "--root", root, "--manifest", man, "--hours", "24"] + list(extra)
	p = subprocess.run(cmd, capture_output=True, env=env, cwd=REPO)
	out = (p.stdout or b"").decode("utf-8", "replace")
	err = (p.stderr or b"").decode("utf-8", "replace")
	return p.returncode, out + err


def alive_child():
	return subprocess.Popen([sys.executable, "-c", "import time;time.sleep(60)"])


# ── 1 RUNNING 不被删 ────────────────────────────────────────────────────────


def t1_running(tmp):
	print("\n[1] RUNNING 任务，即使 30 天也不删")
	root, man = sandbox(tmp, "t1")
	child = alive_child()
	try:
		d = mk_dir(root, "task-20261119-100000-%d-aaa111" % child.pid, age_h=30.0, pid=child.pid)
		begin(man, "run-live", d, pid=child.pid, at=datetime.datetime.now())
		rc, out = sweep(root, man, "--apply")
		check("1a", "RUNNING 目录在 --apply 后仍在", os.path.isdir(d), "pid %d 存活，begin 时间晚于进程创建" % child.pid)
		line = next((x.strip() for x in out.splitlines() if "✗" in x), "")
		check("1b", "报告判定 RUNNING", "RUNNING" in out, line[:110])
		check("1c", "退出码 0（拒绝是设计行为，不是错误）", rc == 0, "rc=%d" % rc)
		rc2, out2 = sweep(root, man, "--apply", "--allow-orphan")
		check("1d", "即使 --allow-orphan 也不删 RUNNING", os.path.isdir(d) and rc2 == 0, "rc=%d" % rc2)
	finally:
		child.kill()


# ── 2 ORPHAN 默认只报告 ─────────────────────────────────────────────────────


def t2_orphan_default(tmp):
	print("\n[2] ORPHAN 任务，默认只报告")
	root, man = sandbox(tmp, "t2")
	d = mk_dir(root, "task-20261118-090000-999999-bbb222", age_h=48.0, pid=999999)
	begin(man, "run-dead", d, pid=999999, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	rc, out = sweep(root, man, "--apply")
	check("2a", "无 --allow-orphan 时不删", os.path.isdir(d))
	check("2b", "报告给出 ORPHAN-NO-GRANT", "ORPHAN-NO-GRANT" in out, "")
	check("2c", "默认 --hours 冷却也照报", "48.0h" in out or "48h" in out, "")
	rc2, out2 = sweep(root, man, "--apply", "--allow-orphan")
	check("2d", "显式 --allow-orphan 后进入删除", (not os.path.exists(d)) and rc2 == 0, "rc=%d" % rc2)


# ── 3 ENDED 的正常授权路径 ─────────────────────────────────────────────────


def t3_ended(tmp):
	print("\n[3] ENDED：正常授权的清理路径")
	root, man = sandbox(tmp, "t3")
	d1 = mk_dir(root, "task-20261118-080000-999999-ccc333", age_h=48.0)
	begin(man, "run-ended", d1, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	end(man, "run-ended", at=datetime.datetime.now() - datetime.timedelta(hours=1))
	d2 = mk_dir(root, "task-20261118-080001-999999-ddd444", age_h=48.0)
	begin(man, "run-justended", d2, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	end(man, "run-justended", at=datetime.datetime.now())
	rc, out = sweep(root, man, "--apply")
	check("3a", "ENDED 且过冷却 → 删", not os.path.exists(d1), "")
	check("3b", "ENDED 但刚收尾 → 拒绝（ENDED-TOO-SOON）", os.path.isdir(d2), "")
	check("3c", "刚收尾的那条被明确标成 ENDED-TOO-SOON", "ENDED-TOO-SOON" in out, "")
	check("3d", "退出码 0", rc == 0, "rc=%d" % rc)

	led = mf.Ledger(man)
	_tasks, assets = mf.resolve(led.replay())
	cleaned = [a for a in assets if a.get("status") == "CLEANED"]
	check(
		"3e",
		"删后账本里那些文件是 CLEANED 而不是继续存活",
		len(cleaned) == 3,
		"CLEANED %d 条（marker + loom.db + backups）" % len(cleaned),
	)


# ── 4 账本损坏 → fail closed ───────────────────────────────────────────────


def t4_ledger_broken(tmp):
	print("\n[4] manifest 损坏 → 拒绝一切删除")
	root, man = sandbox(tmp, "t4")
	d = mk_dir(root, "task-20261118-070000-999999-eee555", age_h=48.0)
	begin(man, "run-x", d, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	end(man, "run-x", at=datetime.datetime.now() - datetime.timedelta(hours=1))
	mf.Ledger(man).compact(keep=3)  # 让事件进归档，制造「快照是唯一真相」
	with open(os.path.join(man, "state.json"), "w", encoding="utf-8") as f:
		f.write('{"tasks": {"run-x": {"task_id": "run-x"')  # 半截
	rc, out = sweep(root, man, "--apply")
	check("4a", "state.json 半截 → 一个都不删", os.path.isdir(d))
	check("4b", "退出码非零（2）", rc == 2, "rc=%d" % rc)
	check("4c", "明确说明账本不可信", "不可信" in out or "无法解析" in out, "")
	check("4d", "没有输出「已删 N 个」", "已删 0 个" not in out, "")


# ── 5 账本不存在 → fail closed ─────────────────────────────────────────────


def t5_ledger_missing(tmp):
	print("\n[5] manifest 不存在 → 拒绝一切删除")
	root, man = sandbox(tmp, "t5", make_manifest=False)
	d = mk_dir(root, "task-20261118-060000-999999-fff666", age_h=48.0)
	rc, out = sweep(root, man, "--apply")
	check("5a", "账本目录不存在 → 不删", os.path.isdir(d))
	check("5b", "退出码 2", rc == 2, "rc=%d" % rc)
	check("5c", "错误信息点名路径", "账本目录不存在" in out, "")

	root2, man2 = sandbox(tmp, "t5b")
	d2 = mk_dir(root2, "task-20261118-060001-999999-fff777", age_h=48.0)
	os.makedirs(man2, exist_ok=True)
	rc2, out2 = sweep(root2, man2, "--apply")
	check("5d", "账本目录空（无 manifest.jsonl / state.json）→ 不删", os.path.isdir(d2) and rc2 == 2, "rc=%d" % rc2)


# ── 6 PID 复用 ─────────────────────────────────────────────────────────────


def t6_pid_reuse(tmp):
	print("\n[6] PID 被复用：不能当成原进程还活着")
	root, man = sandbox(tmp, "t6")
	child = alive_child()
	try:
		d = mk_dir(root, "task-20261118-050000-%d-ggg888" % child.pid, age_h=48.0, pid=child.pid)
		# begin 写在一小时前，但 pid 指向的进程是刚刚启动的 → 创建时间晚于 begin
		begin(man, "run-reused", d, pid=child.pid, at=datetime.datetime.now() - datetime.timedelta(hours=1))
		rc, out = sweep(root, man, "--apply")
		check("6a", "不判成 RUNNING", "RUNNING：" not in out, "")
		check("6b", "判成 ORPHAN（需要显式授权）", "ORPHAN-NO-GRANT" in out, "")
		check("6c", "报告说明 pid 被复用", "复用" in out, "")
		check("6d", "目录仍在", os.path.isdir(d))
		rc2, out2 = sweep(root, man, "--apply", "--allow-orphan")
		check("6e", "授权后可以删（pid 复用不等于不能删，只是不等于「还在跑」）", not os.path.exists(d) and rc2 == 0, "rc=%d" % rc2)
	finally:
		child.kill()


# ── 7 并发扫尾 ─────────────────────────────────────────────────────────────


def t7_concurrent(tmp):
	print("\n[7] 两个扫尾进程同时执行")
	root, man = sandbox(tmp, "t7")
	dirs = []
	for i in range(4):
		d = mk_dir(root, "task-20261118-04000%d-999999-hhh%03d" % (i, i), age_h=48.0)
		begin(man, "run-%d" % i, d, at=datetime.datetime.now() - datetime.timedelta(hours=48))
		end(man, "run-%d" % i, at=datetime.datetime.now() - datetime.timedelta(hours=2))
		dirs.append(d)

	# 7a：父进程持锁 → 子进程必须直接退出，零删除
	try:
		import msvcrt

		fd = os.open(os.path.join(root, ".sweep.lock"), os.O_CREAT | os.O_RDWR)
		os.lseek(fd, 0, os.SEEK_SET)
		msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
		locked = True
	except Exception:  # noqa: BLE001
		locked = False
		fd = None
	if locked:
		rc, out = sweep(root, man, "--apply")
		check("7a", "锁被占 → 退出码 4 且零删除", rc == 4 and all(os.path.isdir(d) for d in dirs), "rc=%d" % rc)
		os.lseek(fd, 0, os.SEEK_SET)
		msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
		os.close(fd)
	else:
		check("7a", "锁被占 → 退出码 4 且零删除", False, "本机拿不到锁，无法注入")

	# 7b：两个真并发 → 不重复删、不越权删
	env = dict(os.environ, LOOM_TMP_ROOT=root, LOOM_MANIFEST_DIR=man)
	cmd = [sys.executable, SWEEP, "--root", root, "--manifest", man, "--hours", "24", "--apply"]
	p1 = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=REPO)
	p2 = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=REPO)
	o1, _ = p1.communicate()
	o2, _ = p2.communicate()
	rcs = sorted([p1.returncode, p2.returncode])
	left = [d for d in dirs if os.path.exists(d)]
	swept = 0
	led_path = os.path.join(root, "ledger.jsonl")
	if os.path.exists(led_path):
		with open(led_path, encoding="utf-8") as f:
			swept = sum(1 for line in f if '"event": "swept"' in line or '"event":"swept"' in line)
	check("7b", "4 个目录都删掉了", not left, "剩余 %d" % len(left))
	check("7c", "没有重复记账（swept 事件 = 4）", swept == 4, "swept=%d" % swept)
	check("7d", "两个进程的退出码都在 {0,4} 里", set(rcs) <= {0, 4}, "rcs=%s" % rcs)


# ── 8 额外：显式保留、无账本记录、账本外路径 ───────────────────────────────


def t8_extra(tmp):
	print("\n[8] 三条额外闸门")
	root, man = sandbox(tmp, "t8")
	d1 = mk_dir(root, "task-20261118-030000-999999-iii001", age_h=48.0)
	begin(man, "run-keep", d1, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	end(man, "run-keep", at=datetime.datetime.now() - datetime.timedelta(hours=2))
	tmp_kept(root, d1, "kept")  # 声明保留（LOOM_TMP_KEEP=1 的现场）

	d2 = mk_dir(root, "task-20261118-030001-999999-iii002", age_h=48.0)  # 账本里没有它
	d3 = mk_dir(root, "task-20261118-030002-999999-iii003", age_h=48.0, write_marker=False)
	rc, out = sweep(root, man, "--apply", "--allow-orphan")
	check("8a", "声明保留的目录不删（KEPT-BY-OWNER）", os.path.isdir(d1) and "KEPT-BY-OWNER" in out, "")
	check("8b", "账本无记录的目录不删（NO-MANIFEST-RECORD）", os.path.isdir(d2) and "NO-MANIFEST-RECORD" in out, "")
	check("8c", "没有标记的目录不删（NO-MARKER）", os.path.isdir(d3) and "NO-MARKER" in out, "")


# ── 9 跨模块：账本不可用时执行清理（用户点名第 3 条） ─────────────────────


def t9_cross_ledger_down(tmp):
	print("\n[9] 跨模块：账本读不出来时，清理必须停（用户点名第 3 条）")
	root, man = sandbox(tmp, "t9")
	ds = [mk_dir(root, "task-20261118-02000%d-999999-jjj%03d" % (i, i), age_h=72.0) for i in range(3)]
	for i, d in enumerate(ds):
		begin(man, "run-%d" % i, d, at=datetime.datetime.now() - datetime.timedelta(hours=72))
		end(man, "run-%d" % i, at=datetime.datetime.now() - datetime.timedelta(hours=3))
	with open(os.path.join(man, "state.json"), "w", encoding="utf-8") as f:
		f.write("not json at all")
	rc, out = sweep(root, man, "--apply", "--allow-orphan")
	check("9a", "3 个本该可删的目录一个都没删", all(os.path.isdir(d) for d in ds))
	check("9b", "退出码 2", rc == 2, "rc=%d" % rc)
	check("9c", "输出明确错误而不是「0 个孤儿」", "不可信" in out and "fail closed" in out, "")
	# 修好账本后，同一批目录可以正常走完
	os.unlink(os.path.join(man, "state.json"))
	mf.Ledger(man).compact(keep=3)
	rc2, out2 = sweep(root, man, "--apply", "--allow-orphan")
	check("9d", "账本恢复后，同一批目录能正常清理（恢复没给错误的授权）", all(not os.path.exists(d) for d in ds), "rc=%d" % rc2)


# ── 10 跨模块：移交后再扫尾，正式成果不受牵连 ─────────────────────────────


def t10_cross_retain(tmp):
	print("\n[10] 跨模块：移交（retain）之后扫尾，正式成果不受牵连")
	root, man = sandbox(tmp, "t10")
	d = mk_dir(root, "task-20261118-010000-999999-kkk001", age_h=48.0)
	begin(man, "run-move", d, at=datetime.datetime.now() - datetime.timedelta(hours=48))
	src = os.path.join(d, "report.md")
	with open(src, "w", encoding="utf-8") as f:
		f.write("# 结果\n" + "b" * 500)
	led = mf.Ledger(man)
	led.register_file(src, task_id="run-move")
	project = os.path.join(os.path.dirname(root), "project", "reports", "report.md")
	led.retain(src, project, task_id="run-move")
	end(man, "run-move", at=datetime.datetime.now() - datetime.timedelta(hours=2))
	rc, out = sweep(root, man, "--apply", "--allow-orphan")
	check("10a", "任务目录被清理", not os.path.exists(d), "rc=%d" % rc)
	check("10b", "正式成果仍在项目目录里", os.path.exists(project), project)
	_tasks, assets = mf.resolve(mf.Ledger(man).replay())
	kept = [a for a in assets if a.get("status") == "RETAINED"]
	check("10c", "账本里它还是 RETAINED（责任链没断）", len(kept) == 1, "RETAINED %d 条" % len(kept))
	check("10d", "RETAINED 的路径指向项目目录", kept and "project" in (kept[0].get("file_path") or ""), "")


TESTS = {
	"1": t1_running,
	"2": t2_orphan_default,
	"3": t3_ended,
	"4": t4_ledger_broken,
	"5": t5_ledger_missing,
	"6": t6_pid_reuse,
	"7": t7_concurrent,
	"8": t8_extra,
	"9": t9_cross_ledger_down,
	"10": t10_cross_retain,
}


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument("--only", default=None, help="逗号分隔的编号，如 3,5")
	ap.add_argument("--keep", action="store_true", help="保留临时现场")
	args = ap.parse_args()
	picked = [k for k in TESTS] if not args.only else [x.strip() for x in args.only.split(",") if x.strip()]
	tmp = tempfile.mkdtemp(prefix="sweepgate-")
	print("临时现场 %s" % tmp)
	try:
		for k in picked:
			TESTS[k](tmp)
	finally:
		if not args.keep:
			shutil.rmtree(tmp, ignore_errors=True)
		else:
			print("\n现场保留在 %s" % tmp)
	n = len(RECORDS)
	bad = [r for r in RECORDS if not r["ok"]]
	print("\n%d 项检查：PASS %d / FAIL %d" % (n, n - len(bad), len(bad)))
	for r in bad:
		print("  FAIL %s %s" % (r["id"], r["name"]))
	return 1 if bad else 0


if __name__ == "__main__":
	raise SystemExit(main())
