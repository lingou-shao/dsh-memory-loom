<a id="region-retrieval"></a>

# src/engine/retrieval.ts — 召回与融合：一次查询怎么变成一组分组结果

> 源码：`lib/index.js` L10454–11342（889 行）· 14 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

读取链路的核心。把一次 query 送到多个**互不替代**的通道（字面严格/宽松、槽位、计划、主观层、钟点规矩、今天到期），打分后融成 `{facts, events, subjective, plans, dueQuotes, …}`。

关键设计（都写在注释里，都是量过的）：
- 通道之间不是「谁先谁后」的回退，而是**各管一类问不出来的东西**：槽位通道直接跑不等 FTS 空（链上旧值措辞不同，字面永远捞不到）；计划按时不按词（用户不会再说一遍自己承诺过的事）。
- 主观行（印象/偏好/日记）**不参与排名**，只在下游按预算切走，否则一个忙碌轮次会把常驻偏好全挤出块。
- 追加档只填空位：满员时加东西=零和（§62/63、§126）。

## 小功能卡（14 张，按 4 组）

### A 组 · 冲突检测（5 张）

<a id="fn-hasnegation"></a>

### `hasNegation` — L10477
- 文本是否含命题否定。先剥掉 `NEGATION_IDIOMS`（「不错/差不多/忍不住/不好意思/不算…」这些含否定字却不表否定的搭配）再匹配 `NEGATIONS`。
- 注释有实测口径：2.2 两人物 2,255,987 字里否定字 56,667 处，固定搭配 1,392 处（2.5%）。**方向选择**：剥掉后可能漏一次真冲突（可接受），不剥会把一致标成矛盾（不可接受，定律 32 的来源）。

<a id="fn-numbersof"></a>

### `numbersOf` — L10480
- 文本里的阿拉伯数字串。冲突判据之一（另一是极性）。

<a id="fn-detectconflict"></a>

### `detectConflict` — L10492
- Q66 后半：当前轮与一条存储事实是否**可能矛盾**。条件：字面包含 ≥.45、共享 ≥3 个词，且否定极性不同或数字集合不同。便宜、确定、可解释。
- 只 flag 不解决；代价不对称（误报只是降权，漏报是两条矛盾并排当权威）。

<a id="fn-disagrees"></a>

### `disagrees` — L10519
- 两句是否在一个细节上不一致：否定极性翻转，或两边都有数字且集合不同。**一边没数字不算证据**。
- 与 `detectConflict` 的分工：这里判两条存储事实（scanContradictions 用），那里判 query vs fact（scoreFact 用）。

<a id="fn-scancontradictions"></a>

### `scanContradictions` — L10549
- 扫最近 40 条 active、非 pinned 事实，找「共享大部分词但数字/否定不同」的对，最多 flag `limit`（默认 3）对，每条只认领一次，不同 kind 之间不比。
- **只标记，不裁决**——猜哪个对是模型的事。补的是模型没注意到时两条矛盾同权渲染的漏洞。

### B 组 · 打分与计划项（3 张）

<a id="fn-normalize"></a>

### `normalize` — L10583
- 把 bm25 raw 分按本轮最高分归一到 [0,1]，top≤0 时返回 0。

<a id="fn-scorefact"></a>

### `scoreFact` — L10587
- 一条事实的完整打分：衰减用 `strength`（年龄取 `max(updatedAt,lastAccessAt)`）、情绪 `l1Weight×salience×boost`、层惩罚 `-layerPenalty.fact`、软到期 `expiryFactor`、`conflict`（当前轮可能矛盾 **或** store 标 disputed → `conflictPenalty`）、pinned ×1.1，交 `finalScore` 合成后再乘 `weight`。
- 返回带全套分量的对象，`meta.unconfirmed = source!="manual" && confidence < unconfirmedBelow`（渲染时打「待确认」）。

<a id="fn-planitem"></a>

### `planItem` — L10653
- 一条计划 → 块可用的形状（期限、pending 改期、nudge）。
- **坑**：`pendingDue` 缺失时是 `undefined` 不是 `null`，用 `=== null` 会把所有没提案的计划判成「有改期」，静默关掉所有追问。
- `nudge` 只在过期、无 pending、且距上次提醒超过 `nudgeGapMs`（由 `planNudgeDays` 换算）时为真——**结束追问的是回答，不是尝试过**；待改期的计划不追问（否则一行同时挂 settle 和 resolve 两个问题）。

### C 组 · 钟点规矩（4 张，2.2/714 的时段类考点）

<a id="fn-clocknumber"></a>

### `clockNumber` — L10710
- 中文数字→整数（「十」「十二」「二十三」），1–2 位阿拉伯数直通，不认识返回 null（宁可不认）。

<a id="fn-clockminute"></a>

### `clockMinute` — L10721
- `[时段]+数字+[半]` → 一天里的第几分钟。「下午三点」=15:00、「凌晨三点」=03:00。时段修饰按上午/中午/下午分配 12 小时偏移。

<a id="fn-clockpointsin"></a>

### `clockPointsIn` — L10738
- 一句原话里所有「几点」的位置。只认 `[时段]+数字+点`，模糊说法（「两点多」「差十分三点」）不解——当成确定时刻会造出假规矩。
- 注释里的 FP 教训：「不加班到十点后」的「十点后」是**上限**不是生效边界，前面紧跟「到/至」的一律跳过，否则占掉唯一追加名额挤掉真答案。

<a id="fn-clocknoteof"></a>

### `clockNoteOf` — L10774
- 这条钟点规矩现在是否在生效区间，返回一句注记（不返回布尔，模型要读的是「现在几点、过了哪条线」）。
- 三形状：X 点后（过线到当天结束）、X 点到 Y 点（区间，跨零点也算）、X 点以前。带原话片段让模型对上规矩。

### D 组 · 主入口 recall 相关（2 张）

<a id="fn-planoutcomesof"></a>

### `planOutcomesOf` — L10821
- 「那件事后来办成了吗」——**从计划行往后找结局**。问句动词抽象（搬家/办成）与两端原话零共享，改拿计划行自己的话题词当锚。
- 未收尾计划都算（不只过期：先办成后到期的情况存在，P17-CASE-017/d15）；判据 = 共享 2 实词 + 完成态 + 相隔不超 `CHAIN_WINDOW`。
- 只在问进度时调，**只放追加档**，不占已有指针名额。

<a id="fn-recall"></a>

### `recall` — L10879
- **读取主入口**（`memory_search` 与 `renderMemoryBlock` 的上游），返回分组结果 + `coldStart/degraded/drilled`。多通道流水线：
  1. 事实：pinned 全收 → 严格 FTS（AND 全部二元组，30 条）→ 严格太薄时宽松 FTS（OR，12 条，要过 `containment`/alias/overlap 闸门）→ 最近 8 条兜底；
  2. **槽位通道**：`slotMax>0` 时直接跑 `slotFacts`（问句同时含已知 subject 和 attr 才付代价），不等严格集空——链上旧值措辞变了，字面永远够不着；
  3. 事件：严格 8 条 → 全空才宽松 6 条（每条占一长行，宁可略旧不要错）→ 最近 3 条兜底；
  4. 打分：`normalize(raw,top) × relaxPenalty` → `scoreFact` → 过 `minScore`（pinned 直通）；事件单独按 `finalScore` 打；
  5. 计划独立区：过期优先、`maxPlans` 是**整区上限不是每侧**（两侧各取满曾拿到 `ceil(n/2)+n` 行）；nudge 在这里盖时间戳（recall 按会话+query 缓存，同一块一轮只问一次）；
  6. 主观区：印象 + 日记 + 常驻偏好（`residentPreferences`，每轮都给）+ 宽松搜到的偏好 + **钟点规矩**（在生效时段才追加，已在块里的只给那行加注记不另起行）；
  7. 今天到期：`quotesOnDay` 按日子找、**端原话**——这条路不走 search 是正确的（X4 的问句是情形陈述，字面总能撞满闲聊，追加档没有空位）；读失败记 `degraded` 不许静默为空（真实踩过：少写一个 id 的 ReferenceError 被吞，到期区整块消失）；
  8. `selected = facts(maxItems) + events(min(4,maxItems))` 排完再切，**主观行不进这个排名**；
  9. `drill`：结果太薄时从第一条事件的 l0 抽用户原话片段（600 字）供展开。
- trace 记录 queryTokens/各通道条数/relaxed 命中/ids/scores/stale，给 `memory_doctor` 看。

## 几张卡合起来实现什么

`detectConflict/disagrees/scanContradictions` 在写入与召回两侧标出「可能过时」 → `scoreFact/normalize` 把字面相似度与衰减/情绪/冲突合成排序 → 钟点四函数让「只在某时段成立」的规矩按当下时刻追加 → `planOutcomesOf` 从计划行捞回结局 → `recall` 把八条通道融成分组结果，主观不参与排名、追加只填空位。

一句话：**让「按词搜不到但必须想起来」的东西（槽位链、计划、钟点规矩、常驻偏好、今天到期）各有自己的通道，同时把「按词搜得到」的部分严格打分排序。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 一句一致的话被标「可能过时」 | `hasNegation` 的 `NEGATION_IDIOMS` | 按字面找否定字会把「不错/差不多」当否定（定律 32）；剥得不够或剥过头都在这里 |
| 两条矛盾的记忆同权渲染 | `scanContradictions` / `detectConflict` 的共享词与 overlap 阈值 | 只标记不裁决；阈值太严会把该标的漏掉 |
| 「待确认」刷屏或全不标 | `scoreFact` 的 `unconfirmed` 判据 | 低于 `unconfirmedBelow` 且非 manual 才标；调用方 confidence 常量错会整片翻 |
| 所有计划都不追问了 | `planItem` 的 `pending` 归一 | `pendingDue` 缺失是 undefined 不是 null，`=== null` 会把「没提案」判成「有提案」 |
| 一行计划同时挂 settle 和 resolve | `planItem.nudge` / `planLine` 的 early 分支 | pending 非空时必须同时关掉 nudge 和提前收尾入口 |
| 同一计划一轮问两次 | `recall` 里 `markPlanNudged` 的位置 | 盖戳在 recall（有缓存）不在 renderer；移走就会重复问 |
| 钟点规矩没出来 | `clockPointsIn` 的「到/至」跳过、`clockNoteOf` 的三形状 | 「十点后」是上限不是边界；只在生效区间才追加 |
| 到期区一片空白、外面没报错 | `recall` 到期通道的 catch + `degraded` | 真实踩过：少写一个 id 的 ReferenceError 被吞；看 `memory_doctor` 的 degraded |
| 常驻偏好被忙碌轮次挤没了 | `recall` 主观区不参与排名的注释、`renderMemoryBlock` 的分区 | 主观行走自己的预算，不进 selected 排序；把偏好塞回事实队列就会丢 |
| 链上旧值怎么也搜不到 | `recall` 的槽位通道、`consolidate.judgeAgainst` | 槽位通道不等 FTS 空，且问句要点名 subject+attr；没点名就付不起这次 SELECT |
| 加候选后别的题掉了 | 追加档空位 / §63 零和 | 满员时加东西必然顶掉别人；先看位置有没有空，再看内容对不对 |

## 已知边界 / 不碰的地方

- `scoreFact` 与 `decay.ts` 的 `finalScore` 是打分口径的两半，改任一边都要重跑四套读数。
- 通道的「不等空就跑」（槽位）与「全空才跑」（事件宽松）是实测权衡的结果，不要统一成一种策略。
- NEGATION_IDIOMS 的 2,255,987 字 / 1,392 处、X4 的 76 题零位移、M01-G019 的「要不要喊上谁」，都是注释里带口径的实测；改判据前先复现。
- **别拿本区去提「证据原文进提示词」（中位 1%，§125.2）**：那 1% 的大头是 67.8% 的题证据行压根没进列表，不是排序不好。§124–§126 量完检索侧三条（放宽闸门精度崩 / 加席位 ΔS 八档全负 / 稀有词抢位零和）+ 端出侧四条（追加稀有词 / 事件补原话 / 全展开 +114% / 少而精 −31 题）全负。闸门 `containment >= 0.25` 是校准好的判据（过线 70.6% 是答案），别松。杠杆在抽取侧摘要保留字面（§124.7）与行为侧 `memory_expand`。
