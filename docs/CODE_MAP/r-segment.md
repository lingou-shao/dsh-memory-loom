<a id="region-segment"></a>

# src/engine/segment.ts — 切段

> 源码：`lib/index.js` L5923–6145（223 行）· 7 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

把一串 `unit`（已带时间、情绪、领域标注的对话轮）切成**情景段**，每段给出稳定的 `l0From/l0To` 区间和聚合字段（显著度、情绪、领域、原文拼接）。它是抽取器与检索块粒度的共同上游：**这里的边界决定后面「一条事实能引用多少原文」**。

分两层：先按硬边界（时间空档 / 领域切换）与软边界（情绪跃升）切一级段，一级段内部再做微切，微块太多时按「话题连贯 × 情绪连贯」反复合并到动态上限 `bound` 以内。

## 小功能卡（7 张）

<a id="fn-median"></a>

### `median` — L5925
- 纯函数。数值列表中位数；空列表返回 0。偶数长度取中间两个的平均。
- **唯一调用方是 `dynamicBound`**；改这里等于改所有段的切分粒度。

<a id="fn-dynamicbound"></a>

### `dynamicBound` — L5937
- 从最近 `sampleK` 段的轮数取中位数作为本次段长上界 `bound`，受 `minSecondary` 下限约束。
- 样本不足（`totalTurns < sampleM` 或近期段少于 3 个）时置 `sampleInsufficient=true` 并回退下限；`reason` 是给人看的解释串，会一路带进返回值。
- 注意：**它读的是「历史段长」，不是「当前对话长度」**，所以越用越贴合用户习惯。

<a id="fn-makesegment"></a>

### `makeSegment` — L5950
- 段对象的唯一构造器。吃 unit 区间 `[fromIndex, toIndex]`，产出 `turnFrom/turnTo/l0From/l0To/startedAt/endedAt/salience/valence/arousal/domain/reason/secondary/text`。
- 情绪是**按 `0.3 + salience` 加权**的平均，不是简单平均；领域取非 `other` 中出现最多的那个。
- **改这个返回结构前先看** `consolidate.ts` 和 `index-layer.ts`：它们直接消费这些字段。

<a id="fn-coherence"></a>

### `coherence` — L5993
- 相邻两段的话题连贯度 = 文本二元组 Jaccard（实现在 `text.ts`）。取值 [0,1]。

<a id="fn-arc"></a>

### `arc` — L5997
- 情绪弧连续性 = `1 - |左.显著度 - 右.显著度|`，截断到 [0,1]。只看显著度，不看 valence/arousal。

<a id="fn-mergepair"></a>

### `mergePair` — L6001
- 合并相邻两段，重算聚合字段。注意它**不用 `makeSegment` 的加权情绪**，而是按段内 unit 数加权平均左右段的 valence/arousal——两条路径算出的值可能略有差别，这是刻意的。
- `reason` 和 `secondary` 继承左段。

<a id="fn-segmentturns"></a>

### `segmentTurns` — L6017
- 主入口，也是本区唯一对外暴露的东西。返回 `{segments, bound, sampleInsufficient, boundReason}`。
- 四个边界，按优先级：`hard-gap`（时间 > `gapMinutes`）→ `hard-topic`（领域切换且 Jaccard < `hardTopicJaccard`）→ `soft-emotion`（显著度绝对值与增量双达标）→ `absolute`（距上个边界 ≥ `bound*2`）。
- 一级段内微切三条触发：`secondary-topic`（与前 2 轮 Jaccard < `microTopicJaccard`）、`secondary-emotion`、`absolute`（`bound*2`）。
- 微块多于 `bound` 时，贪心找 `0.6*coherence + 0.4*arc` 最高的一对合并，直到数量达标。
- 最后相邻两个 `secondary` 段若联合分 > 0.75 则再合并一次。
- 空输入也返回完整的 `bound/sampleInsufficient/boundReason`，不返回裸空数组。

## 几张卡合起来实现什么

`median + dynamicBound` 决定**切多细**；四个边界规则 + 微切决定**在哪切**；`coherence + arc` 是合并时的**唯一裁判**；`makeSegment/mergePair` 负责**切完以后每段长什么样**；`segmentTurns` 把这条流水线串成一个纯函数。

一句话：**用一个从历史学来的动态粒度，把对话切成「能被引用的情景单元」。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 一条事实只能引到 1–2 轮，标题又变含糊 | `dynamicBound` → `minSecondary` | 段太细；块粒度调大会让标题重回含糊（README §10.1 已记） |
| 明明换话题了却没切开 | `segmentTurns` 的 `hard-topic` 分支 | 领域标签要求两边都非 `other`；`domain=other` 时这条路永远不成立 |
| 时间隔了很久还是同一段 | `maxGapMs = config.gapMinutes * 6e4` | `gapMinutes` 单位是分钟，乘 60000；配成秒级数值会几乎不触发 |
| 段情绪值看着偏小 | `makeSegment` 的 `0.3 + salience` 加权 | 不是 bug；`mergePair` 用另一套按 unit 数加权，两条路数值会不同 |
| 样本不足提示一直出现 | `dynamicBound` 的 `sampleM` | 前 100 轮之内必然不足，这是设计，不是异常 |
| 段数量忽多忽少、无法复现 | `dynamicBound` 读的 `context.recentSegmentTurns` | 它依赖**历史段长**，同一批 input 配不同 history 结果不同；复现必须固定 context |

## 已知边界 / 不碰的地方

- 本区是**纯函数**：无 SQL、无时钟、无模型调用。可以直接单测，改完用固定 units + 固定 context 对拍。
- `secondary` 标记会一路影响合并判断和下游渲染，别随手改成 boolean 常量。
- `boundReason` 是诊断串，不是给模型看的提示词；格式改了不影响行为，但 `memory_doctor` 类输出会跟着变。
