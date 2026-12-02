<a id="region-text"></a>

# src/engine/text.ts — 分词、闸门判据、查询扩展、规则分类

> 源码：`lib/index.js` L1964–3336（1373 行）· 42 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

全仓库最大的**纯函数工具箱**，被所有上层反复调用。四件事：

1. **CJK 二元组分词**：SQLite 的 `unicode61` 把整串汉字当一个 token，所以这里把中文切成相邻二字二元组（`indexText`），查询也用同一套（`compileMatch`），从而不需要词典/模型/网络就有子串召回。§126 踩过的「第 4 列忘了过 `indexText`」就在这里。
2. **覆盖闸门的旁路判据**：一个「问句与候选的共享比例」闸门太粗（分母是整句问句，长问句永远过不了），这里提供五条独立旁路——别名（`aliasHit`）、规矩句实词（`overlapHit`）、稀有专名（`rareTokenHit`）、共享 N 个实词（`solidHit`）、DF 比例换算（`dfCeiling`）。
3. **查询扩展与重排**：身份/称呼问法的字符串补充（`identitySay` / `addressSay`）、原话候选按内容词重排（`rankQuoteRows`）、话题短语提取（`topicPhrase`）。
4. **规则路径的分类判据 + 存储准备**：没有模型时靠一组正则决定「哪句话值得留」（`looksWorthKeeping`）、是否界线/偏好/指令；以及脱敏（`redactSecrets`）与截断（`storeText`）。

这一区的常量表（`GENERIC_ALIASES` / `THIN_CHARS` / `SITUATION_MARK` / `RARE_DF` / `TOPIC_CAP` / 各种 `*_MARKERS`）都是**多轮实测收紧的结果**，注释密度极高，改之前先读注释和 design.md 对应 §。

## 小功能卡（42 张，按 7 组）

### 组 A · 分词与相似度（10 张）

<a id="fn-squeeze"></a>

### `squeeze` — L1981
- 折叠连续空白为单个空格并 trim，不动内容。`cleanAliases` / `sentences` 的前置清理。

<a id="fn-tokensof"></a>

### `tokensOf` — L2090
- **分词核心**：CJK 连续串切相邻二元组（单字串保留单字）、拉丁串转小写整词、数字串原样。保留重复（FTS 要词频）。
- `CJK_RUN` / `LATIN_RUN` / `DIGIT_RUN`（L1977–1979）是三条正则。`unicode61` 不分中文，全靠这里。

<a id="fn-indextext"></a>

### `indexText` — L2102
- `tokensOf(text).join(" ")`，FTS5 的索引文本。**§126 的坑**：`events.body` 第一版直接塞原文导致零效果，就是因为漏了这一层。

<a id="fn-l0tokensof"></a>

### `l0TokensOf` — L2150
- 单条 l0 的 token 列。超过 `L0_TOKENISE_LIMIT`（8e3）返回空串——因为 `l0.tokens` 从无读取方，长消息存它只是 1.6 倍拷贝 + 一次白做的分词。

<a id="fn-tokenset"></a>

### `tokenSet` — L2154
- `new Set(tokensOf(text))`，去重词集，供 Jaccard / containment 用。

<a id="fn-jaccard"></a>

### `jaccard` — L2163
- 两段文本词集的 Jaccard：`|A∩B| / |A∪B|`，任一方空返回 0。`segment.ts` 的话题连贯度用它。

<a id="fn-estimatetokens"></a>

### `estimateTokens` — L2948
- 预算用的近似 token 数：CJK 每字 0.65、拉丁每 4 字符 1、其余 0.25，向上取整。注释说刻意偏宽松。

<a id="fn-clip"></a>

### `clip` — L2958
- 超长截断到 `maxChars`，加省略号；未超原样返回。`lostSentence` / 预览用它。

<a id="fn-sentences"></a>

### `sentences` — L3331
- 按 `。！？!?；;` 和「句点 + 空格 + 大写或汉字」切句，不在小数/缩写处断。空结果回退整段。规则抽取逐句判定时用它。

<a id="fn-normalizetags"></a>

### `normalizeTags` — L3322
- 标签归一化：trim、转小写、空白换 `-`、去重、空格连接。写库前统一形态。

### 组 B · 别名（3 张）

<a id="fn-cleanaliases"></a>

### `cleanAliases` — L2063
- 从模型写的「用户可能怎么搜」里挑有用的别名：去标点、限长（含汉字 ≤6、否则 ≤12）、挡 `GENERIC_ALIASES`（工作/心情/怎么样 等无对象词）、挡纯数字、挡 `containsSecret`、去重，最多 `limit` 个。
- 挡泛词是**防磁铁**：「工作」挂在一条事实上，会让每个提到工作的问题都命中它（§60/87.3 对象词同义是磁铁）。

<a id="fn-aliascolumn"></a>

### `aliasColumn` — L2081
- `cleanAliases(...).join(" ")`，写成索引列的形式。

<a id="fn-aliasdhit"></a>

### `aliasHit` — L2245
- **闸门旁路一**：别名命中直接放行，不参与按问句长度归一化的比例。
- 关键修正（§65）：**先按整词比**再退二元组。旧实现把别名切成二元组逐字过虚词表，导致「天阴」因含「天」被判虚，三行关于阴天听歌的事实全被 0.083 的覆盖率丢掉。整词里只要有一个非虚字就算命中；「我的/还是」这类纯虚词仍不算。

### 组 C · 引述、摘抄校验、存储准备（8 张）

<a id="fn-eventtext"></a>

### `eventText` — L2123
- 事件的单行展示 `title：summary`。规则路径把同一句填进两列，会印成两句一样——这里去重：`title === summary` 或 `summary.startsWith(title)` 时只返回 `summary`。搜索、块、`memory_expand` 三处共用，去重放在这里而不是三个渲染点，避免漂移。

<a id="fn-quotekey"></a>

### `quoteKey` — L2181
- 摘抄比较形态：转小写、去所有空白/标点/符号。让「我不吃香菜，闻着难受」和「我不吃香菜 闻着难受」算同一句。

<a id="fn-quotematches"></a>

### `quoteMatches` — L2201
- **抽取摘抄的校验和**：模型报的 quote 是不是真来自它声称的段。按 `…` / `...` 切片，每片 ≥4 字且都要出现在原文里。
- 三种结果要分清：`true` 找到 / `false` 没找到（fact 可能是编的）/ `null` 没有可用摘抄。**`null` 绝不能当失败**（规则路径每条 fact 都没有 quote）。

<a id="fn-containment"></a>

### `containment` — L2209
- `needle` 的词有多少比例出现在 `haystack`，[0,1]。`insertEvent` 判断「摘要保留了多少原话字面」用它（§126 分层判据）。

<a id="fn-lostsentence"></a>

### `lostSentence` — L2972
- 从原话里挑一句**摘要没写进去**的（§125）：按句切，算每句的 6 字窗有多少已在摘要里，取重叠最少的一句；全重叠返回 `null`。
- 用于 `eventQuote` 渲染（默认关），解决「M02 摘要只覆盖原话二元组 21.4%」但 title 又常是原话首句、直接贴会重复的问题。

<a id="fn-storetext"></a>

### `storeText` — L3008
- l0 落库前的截断：`maxChars>0` 且超长时截尾 + `TRUNCATION_NOTE`（「已截断：原消息 N 字，仅保留前 M 字…」）。**不做静默截断**，否则模型会把半段日志/代码当完整读。

<a id="fn-redactsecrets"></a>

### `redactSecrets` — L3057
- 按 `SECRET_PATTERNS`（9 条：私钥、`sk-/rk-/pk-`、GitHub token、AKIA、Bearer、password/secret/token 赋值、手机号、身份证、银行卡）把凭证形态的内容替换成 `[redacted ...]`。**任何内容写盘前都要过这一层**。

<a id="fn-containssecret"></a>

### `containsSecret` — L3063
- 同 9 条正则的「是否命中」判断，每次先重置 `lastIndex`（因为 pattern 带 `g` 标志）。`cleanAliases` 用它挡住别名里的凭证。

### 组 D · 稀有词与覆盖闸门旁路（8 张）

<a id="fn-isthintoken"></a>

### `isThinToken` — L2654
- 判断一个二元组算不算「虚」。数字/拉丁一律算内容；**「我爸」「我妈」也算内容**（代词 + 一个实字是唯一锚点，如「我爸久坐」对「腰不好垫枕头」，一个实词都不共享，只靠「我爸」连起来）；其余含 `THIN_CHARS`（怎么/的了/我你他/年月日…）任一字符即算虚。
- `THIN_CHARS`（L2494）取保守一边：宁可连「我妈」一起丢，也不把「送的/说的」当内容。

<a id="fn-solidtoken"></a>

### `solidToken` — L2504
- 与 `isThinToken` 互补的**整词判据**：`[...token].some(char => !THIN_CHARS.has(char))`——整词里有一个实字就算实。
- 「盘点」含「点」被 `isThinToken` 判薄，但整词有一个实字；`aliasHit` / `overlapHit` / `rareTokenHit` / `solidHit` 都改用这一套，判据是「这个词虚不虚」不是「含不含虚字」。

<a id="fn-dfceiling"></a>

### `dfCeiling` — L2329
- 把「在 780 行语料上标定的 DF 上限」按当前库行数等比换算：`max(base, round(rows*base/780))`，查不动（`countL0` 抛错）退回 `base`。
- `RARE_DF = 3`、`RARE_L0_REF = 780`（L2314–2316）：3/780=0.38% 才是「稀有」的本意；换到 2.1 的 6000 行，同一个 3 变成 0.05%，严八倍（定律 8）。
- 下限 `max(base,...)` 差点被撤掉——实测 714 是 0 好 3 坏（§90），装回来了：语料变小到基准几分之一内时不动。

<a id="fn-rarelimit"></a>

### `rareLimit` — L2359
- `dfCeiling(store, identityId, RARE_DF)`，这个库的「稀有 = 几次提及」。

<a id="fn-overlaphit"></a>

### `overlapHit` — L2362
- **闸门旁路二（只给规矩句）**：共享 ≥2 个实词直接放行；只共享 1 个实词时查它的 DF，≤`rareLimit` 才算。DF>0 才认（`df===0` 是「看不见」不是「稀有」，定律 8）。
- 只给同时含 `RULE_MARK` + `SITUATION_MARK` 的行。无条件放行时 714 工具面 660→649（+6/−17，§65.5），因为普通事实的答案常在别处，多一条只是多一个抢名额的。

<a id="fn-raretokenhit"></a>

### `rareTokenHit` — L2420
- **闸门旁路三**：与问句共享一个稀有实词（DF ≤ `rareLimit`）就算命中，但**只落 `tailRows` 追加档，不占正式名额**（§62 以来唯一不为零和的加行方式）。
- 专名（周哥、试读会）是这类题唯一锚点，按问句比例永远过不了 0.25。每个候选行查一次 `termDf`（v9 改用词表 O(logn)，原来要取回六行正文数频率）。

<a id="fn-solidhit"></a>

### `solidHit` — L2527
- **闸门旁路四**：共享的**内容词个数** ≥ `min`（配置 `solidOverlap`，默认 3，0 关闭），不除以问句长度。
- 2.1 上量过：79 道未命中题里 64 道（81%）库内有共享 ≥3 实词的候选却一条没进。
- 它就是 Elastic 的 minimum_should_match 组合格式 3&lt;75% 的本产品形态（§124.4）：子句少时要求全中、多时才按比例，正是「按来路给值」。默认值 3 旁边全是实测（714 搜索 463→478、2.1 111→120、变坏题 0），**不是拍脑袋写死**。

### 闸门能不能再优化：外部方案对照（2026-11-17 全网查）

先纠正一个印象：闸门不是「写好没动过」。`containment 0.25` / `solidOverlap 3` / `rareLimit DF` 三个值旁边都有逐题读数，`solidOverlap` 本身就是一次「把比例判据从分母里独立出来」的优化。三整节（§123–§126）量过七条改法全负。外部查到四条，逐条对照：

| 外部方案 | 对本产品能不能用 |
|---|---|
| 阈值按自己数据校准、按问题类型分档（Adaptive RAG / RAG threshold 实测文） | **已经在做**：§124.1 的 0.05/0.10/0.15/0.25/neg 五档曲线单调平行，过 0.25 的 70.6% 是答案；这是一条校准好的后验。分档没做，但 A/C/D 分桶（§124.2）已把「哪类题卡在哪门」分开量了 |
| Elastic 的 minimum_should_match 组合格式 3&lt;75% | **已落地**：就是 `solidHit`；文档原文给了动机「子句数变化大时百分比给出荒谬结果」，与本产品注释一致 |
| Lucene 7 删 coord factor（LUCENE-7369） | **反面确认别改形状**：coord 与本产品 `containment` 同形，但这里是**门控不是打分**，五档曲线证明它工作良好；Lucene 删它是因为 BM25 饱和已解决其动机，这里没有那个前提 |
| 绝对阈值不可靠 → 改用相对 gap / z-score / noise floor（多篇 embedding 文） | **不能直接套**：那条针对 cosine 分数（无绝对语义、跨模型漂移）。本产品 `containment` 是「问句二元组被覆盖的比例」，有明确语义、同语料稳定。若真要试，需先造出「本产品分数跨题不可比」的证据，否则是搬别人语料的病 |
| Adaptive-RAG（NAACL 2024，arXiv:2403.14403）：按问题复杂度路由到不检索/单步/多步 | **形态可借鉴，但本产品已按别的轴做了**：它用 60M–770M 分类器判简单/中等/复杂，分类器准确率只有 53–55%（离 oracle 差距大）；本产品的 A/C/D 四门分桶是**按证据卡在哪一门**分，不是按问句难度，且有确定答案，比它的学习式分类更贴本场景 |
| QPP / query performance prediction（ClusQPP 2025 等）：无监督预测「这题检索难不难」，难则换策略 | **与本产品目标相反**：QPP 是「判断这题检得好不好」，本产品的闸门是「这条候选是不是证据」。而且 QPP 用检索后分数分布，本产品基准是单趟、没有第二次检索可换。记下不追 |

结论：闸门这一层不是当前的杠杆。四批搜索（阈值校准 / minimum_should_match / 相对判据 / Adaptive-RAG + QPP）**没有一条推翻现状，大多数在印证**；唯一形态上没量过的是「按问题类型分档阈值」，但它要先判题型（Adaptive-RAG 自己承认分类器只有 53–55%），而 §124.2 已用确定答案证明 A/C 两桶无检索侧解法、D 桶的解法在写入侧——分档救不了根因。真杠杆见 [0.25 闸门旁的四门分桶](#fn-containment) 与 §124.7。

<a id="fn-topiclimit"></a>

### `topicLimit` — L2885
- `dfCeiling(store, identityId, TOPIC_CAP)`，`TOPIC_CAP = 6`（L2870）。话题锚点取问句里 DF 最小的二元组，**DF=0 的不算**（问句用了库里没有的说法，规则补不了），DF 超上限的也不算（「后来」到处都有）。

### 组 E · FTS 查询编译（3 张）

<a id="fn-rowtext"></a>

### `rowText` — L2449
- 一行的可搜文本 = 自身 `text` + 模型写的 aliases。所有「拿问句比一行」的地方都用它，让改写说法算同一批词。

<a id="fn-compilematch"></a>

### `compileMatch` — L2461
- 严格匹配编译成 FTS5 MATCH：每个 token 加引号（模型输的运算符按字面匹配）、token 间隐含 AND、最多 `limit`(24) 个。空返回 `undefined`。

<a id="fn-compileloosematch"></a>

### `compileLooseMatch` — L2475
- 同上但用 OR，可选 `contentOnly`（滤掉 `isThinToken`）。给偏好区用——严格 AND 下长问句几乎召回不到常驻偏好，这里一个二元组重合就是信号，bm25 仍把命中多的排前面。

### 组 F · 查询扩展与重排（5 张）

<a id="fn-identitysay"></a>

### `identitySay` — L2613
- 「我这个人是谁」类问法的补充短语：按 `IDENTITY_SAY`（L2558，属性→库里说法）匹配，返回空格连接的补充词。
- **职业属性故意不收**：三轮实测都负（职业题要的那句话里通常没有职业词，「我大学读的是土木工程」），全收只会把无关行抬上来。名字/年龄共用一组（规则路径原话一句话里两样都有，拆开两头够不着）。

<a id="fn-addresssay"></a>

### `addressSay` — L2637
- 称呼改动问法补「别叫 只叫 以后别叫」。**只认「改口/改叫/改成什么」**，不收「叫我什么/称呼」（问现状的，原话本就有「叫」字，字面通道够得着；挂上反而挤掉真答案，714 上 +1/−4）。只在派生层空手时挂。

<a id="fn-rankquoterows"></a>

### `rankQuoteRows` — L2681
- 原话候选**按内容词命中数重排**（只重排不过滤）：bm25 的长度归一化让答案句（更长）排在约定句后面，这里按 `strong`（问句去掉虚词和 `QUOTE_FRAME` 的词）命中数降序调整。
- `aux`（`identitySay`/`addressSay` 的补充短语）单列**「命中即领先」**一档（`led`），因为召回按 A∪B 拿、排序若还按 A 排，B 拿回来的等于白拿。

<a id="fn-topicphrase"></a>

### `topicPhrase` — L2749
- 从「上次聊**灯箱**时」「接着编**夜摊**那段」里抽话题名：只认 `聊/说/讲/编/关于` + 2–6 字 + `时/的/那/这/，` 右边界。抓不到返回 `null`，退回到按 DF 挑（`topicAnchor`）。

<a id="fn-widenturn"></a>

### `widenTurn` — L2913
- 把命中的一轮扩成一小段对话：按 `QUOTE_FRAGMENT`（L2936：≤3 轮 / ≤500 字 / 间隔 ≤10 分钟）向前后扩，只看时间和篇幅不看词——「想起来我爸」和「腰不好垫枕头」零词面交集，只能靠相邻轮连起来。

### 组 G · 规则路径分类判据（4 张）

<a id="fn-looksboundary"></a>

### `looksBoundary` — L3174
- 判断「这个人划的别提某事的界线」：先剔除成对引号里的引语（否则小说里每句「别问」都成界线），再逐条跑 `BOUNDARY_MARKERS`。
- 表覆盖：你/您 + 莫/别 + 提/问/说、莫/别主动、先别、也/就别、「都别记/录/存」（记账侧界线）、「别在她面前提」（中间夹「在谁面前」）。每条都是实测补的（方言「莫」、P17 卷宗保密、P14 礼物惊喜）。

<a id="fn-looksinstructional"></a>

### `looksInstructional` — L3184
- 行为指令/长期规矩 = `looksBoundary` 或命中 `INSTRUCTION_MARKERS`（记住/别忘/以后都/每次/不许/务必/一定要 + 英文 always/never/remember to…）。命中进偏好区而非普通召回。

<a id="fn-lookspreference"></a>

### `looksPreference` — L3222
- 稳定偏好/画像：`PREFERENCE_MARKERS`（我最喜欢/生日/名字/住…）+ 饮食限制 `DIET_MARKERS`（不吃/忌口/过敏…）。
- 饮食限制要排除「当天一次性」：`SAME_DAY_BEFORE` 看标记前是否紧邻「今天/昨晚/这顿」——「今天不吃早饭」不算长期口味，「我下个月不吃辣」仍算。

<a id="fn-looksworthkeeping"></a>

### `looksWorthKeeping` — L3317
- **规则路径的总闸**：一句用户的话值不值得落一行。= `looksPreference` 或 `looksInstructional` 或命中五组 marker 之一：`PROFILE_MARKERS`（我叫/我住/生日）、`EXPERIENCE_MARKERS`（我今天做了/遇到/把…改完了，含无主语的「今天把迁移脚本改完了」）、`FACT_MARKERS`（改成/设为/名叫/确立为/转为/被撤销）、`TEMPORAL_MARKERS`（明天/下周/打算）、`REMINDER_MARKERS`（记住/提醒我）。
- 注释点明它原来只是 `extractWithRules` 里一个 240 字 `if`，抽出成一处才让「放宽判据」变成可见的编辑。

## 几张卡合起来实现什么

组 A 把中文变成可检索的词；组 C 保证写进去的东西不带凭证、不被静默截断、摘抄能校验；组 D+E 是**召回闸门的全部旁路**——一个粗糙的比例判据配五条「什么算硬证据」的独立通道；组 B+F 是**同一判据的查询侧**（用户换个说法也找得到）；组 G 是**没有模型时的抽取判据**。

一句话：**它定义了系统「什么叫两个词是一回事」「什么叫这条值得记」「什么叫命中得够硬」——这些判据比排序权重更决定召回。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 中文查询一个字都搜不到 | `tokensOf` / `indexText` 是否被绕过 | FTS 里必须是二元组；§126 第 4 列忘过 `indexText` 就是整路失效 |
| 长问句永远召回不到 | `solidHit` / `compileLooseMatch` / `overlapHit` | 0.25 比例判据的分母是整句问句，这三条旁路各修一块 |
| 一条事实变成「磁铁」命中所有问题 | `cleanAliases` 的 `GENERIC_ALIASES` / `aliasHit` 的整词判 | 泛词别名会让每行都算命中；「天阴」被拆成虚二元组则是另一个方向的 bug |
| 专名（周哥/试读会）题找不到 | `rareTokenHit` 的 `termDf` 与 `dfCeiling` | 稀有判据按库大小换算；DF=0 是「看不见」不是「稀有」 |
| 跨库换语料后判据松紧全变 | `dfCeiling` 的 `max(base, round(rows*base/780))` | `RARE_DF=3`/`TOPIC_CAP=6` 是按 714 的 780 行标定的绝对值 |
| 规则路径一条事实都抽不出 | `looksWorthKeeping` 的五组 marker | 它是总闸；某一类句式没写进 marker 就是「没有行」不是「排得低」 |
| 界线/偏好漏抽或误抽 | `looksBoundary` 的 `BOUNDARY_MARKERS` / `looksPreference` 的 `SAME_DAY_BEFORE` | 表是逐题收紧的；扩表前先看 design.md 里那道题的实测 |
| 模型写的引述被当成幻觉 | `quoteMatches` 的 null 处理 | `null`（无摘抄）不能计为失败，否则规则路径每条 fact 都成幻觉 |

## 已知边界 / 不碰的地方

- 本区**纯函数、无 SQL**（`dfCeiling` / `rareTokenHit` / `overlapHit` 通过传入的 `store` 调 `countL0` / `termDf`，自己不碰库）。可用固定 store mock 单测。
- 常量表都是实测产物：`GENERIC_ALIASES` / `THIN_CHARS` / `RARE_DF` / `TOPIC_CAP` / `SITUATION_MARK` / `DIET_MARKERS` 等，改一个字可能翻掉几道题——先跑四套读数。
- `THIN_CHARS` / `isThinToken` 与 `solidToken` 是**两套并存的判据**（前者按单字交集、后者按整词），不是重复；注释反复说明为什么要两套。
- 分类 marker 表按「宁可少收不误收」设计的多，扩表要配探针，别凭直觉加词。
