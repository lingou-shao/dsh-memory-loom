<a id="region-render"></a>

# src/engine/render.ts — 渲染：把召回结果变成有预算的记忆块

> 源码：`lib/index.js` L8853–10453（1601 行）· 26 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

两段职责，合在一个 region：
1. **时间字面量的解析与锚定**：相对时间词（明天/上周三）在渲染时补上具体日期；农历/节气/节日靠**公布数据表**算日子（不信 `Intl` 的农历，月界会差一天）；一段话说的「事件日」怎么从原话里取。这是 §101「农历五坑」的落点。
2. **分区渲染**：把 recall 的各组结果印成带预算的块，区域有固定顺序与各自的 cap；还有教模型怎么用记忆的协议文本。

本区是 2.2 那套时间线考点的主战场。「一行摘要 vs 原文谁进提示词」那个 1% 是**整个提示词**（常驻块 + 检索行 + 展开）按字符量的证据原文覆盖（§125.2，M02 323 题），不是本区单独的责任——本区只决定常驻块怎么排版。缺口的大头（67.8% 的题证据行根本没进列表）来自写入侧抽取把字面洗掉（M02 摘要只覆盖原话二元组 21.4%）。**别在渲染侧调排版想提升这个数**，§124–§126 已把注入/检索侧七条路量完全负。

## 小功能卡（26 张，按 6 组）

### A 组 · 语气与标签（4 张）

<a id="fn-isplanoutcome"></a>

### `isPlanOutcome` — L9019
- 值是否是计划的三种结局之一（done/missed/cancelled）。**三种不是两种**：「不去了」是主动取消（choice），不是没办成（outcome），混为一谈会让下次对话把「他自己放弃的」读成「他也没做到」。

<a id="fn-tonenote"></a>

### `toneNote` — L9045
- 从事件的 valence/arousal 取一句语气注记（偏冲/急切/低落/愉快），中性返回 null。数据整合时已存，这里不花模型调用。

<a id="fn-withtone"></a>

### `withTone` — L9061
- 把语气注记接到一行渲染文本后面，`toneHint` 关掉就原样返回。刻意短，只花几个 token、不加行。

<a id="fn-shortdate"></a>

### `shortDate` — L9067
- 日期显示：同年只印 `MM-DD`，跨年印 `YYYY-MM-DD`，省 token。

### B 组 · 相对时间锚定（3 张）

<a id="fn-anchorrelativetime"></a>

### `anchorRelativeTime` — L9129
- 渲染时把相对词补成「明天（08-06）」，**原文不改**（改了就分不清「他说错了」和「我们记错了」；库里/索引/expand 都还是原话）。
- 只补说得准的词：`RELATIVE_DAY_RULES`（大前天…明早）+ `RELATIVE_WEEK_RE`（上上/上/这/下下周几）。「后天」有 `but` 排除（后天免疫）、「明天」排除「明天出版社」；「前几天/过段时间」不补（补一个日期就是编）。最长的词先匹配（大前天含前天）。

<a id="fn-duewindowhit"></a>

### `dueWindowHit` — L9185
- 这一行说的日子包不包含 `at`（今天该做的事）。核心是调 `latestDue` 取窗口再判 in-range。

<a id="fn-eventdaykey"></a>

### `eventDayKey` — L10094
- 一句话讲的事**发生在哪天**（valid time，区别于 `createdAt` 的 transaction time；Zep/Graphiti 那套双时间轴）。
- 与 `anchorRelativeTime` 同表同排除规则，但额外收「今天」族（渲染时行首已有日期不重复补，这里要算出事件日）。算不出返回 null（=不知道，不是当天）；一句里两个不同事件日也返回 null。

### C 组 · 农历与节气（10 张 + 数据表）

<a id="fn-lunardayno"></a>

### `lunarDayNo` — L9407
- 农历日号：`初八`→8、`廿三`→23、`廿`→20、阿拉伯 1–30。`numberFrom` 只认「十二/二十三」，不认农历写法，所以单独一张。

<a id="fn-lunartable"></a>

### `lunarTable` — L9439
- 农历日期表（`"月-日"→时刻[]`），按 `timeZone` 缓存在 `LUNAR_CACHE`，窗口不覆盖才重建。
- 400 次 `formatToParts` 实测 8ms、整表 800 天 16ms；格式化器只建一个反复用（`Intl` **构造**才是热点）。喂**正午**给格式化器，避免夏令时时区加整天落到前一天 23 点。

<a id="fn-springlunar"></a>

### `springLunar` — L9499
- 表外年份（2061+）的正月某日退路：用公布日期表 `SPRING_FESTIVAL` 当锚算。代价说清——不知道正月月长，「正月三十」在只有 29 天的年份会落到二月初一；宁可偶尔多认一天，不用会算错的 ICU 月长兜底。

<a id="fn-lunarstarts"></a>

### `lunarStarts` — L9522
- 把公布月首表 `LUNAR_MONTH_STARTS`（2020–2060，香港天文台）惰性解析成按公历升序的 `{ord,month,leap}`。**闰月照存**，因为它的存在决定前一个月长，删了会算错「三十」。

<a id="fn-lunarfromtable"></a>

### `lunarFromTable` — L9547
- 表内查下一个农历某月某日。月长从**下一个月首减出来**，不假设 30 天（上一版用锚点 `初一+(N-1)`，29 天的正月里「正月三十」指到二月初一）。
- 返回 `undefined`=表没覆盖（交退路）、`null`=覆盖了但确实没这一天（如 29 天月的「三十」）。

<a id="fn-nextlunar"></a>

### `nextLunar` — L9574
- 下一个「农历月X日」：三路按可信度排 → `lunarFromTable`（公布值）→ `springLunar`（正月锚）→ `lunarTable`（Intl 逐日，表外退路）。

<a id="fn-solartermlist"></a>

### `solarTermList` — L9619
- 把公布节气表 `SOLAR_TERMS`（2020–2060）惰性解析成按公历升序的 `{ord,name}`。表里只存日期，名字靠 `SOLAR_TERM_NAMES` 找回。

<a id="fn-solartermat"></a>

### `solarTermAt` — L9645
- 下一个某节气。表外返回 null（退回固定值）。下界比表首放宽一个月：2020-01-01 问「清明」时按严格下界会判表外退到固定 4/5，而 2020 清明是 4/4。

<a id="fn-festivalat"></a>

### `festivalAt` — L9672
- 某节日下一次是哪天：节气先于 `FESTIVAL_SOLAR`（清明两边都有，公布表值才对）→ 公历节日按年推 → 春节族走公布日期表（春节/元宵/除夕）→ 农历节日走 `nextLunar`。
- **除夕=春节前一天**，不是「腊月三十」：29 天的腊月里 `nextLunar(12,30)` 会跳到 2030 年，实测差三年。

<a id="fn-lunardaywindow"></a>

### `lunarDayWindow` — L9749
- 某一天包装成日期窗口 `{kind:"festival", ...dayWindow, precision:"day", phrase}`。

<a id="fn-festivedue"></a>

### `festiveDue` — L9966
- 「农历/节日」类日子，与 `resolveDue` **分开**：节日词在 2.2 的 M02 每 37 轮一次，进公共路径等于给每处到期判断加一批「下一个中秋」。这里只在 `quotesOnDay` 按开关启用。
- 消歧学 HeidelTime：`LUNAR_RULES`（只认形状）与 `LUNAR_NEGATIVE`（语境闸门）分成两张表，闸门一眼数得清；加规则时不会再漏一个闸门而探针全绿（§101.7 的病）。

### D 组 · 到期与事件日（2 张）

<a id="fn-latestdue"></a>

### `latestDue` — L9998
- 一句话里**最靠后**的日期窗口。分句（`CLAUSE_SPLIT`）逐段解，取 `to` 最大者——「体检改到下周五了，这周实在抽不出时间」整句解出「这周」（今天当然在里面）会每句闲话都冒出来。
- 关键取舍：节日 `festiveDue` **只在 `resolveDue` 解不出时才用，不参与取最晚**——714 曾因此从 135→132（「明天就是中秋」被推到中秋那天，整行从到期区消失）。公历字面量与节日名是「具体 vs 泛」，具体的赢。
- 修过一个隐蔽坑：`resolveDue` 有几条分支不写 return 得到 `undefined`，用 `!== null` 挡不住，统一用真值判断。

### E 组 · 行渲染（4 张）

<a id="fn-sharedcontent"></a>

### `sharedContent` — L10130
- 两句共享的**实词**（排除 `isThinToken`）数。判同一件事不能按事件日——同一天两件不相干的事共享「明天」，按日归并会把第二件当重复丢掉。

<a id="fn-duelabel"></a>

### `dueLabel` — L10167
- 日期窗口标签：一天印一个日期，范围印 `11-09~11-15`（波浪号是承重的：把「下周」答成单点会让模型晚报一周），`fuzzy` 精度加「约」。

<a id="fn-factline"></a>

### `factLine` — L10173
- 一条事实的渲染行：`[日期 · 类型] 锚定后的文本` + 到期 + 待确认标记，前置 ★（pinned）、「可能已过时」、「旧值已取代」。
- 出处随行：只有从对话抽的低置信度条目打「待确认」，`memory_write` 写的手动条目不打。
- 注释记着 DSH 改动发现的问题：这里曾没有行尾锚点，引用悬空（见 §123）；改印区间须用 `L563-564` 这种可解析格式。

<a id="fn-planline"></a>

### `planLine` — L10220
- 一条计划的渲染行，日期打头（没日期=愿望）。三类附加：改期待确认（打印不应用，让模型去问 settle）、过期追问（ask）、提前完成入口（early）。
- 三个实测细节：① early 的条件是「这一行没有 ask」而非「还没到期」——刚过期、问过、间隔未满的窗口既没 ask 也没 id，用户恰在那个窗口补一句「去了啊」；②pending 非空时不写 early（一行两个问题没法答）；③无日期计划补相对时间锚，有日期的计划不补（否则一行两个相同日期）。
- 无日期计划不再挂「· 截止」标签（自相矛盾）。

### F 组 · 块组装（3 张）

<a id="fn-renderpersona"></a>

### `renderPersona` — L10271
- 从基础分区 + 当前身份的 overlay 渲染人设卡，某区空就跳过，全空返回空串。

<a id="fn-renderprotocol"></a>

### `renderProtocol` — L10428
- 常量协议文本（中/英）：记忆块是回忆不是输入、当前对话优先、「可能过时/待确认」怎么用、三工具分工、偏好区只在相关时适用、计划区追问的规矩（一轮最多问一次、别替他答、沉默≠办成）、不逐字引用、不向他人泄露。
- 每次都进块，是「模型怎么用记忆」的唯一说明书。

<a id="fn-rendermemoryblock"></a>

### `renderMemoryBlock` — L10290
- **渲染主入口**：在 `budgetTokens`/`hardCapTokens` 下按固定顺序组装各区。
- 顺序与 cap（都写在注释里的实测）：偏好区（floor 140，每轮都用）→ 计划区 → 今天到期 → 事实区（`factualShare`）→ 事件区 → 印象 → 日记（各自 floor）→ 叙事 → drill 原文片段。
- 关键：① `appendSection` 的 cap 是**绝对位置**不是分区预算（曾传相对值，事实区一超就把所有主观区静默丢掉）；② 计划整区离开事实区（否则第 4 条计划会以事实身份重新出现，上限形同虚设）；③ 通过事实通道来的 preference 仍进偏好区（规则路径没人写 preferences 表，曾导致偏好区永远空——调 `residentPreferences` 3→5 在 714 上 130→130 一格没动）；④ 原话到期区直接印原文不改写，截 120 字；⑤ 最后按 `hard` 兜底裁剪。

## 几张卡合起来实现什么

`anchorRelativeTime/eventDayKey/latestDue` 把「他说的话」锚到日历 → 农历/节气十函数 + `festiveDue` 让节日、农历生日、节气这类日子也能算准（公布表而非 Intl） → `factLine/planLine/dueLabel/withTone` 把每条记录印成一行带出处与行动提示的文本 → `renderMemoryBlock` 按固定顺序与绝对 cap 组装成块 → `renderProtocol/renderPersona` 补上用法说明与人设卡。

一句话：**把召回的分组结果，在严格 token 预算内印成「模型能读懂、带出处、带行动入口」的记忆块，并把口语里的相对时间锚到确切日期。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 记忆行里的「明天」还是明天，没补日期 | `anchorRelativeTime` 的 `RELATIVE_DAY_RULES` / `but` 排除 | 只补说的准的词；「后天免疫」「明天出版社」故意不补 |
| 事件日全错一天 | `lunarTable` 的正午喂值、`LUNAR_MONTH_STARTS` 表 | ICU 农历月界差一天；表是公布值，别手改，扩年份跑 fetch 脚本 |
| 春节/除夕/元宵算错 | `festivalAt` 的春节族分支、`nextLunar(1,1)` | 除夕按「春节前一天」不是腊月三十；29 天的腊月会差三年 |
| 「小满」被当成节气冒出到期 | `SOLAR_TERM_WEAK` / `TERM_DAY_MARK_STRICT` | 歧义词只在「那天/当天」语境认；「小雪这天真冷」不是节气 |
| 到期区某行消失 | `latestDue` 的「取最晚」/festive 只在解不出时用 | 「明天就是中秋」被推到中秋那天的回归曾让块 135→132 |
| 主观区（印象/日记）整片没了 | `renderMemoryBlock` 的 `appendSection` cap | cap 是绝对位置；传相对值会让事实区一超就把后面全切掉 |
| 偏好区永远是空的 | `renderMemoryBlock` 的 `earlyPreferences` 分支、`recall` 的主观区 | 规则路径把偏好写成 kind=preference 的 fact；不导流到偏好区就永远空 |
| 计划区第 4 条又出现在事实里 | `renderMemoryBlock` 的 `planIds` 过滤 | 计划要整区离开事实队列，否则 maxPlans 不管用 |
| 一行计划两个入口让模型犯迷糊 | `planLine` 的 pending/ask/early 三分支互斥 | pending 非空必须同时关 ask 和 early |
| 块 token 超了 | `renderMemoryBlock` 末尾的 hard 裁剪、`appendSection` 的 used 累计 | 分区 cap 加起来不等于总预算；最后还有一次硬裁 |

## 已知边界 / 不碰的地方

- 三张数据表（`SPRING_FESTIVAL`/`LUNAR_MONTH_STARTS`/`SOLAR_TERMS`）是**公布值数据不是代码**，扩年份用 `.github/scripts/fetch-*.mjs`，别手改（§101）。
- 相对时间「原文不改、只渲染时补」是本区与全产品的契约；改原文会污染摘要与引用核验。
- `renderProtocol` 每次都进块，是 token 成本的一部分；改这里的字句会影响 2.2 的 token 总量（基线 148,545），要重测。
- **覆盖率的锅不在本区**：想提升「证据原文进提示词」（中位 1%，§125.2）别改这里的排版/cap/分区顺序。§124–§126 已量完：加席位八档 ΔS 全负、10 条全展开字符 +114% 中位才到 2%、少而精 5 条 −31 题。真正的杠杆在抽取侧（摘要保留字面，判据 §124.7）和行为侧（`memory_expand`），两条都要 key/真模型。本区只负责把召回结果在预算内印清楚。
