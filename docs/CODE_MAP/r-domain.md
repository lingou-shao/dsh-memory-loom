<a id="region-domain"></a>

# src/engine/domain.ts — 领域分类词表

> 源码：`lib/index.js` L5425–5730（306 行）· 1 个函数符号（`detectDomain`）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

给一段话打一个**顶层领域标签**（工作/学习/日常/情感/家庭/健康/财务/出行/娱乐/技术/其他），靠 11 组双语词典命中数，不用模型。

领域标签有两个下游：**切段**（`segment.ts` 的 `hard-topic` 边界和 `makeSegment` 的 domain 聚合）和**渲染分区**。它的形状是 `{domain, confidence, hits}`，`confidence = 最强域命中数 / 总命中数`。

注意：领域和话题是两件事——领域是粗的 11 类归属，话题是具体的事（灯箱、夜摊）。领域判据被 `segment.ts` 的硬边界消费时要求两边都非 `other`。

## 小功能卡（2 张）

<a id="fn-domain-labels"></a>

### `DOMAIN_LABELS` + `LEXICON` — L5427 / L5473
- 两张常量表：`DOMAIN_LABELS` 给渲染用的中英标签；`LEXICON` 给每个域一组中英触发词（约 20 个/域）。
- 词表刻意含口语短词（「睡」「吃」「买」）和常见英文，宁可粗；命中即计一次，不去重、不加权。

<a id="fn-detectdomain"></a>

### `detectDomain` — L5700
- 全文转小写，逐域数 `LEXICON` 里有多少词出现（`lower.includes(word)`），取命中数最多的域；平票时先出现的赢（`count > bestCount` 严格大于）。
- 零命中返回 `other` 且 `confidence: 0`；否则 `confidence = bestCount / totalHits`。返回 `hits` 是命中的具体词，供诊断。
- **被 `segment.ts` 消费时的边界**：硬话题边界要求两侧 domain 都非 `other`，所以 `other` 段落不参与该边界。

## 几张卡合起来实现什么

两张词表 + 一个计数函数，把任意文本归到 11 个粗领域之一。**它是规则路径上「话题切换」这个切段信号的来源**——领域变了且 Jaccard 低于阈值就切一段。

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 换话题了却没切段 | `detectDomain` 是否返回 `other` + `segment.ts` 的 `hard-topic` | 领域边界要求两边都非 `other` |
| 领域标签判错 | `LEXICON` 对应域的词表 | 命中数取胜，某域词多就会抢走；平票先到先得 |
| 换语言后领域全变 `other` | `LEXICON` 是否收了该语言的词 | 只有中英两类触发词 |

## 已知边界 / 不碰的地方

- 纯函数、无状态。`detectDomain` 只看文本，不看身份/时间。
- 域标签粗，别拿它当话题或实体识别用。
