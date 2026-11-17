<a id="region-decay"></a>

# src/engine/decay.ts — 衰减与打分：一条记忆的分值怎么算出来

> 源码：`lib/index.js` L5355–5424（70 行）· 7 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

一组**纯函数**（无 SQL、无时钟、无模型），把「强度、稳定性、年龄、情绪、到期、冲突」合成一个检索分值。被 `retrieval.ts` 的 `scoreFact` 和 `consolidate.ts` 的 `applyCandidate` 共用——打分口径只有这一份。

模型是 Q56 的分层组合：`strength`（相似×衰减×基础）相乘，`emotion` 与层成本惩罚相加，软到期与冲突因子再相乘，最后过 floor。

## 小功能卡（7 张）

<a id="fn-strength"></a>

### `strength` — L5361
- 记忆的乘性强度：`base × (1 + age/S)^(-d)`。稳定性与年龄都先夹到非负，`S` 下限 1e-6。
- 这是「越老越弱、越稳定衰减越慢」的核心式；`base` 来自 `baseFromSalience`。

<a id="fn-boostedstability"></a>

### `boostedStability` — L5374
- 被访问一次后的新稳定性：`S × (1 + boost × S^(-0.2))`，夹到 `[S, sMax]`。`boost<=0` 时不长。
- S 越大涨得越慢；`sMax` 通常 `sInitial × 50`。`applyCandidate` 合并事实时调它，retrievalBoost 乘以 1.5 表示「被检索到也算一次加强」。

<a id="fn-expiryfactor"></a>

### `expiryFactor` — L5388
- 软到期的连续惩罚（Q11）：到期瞬间为 1，每 `halfLifeDays`（默认 45）减半，不低于 `floor`（默认 .02）。
- 非有限值或负天数返回 1（还没到期）。注意它是**惩罚因子**，不是硬删除——到期记忆仍可被检索，只是分低。

<a id="fn-basefromsalience"></a>

### `baseFromSalience` — L5399
- 把情绪显著度接成基础强度（Q23）：中性 0.55，最强烈 1.0，下限 .5（`0.55 + 0.45×clamp01(salience)`）。

<a id="fn-finalscore"></a>

### `finalScore` — L5410
- 最终分值（Q56）：`(similarity × strength + emotion + layerPenalty) × expiryFactor × conflictFactor`，最后 `max(floor, …)`。
- 非有限值回落 floor。这是打分流水线的最后一站。

<a id="fn-clamp01"></a>

### `clamp01` — L5415
- 夹到 [0,1]，非有限值返回 0。`baseFromSalience` 与安全边界用。

<a id="fn-agedays"></a>

### `ageDays` — L5420
- `(now - since)/86400000`，不为负。所有年龄计算的统一入口（导入的 `importedStability` 也从这里取口径）。

## 几张卡合起来实现什么

`baseFromSalience + clamp01` 给一条事实定起始强度 → `strength` 按年龄与稳定性衰减 → `boostedStability` 让被访问的事实更难衰减 → `expiryFactor` 给软到期一个连续惩罚 → `finalScore` 把相似、情绪、层成本、到期、冲突合成一个分 → `ageDays` 提供统一的时间口径。

一句话：**一组无副作用的打分公式，检索和写入共用同一套，保证「什么算重要」只有一处定义。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 老事实分掉太快/太慢 | `strength` 的 `d`、`boostedStability` 的 0.2 指数 | 前者控衰减曲线，后者控访问后的抗衰减速度 |
| 到期事实完全搜不到 | `expiryFactor` 的 `floor` | 下限 .02 保证还能被检索；调成 0 就是软删除，与「到期只是降权」的设计冲突 |
| 情绪强的记忆总排在前面 | `baseFromSalience` / `finalScore` 的 `emotion` 加项 | 显著度既进 strength（乘）又单独进 emotion（加），是两处；只调一处可能看不出变化 |
| 分值出现 NaN 或无穷 | `finalScore` 的非有限回落、`clamp01` | 两者都已有兜底；若仍出问题，往上查 `scoreFact` 传进来的 parts |
| 导入的旧记忆一进来就沉底 | `importedStability`（intake）而非本区 | 年龄是这里算的，但「按年龄垫稳定性」在 intake 那条线，别改错文件 |

## 已知边界 / 不碰的地方

- 全区纯函数，可直接单测；改公式前先在 714/62 题上跑读数——分值口径一动，四套全动。
- `finalScore` 的加乘顺序（相似×强度 → 加情绪 → 乘到期/冲突）是 Q56 定下的，不是随意排的；调换顺序会改变情绪与到期的相对权重。
