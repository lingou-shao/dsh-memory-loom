<a id="region-types"></a>

# src/engine/types.ts — 默认值决策表

> 源码：`lib/index.js` L585–1034（450 行）· 1 个函数符号（`defaultEngineConfig`）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

一个函数，返回一个巨大的默认配置对象。它看起来只是「一堆数字」，实际上**每个非显然的阈值旁边都写着它被哪套读数标定出来的**——这是全仓库密度最高的「设计决策记录」。

`src/config.ts` 的 schema 从这里取所有 `.default(...)`，所以**改这里的数字等于改全产品的出厂行为**。本区不读库、不调模型，纯数据。

## 小功能卡（1 张，内部按配置组展开）

<a id="fn-defaultengineconfig"></a>

### `defaultEngineConfig` — L587
- 唯一的符号。返回对象分 9 组：`locale`、`decay`、`emotion`、`retrieval`、`consolidation`、`segmentation`、`roles`、`backup`、`privacy`。下面按组记「关键默认 + 来历」，**写在这里的数字都有出处，不要当普通常量改**。

**`decay`（衰减）**：`d:1` / `sInitial:30` / `sMaxMultiplier:50` / `floor:.02` / `retrievalBoost:.25` / `expiryHalfLifeDays:45`。显著度按天衰减但不能归零，`floor` 是地板。

**`emotion`（情绪）**：`l1Weight:.5` / `subjectiveWeight:1` / `boost:.18`。

**`retrieval`（召回）——全文件最重的一组**：

| 字段 | 默认 | 来历（写进注释的） |
|---|---|---|
| `budgetTokens` / `hardCapTokens` | 2000 / 3000 | 块预算与硬顶；`hardCapTokens` 必须 ≥ `budgetTokens`（由 `validateConfig` 把关） |
| `residentPreferences` | 3 | 常驻偏好条数，与问句无关每轮都带；0 恢复 query-only 旧行为 |
| `maxPlans` / `planNudgeDays` | 3 / 2 | 计划不参与相似度排序（用户不会重问），到期第一次立即提醒、之后隔 2 天；≤0 恢复只提醒一次 |
| `diaryShare` | .4 | 日记在主观预算里的保底份额，防止长印象把它挤没 |
| `layerPenalty` | fact 0 / event .04 / subjective .02 / l0 .15 | 层间惩罚，细分四路 |
| `minScore` | .05 | 命中最低分（**注意：仓库工作区里另有一版未提交的 `.02` 改动，见 design.md 当日评审，未合入**） |
| `unconfirmedBelow` | .6 | 低于此置信度且非手写的 fact 标「未确认」 |
| `relaxMatch` / `relaxBelow` / `relaxPenalty` / `relaxMinOverlap` | true / 3 / .55 / .25 | 严格 AND 太稀疏时的 OR 补搜；补搜命中乘 penalty 永不压过严格命中 |
| `solidOverlap` | 3 | 内容词硬证据阈值（§70）：714 搜索 463→478、62 题主读数逐位不动、2.1 111→120 且 +9/−0；判据是变坏题为 0 |
| `topicTail` / `topicTrigger` | 3 / `"always"` | 话题链尾巴条数与入口；3 是饱和点（再多加只占行）。0.2.58 从 `intent` 改 `always`，714 搜索 +39/−0 |
| `tailBeyond` / `tailReserve` | false / 0 | 「撑破 limit」的开关 vs 额外留位旋钮；`tailReserve` 全档按 C 折成分皆负，默认 0 留着只备成本口径变化 |
| `tailRareOnly` / `rareInHits` | false / false | 追加档只收稀有词命中 / 稀有词命中直接进正式席位；后者实测零和但省 3% token |
| `slotMax` / `slotSimilarity` | 12 / .85 | 槽位链上限与相似度；是「链的上限」不是「猜测列表」，最新覆盖最旧 |
| `toneHint` / `quoteInSearch` | true / true | 语气提示随行、事实行带抽取时的原话（原话是证据、摘要是索引，两者都印） |
| `eventQuote` | 0 | 事件行渲染时补原话（§125，与 `events.body` 不同——这里不进索引、不花排序，只让已在列表里的行可读） |
| `rawSearch` / `rawHits` / `rawPreview` | true / 2 / 60 | 原话通道：P01 268 轮 10 题，抽取层只定位 5 题、原话排序定位 9 题；只在派生层稀疏时跑，跨身份查询从不跑 |
| `eventBody` 系列 5 项 | 0 / 0 / 1 / 0 / .4 | §126：证据行补原话进索引，默认全关（714 严格零和：M02 +0.9pt 但 714 并集 −2）；推荐组合写在注释里 |
| `clockRules` / `clockMax` | true / 2 | 「现在生效的钟点规矩」是判断不是召回；问句从不带「三点后」 |
| `dueToday` / `dueTodayMax` / `dueTodayFestive` | true / 2 / true | 「今天到期」按日子找、端原话指针。§100.11：714 块 132→135、+3/−0，2.2 的 X4 1/13→9/13；`dueTodayFestive` 单独可关（曾净负：节日行挤掉块内答案） |
| `rareTail` / `planOutcome` | true / true | 稀有专名进追加档 / 「计划→结局」按过期计划行取锚点 |

**`consolidation`（整合）**：`triggerTokens:2e4` / `idleMinutes:5` / `maxRunSeconds:180` / `itemTimeoutSeconds:30` / `retries:2` / `dlqItems:20` / `dlqDays:7` / `coldStartFacts:50` / `diaryPerDay:3` / `narrativeEvidence:12` / `sampleK:20` / `sampleM:100` / `dailyLlmCalls:200` / `aliasCount:3` / `batchSize:8`。
`batchSize:8` 的注释引了两条外部证据（theneuralbase 建议 5–10、Pipal et al. 8 模型在 b≥250 时两个推理模型掉 27–36 分且输出不可解析）；`1` 恢复逐 episode 提示词、基准读数所钉的形状。

**`segmentation`（切段）**：`gapMinutes:30` / `hardTopicJaccard:.12` / `softSalience:.7` / `softDelta:.25` / `microTopicJaccard:.3` / `microSalience:.55` / `minSecondary:5`。这些数在 `segment.ts` 的四个边界里被消费。

**`roles` / `backup` / `privacy`**：`visitorPurgeHours:48` / `pendingDeleteDays:7` / `promotionVisits:3`（保留字段、无读取方，别对用户承诺）/ `demotionDays:5`；备份 `keep:7` / `everyHours:24`；`masterCrossIdentity:true` / `crossIdentityRaw:false`。

## 几张卡合起来实现什么

一个纯函数、一张默认值表。**它是全仓库「为什么是这个数」的唯一集中地**：`src/config.ts` 的 schema 引用它，`toEngineConfig` 摊平它，四套基准的读数用它做基线。读注释比读数字重要——很多默认值是「试过别的、被实测否掉后留下的」。

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 改了默认值但行为没变 | `src/config.ts` 的 `Config$1` 是否也写死了同名字面量 | 两处若各写一份就出现两份真相；本区是源头 |
| 某条召回旁路「怎么开都像没开」 | 对应字段的注释（多半是默认 0 / false） | 大量开关默认关，注释里写明打开后的实测代价，先读再改 |
| 换语料后阈值含义变了 | `RARE_DF` / `TOPIC_CAP` 的换算（在 `text.ts` 的 `dfCeiling`） | 这里的绝对数是按 714 的 780 行标定的，长语料靠比例换算，不是固定值 |
| 基准读数对不上 | 本区默认是否被改过 | 四套读数的基线都是这套默认值跑出来的；`git diff` 先看这里 |

## 已知边界 / 不碰的地方

- 本区**只有数据，没有逻辑**。别在这里加判断或计算；要改行为去消费方。
- 注释里出现 `design.md §XX`、`M01/M02`、`714` 的地方都是**实测出处**，不是修辞；删注释等于删证据。
- `MASTER_ID`（L1032）在本区末尾，是主人的稳定身份 id，与默认配置无关，被 `roles.ts` / `index.ts` 等多处引用。
