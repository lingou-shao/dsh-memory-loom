<a id="region-salience"></a>

# src/engine/salience.ts — 情绪显著度打分

> 源码：`lib/index.js` L5731–5922（192 行）· 3 个函数符号（4 张常量词表）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

纯规则地给一句话打三个情绪维度：`salience`（显著度，[0,1]）、`valence`（效价，正负）、`arousal`（唤醒度），外加解释用的 `cues`。模型路径上再和模型读数融合（`blendEmotion`）。

输出被 `makeSegment` / `mergePair` 聚合成段的情绪字段，也被 `finalScore`（`decay.ts`）用作 base strength 的来源之一（`baseFromSalience` 在 decay 区）。

## 小功能卡（3 张 + 4 张词表）

<a id="fn-salience-lexicons"></a>

### 四张词表 — L5732 / L5765 / L5801 / L5822
- `POSITIVE` / `NEGATIVE`：正负情绪词（中英）。
- `INTENSIFIERS`：程度副词（非常/特别/太/really/very…）。
- `INTIMACY`：亲密度线索（我/你/我们/陪/答应/秘密/i /you…）。
- 都是简单字符串包含匹配，命中一次计一次（不去重，`POSITIVE` 里「讨厌」重复出现两次就是两次命中）。

<a id="fn-counthits"></a>

### `countHits` — L5845
- 数一个短语在文本里不重叠出现了几次（`indexOf` 从 `at + phrase.length` 继续）。大小写由调用方先转小写。

<a id="fn-reademotion"></a>

### `readEmotion` — L5863
- 规则打分主函数。空文本返回全 0 + 空 cues。
- 依次数：正负词、程度词、亲密词、感叹号、问号、重复标点（`!!`/`？？`）、长度因子（`/220` 封顶 1）。
- `valence = (正-负)/max(2, 正负总数)` 夹到 [-1,1]；`arousal` 由感叹号/程度/重复/情绪/问号加权求和封顶 1。
- `salience` 从 0.08 起，各信号带上限累加（情绪最多 +.42、程度 +.18、感叹 +.12、重复 +.05、亲密 +.1、长度 +.05、|valence| +.12），最后夹到 [0,1]。**每一项都有 cap，防止长文本靠堆词把显著度顶满**。
- `cues` 记录哪几类信号命中，供诊断。

<a id="fn-blendemotion"></a>

### `blendEmotion` — L5912
- 有模型读数时：`salience = model*.75 + rule*.25`（规则值仍然是压住极端摆动的阻尼）；valence/arousal 模型有就用模型的，没有回退规则值；cues 合并并打上 `model`。
- 没有模型读数（`undefined` 或无 salience）直接返回规则读数。

## 几张卡合起来实现什么

四张词表 + `countHits` 提供信号 → `readEmotion` 把所有信号按带 cap 的加权和压成三个维度 → `blendEmotion` 在模型路径上做 75/25 融合。**它是「一句话有多值得记」在规则路径上的定量来源。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 显著度普遍偏高/偏低 | `readEmotion` 的 0.08 基数与各 cap | 每项都有上限，改权重前先看是不是 cap 卡住了 |
| 长文本显著度异常高 | `lengthFactor`（text/220）与各项 cap | cap 是防堆词顶满的，去掉会失衡 |
| 模型路径情绪和规则路径差很多 | `blendEmotion` 的 .75/.25 | 规则值刻意保留 25% 做阻尼，不是 bug |
| 某类情绪识别不到 | 对应词表（`POSITIVE` 等） | 纯词表匹配，没收录的词就是看不见 |

## 已知边界 / 不碰的地方

- 纯函数、无状态、无模型（除了 `blendEmotion` 接收外部传入的模型读数）。
- `countHits` 不去重：同一词在表里出现两次会被数两次，改词表时注意别无意重复。
- 显著度最终怎样变成记忆强度在 `decay.ts`，不在这里。
