# -*- coding: utf-8 -*-
"""答案要素噪声底：从同版本两跑（ctx-0279 vs ctx-0278-full，§120.5 的 7 题差异）算。

答案要素 = rubric.required 各条的二元组落进提示词的比例，逐题一个 0~1 值（cmp-tail.py 口径）。
它是提示词的确定性函数，所以重测噪声只来自提示词逐字节不同的题。
产物落 work/12-A桶抽样/答案要素噪声底.json
"""
import json, os, statistics, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("BENCH22_DATA") or os.path.join(
    os.path.expanduser("~"), "Desktop", "cmb-2.2", "benchmark-2.2", "dataset")
WORK = "C:/Users/shaoz/Desktop/dsh-memory-loom-work/12-A桶抽样"
RUNS = {
    "ctx-0279": os.path.join(HERE, "work", "ctx-0279"),
    "ctx-0278-full": os.path.join(HERE, "work", "ctx-0278-full"),
}
CJK = re.compile(r"[\u4e00-\u9fff]")

def jl(path):
    with open(path, encoding="utf-8") as fh:
        return [json.loads(l) for l in fh if l.strip()]

def grams(text):
    c = CJK.findall(text)
    return {c[i] + c[i + 1] for i in range(len(c) - 1)}

def elem(prompt, req):
    """逐题答案要素：每条 rubric.required 的二元组命中比例，再对条数取均值。"""
    pset = grams(prompt)
    vals = [len(grams(r) & pset) / len(grams(r)) for r in req if len(grams(r)) >= 3]
    return sum(vals) / len(vals) if vals else None

def main():
    key = {r["id"]: r for r in jl(os.path.join(DATA, "review-only", "answer-key.jsonl"))}
    hist = {p: {int(r["轮次"]) for r in jl(os.path.join(DATA, "histories", "%s.jsonl" % p))}
            for p in ("M01", "M02")}
    runs = {name: {r["id"]: r for r in jl(os.path.join(root, "M02", "contexts.jsonl"))}
            for name, root in RUNS.items()}
    a, b = runs["ctx-0279"], runs["ctx-0278-full"]
    ids = sorted(set(a) & set(b))
    per, diff_idx = [], []
    for sid in ids:
        k = key.get(sid) or {}
        req = [x for x in (k.get("rubric") or {}).get("required") or []]
        turns = set(int(t) for t in k.get("evidence_turns") or []) & hist["M02"]
        if not turns:
            continue
        ea = elem(a[sid]["prompt"], req)
        eb = elem(b[sid]["prompt"], req)
        if ea is None or eb is None:
            continue
        sha_same = a[sid].get("prompt_sha256") == b[sid].get("prompt_sha256")
        per.append(dict(id=sid, elem_0279=round(ea, 4), elem_0278=round(eb, 4),
                        diff=round(abs(ea - eb), 4), sha_same=sha_same))
        if not sha_same:
            diff_idx.append(sid)

    same_diffs = [r["diff"] for r in per if r["sha_same"]]
    changed = [r for r in per if not r["sha_same"]]
    n = len(per)
    mean_a = statistics.mean(r["elem_0279"] for r in per)
    mean_b = statistics.mean(r["elem_0278"] for r in per)
    # 噪声底口径：
    #  ① 逐题差的分位（sha 不同的题）
    #  ② 均值差（两跑全量）
    #  ③ 逐题差的标准误 → 均值层面噪声
    all_diffs = [r["elem_0279"] - r["elem_0278"] for r in per]
    out = dict(
        n=n,
        sha_same_n=sum(1 for r in per if r["sha_same"]),
        sha_diff_n=len(changed),
        mean_0279=round(mean_a, 4),
        mean_0278=round(mean_b, 4),
        mean_delta=round(abs(mean_a - mean_b), 4),
        sha_same_all_zero=all(d == 0 for d in same_diffs),
        changed=changed,
        diff_per_item_pct=[round(100 * d, 2) for d in all_diffs if d != 0],
        std_of_elem_diff=round(statistics.pstdev(all_diffs), 4) if n > 1 else None,
        sem_of_mean_diff=round(statistics.pstdev(all_diffs) / (n ** 0.5), 4) if n > 1 else None,
        note="答案要素是提示词确定性函数；sha 相同的题要素必然相同。噪声只来自 7 道 sha 不同的题。",
    )
    os.makedirs(WORK, exist_ok=True)
    with open(os.path.join(WORK, "答案要素噪声底.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=2)
    print("题数", n, "sha同", out["sha_same_n"], "sha异", out["sha_diff_n"])
    print("sha同的题要素差是否全 0:", out["sha_same_all_zero"])
    print("两跑答案要素均值: %.4f vs %.4f  |Δ|=%.4f" % (mean_a, mean_b, out["mean_delta"]))
    print("sha异的 7 题逐题差:", [(r["id"], r["diff"]) for r in changed])
    print("逐题差非零(倍数于全量):", out["diff_per_item_pct"][:20])
    print("逐题差 std=%.4f, 均值 SEM=%.4f" % (out["std_of_elem_diff"], out["sem_of_mean_diff"]))
    print("产物:", os.path.join(WORK, "答案要素噪声底.json"))

if __name__ == "__main__":
    main()
