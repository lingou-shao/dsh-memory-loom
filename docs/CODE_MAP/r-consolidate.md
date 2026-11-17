<a id="region-consolidate"></a>

# src/engine/consolidate.ts — 整合：抽取 → 判定 → 落库

> 源码：`lib/index.js` L6146–8404（2259 行）· 52 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

整个写入链路的**总控与执行体**。上游 `segment.ts` 切好的段，在这里被抽成原子事实、与库里已有事实判定关系（重复/更新/矛盾/无关）、落到事实表与事件表，并附带降级/超时/审计。

两条抽取路径：**规则路径**（`extractWithRules`，无模型或模型失败时）和**模型路径**（`extractWithModel` / `extractBatchWithModel`）。判定同理（`judgeWithRules` / `judgeWithModel`）。模型路径有三道机械保险：JSONL 一行一段（截断只丢尾部）、对账段号（漏答的单段重试）、未知段号丢弃不猜。

这是全仓库最重的一块，也是坑最多的一块：T05（到点收尾）、§104 改口锚、§99 到期分句、§112 批量对账都落在这里。

## 小功能卡（52 张，按 9 组）

### A 组 · 模型回复的容错解析（8 张）

<a id="fn-withtimeout"></a>

### `withTimeout` — L6148
- 给模型调用套硬超时，并把外层 `deps.signal` 的取消透传进去。`finally` 里清 timer、摘监听。
- 所有模型调用（`extractWithModel`/`extractBatchWithModel`/`judgeWithModel`/`reviseNarrative`）都经它；超时抛错被各自的 `catch` 吞成 `undefined` → 回落规则路径。

<a id="fn-parsejsonreply"></a>

### `parseJsonReply` — L6161
- 从模型回复里取**第一个** JSON 对象：先认 ```json 围栏，再取首 `{` 到末 `}`；只要对象、不要数组。
- 失败返回 `undefined`，调用方据此降级。它取「最外层一对括号」而非逐个扫描——批量回复走 `parseJsonLines`，不走这里。

<a id="fn-asnumber"></a>

### `asNumber` — L6173
- 数字且有限才返回，否则取 fallback。解析模型字段的守卫。

<a id="fn-parseoneobject"></a>

### `parseOneObject` — L6181
- `JSON.parse` 一行，且必须是非数组对象。`parseJsonLines` 的逐行原子。

<a id="fn-jsonobjectsin"></a>

### `jsonObjectsIn` — L6199
- 手写括号配平扫描（含字符串/转义态），取出一行里所有顶层 `{…}`。
- **不用正则**的理由写在注释里：字符串值里出现 `}` 会让正则提前截断，而这条事实的 quote 常含引号。

<a id="fn-parsejsonlines"></a>

### `parseJsonLines` — L6250
- 批量回复解析：一行一段；一行解析失败时用 `jsonObjectsIn` 再捞（模型把两段写一行、或对象外带解释）。
- 设计要点：**JSONL 而非数组**——被 `maxTokens` 截断时只丢尾部，数组则整个失效。按行捞而不是全回复扫，避免坏行吞掉相邻行的边界。

<a id="fn-asstring"></a>

### `asString` — L6267
- 非字符串一律 `""`。字段守卫。

<a id="fn-parsekind"></a>

### `parseKind` — L6277
- kind 归一：模型/外部给了 `KIND_SET` 里的合法值就用；否则按文本猜——`looksInstructional` → instruction，`looksPreference` → preference，含明天/下周/打算/will/going to → plan，其余 fact。
- 整合路径与导入路径（`intakeKindOf` 兜底）共用，分类口径不能分成两份。

### B 组 · 提示词构造（6 张）

<a id="fn-extractrules"></a>

### `extractRules` — L6363
- 抽取提示的**规则块**，单段与批量共用同一份（`plural` 只改代词与两处量词，避免两份 2000 字漂移）。
- 关键规则：事实自包含、抽「关于人」+「具体事」两类、不复述寒暄、instruction/plan 的 kind、`ttl` 原样抄时间短语不换算、每条带 `quote`（逐字、不改主语）、`subject/attr/value` 槽三元组只收显式「对象·属性=值」句式。
- **别名要写「下次会用什么话问」而非同义名**——注释里记了实测：11 个别名零个带疑问词，模型爱写「健康检查」而用户会打「身体怎么样」。这条是定律 3（同义只在索引期收情景词）的来源。

<a id="fn-aliasshape"></a>

### `aliasShape` — L6402
- 按 `aliasCount` 决定输出形状里是否含 `aliases` 字段；关别名时连字段都不给模型，省 token 也省它编。

<a id="fn-extractshape"></a>

### `extractShape` — L6411
- 单段抽取的 JSON 输出骨架串，把 `aliasShape` 填进去。字段：title/summary/emotion/impression/diary/facts。

<a id="fn-extractprompt"></a>

### `extractPrompt` — L6414
- 单段提示词：头部 + `extractRules(plural=false)` + `extractShape` + `clip(text, 6000)` 的对话。

<a id="fn-extractbatchprompt"></a>

### `extractBatchPrompt` — L6449
- 批量提示词：每段包在 `<S1>…</S1>` 里，输出要求「正好 N 行、一行一段、每行带 seg 编号」。
- 段号由**提示词写死**，不让模型自己编号（模型会跳号，跳号 = 事实归错段，且对账看不出来）。
- 输出契约在末尾**重申一次**——注释指向 lost-in-the-middle 类写法：开头写的指令离生成点几千字，会被中间内容冲淡。

<a id="fn-judgeprompt"></a>

### `judgePrompt` — L6474
- 判定提示词：逐候选列出相邻记忆（Top-5），让模型给四种关系 + salience + 补漏的 ttl。输出 `{"results":[...]}`。

### C 组 · 原文到单元的整形（4 张）

<a id="fn-toturnunits"></a>

### `toTurnUnits` — L6285
- 把 l0 行按 `turn` 聚成单元：每轮的用户话 + 助手话拼成一段文本，附 `readEmotion`/`detectDomain` 的情绪与领域。
- **只收有用户话的轮**（`bucket.user.length===0` 丢弃），`id/lastId/createdAt` 取区间边界。这是 `consolidateSession` 的第一步。

<a id="fn-stripopener"></a>

### `stripOpener` — L6504
- 去掉口语开场词（那么/但是/对了/其实…）和残留的「用户：」前缀。标题/摘要的清洗前置。

<a id="fn-episodetitle"></a>

### `episodeTitle` — L6531
- 取**第一句够长（≥6 字）**的用户句作标题，截到 `EVENT_TITLE_MAX=32`。
- 注释记了两次失败：抬到 40 字让 714 块内 132→131（挤掉一条事件）；截在分句边界让 `P20-CASE-009` 丢掉「谁来了」那半句。两版都撤回，**按字数硬切**。

<a id="fn-episodesummary"></a>

### `episodeSummary` — L6554
- 首句 + 最长句拼成摘要，截 200 字。
- 注释记了「按含具体值挑第二句」的失败：技术文本命中 82.6% 但检索 20.3%→8.7%，叙事里数字句是「三天后」而情节点是最长句——只对一种文体成立的规则不是规则。

### D 组 · 槽位与称谓（11 张）

<a id="fn-selfslotattrs"></a>

### `selfSlotAttrs` — L6686
- 问句含第一人称（我/咱/俺）时，返回它问的自身属性（城市/名称/专业/视力/职业）。写侧规则表 `SELF_SLOT_RULES` ↔ 读侧问法表 `SELF_ASK` 的**桥**。

<a id="fn-kinsubjectsof"></a>

### `kinSubjectsOf` — L6733
- 句子点到哪些称谓主语（`KIN_GROUPS` 六种 + `KIN_PLURAL` 集合式如「爸妈」→ 父亲+母亲）。只做主语坐标，不进召回表达式。
- 注释记了 §58：当别名挂进召回两边不增（146→146）；实体解析（Zep/Graphiti）是把叫法并到节点，这里就是节点名。

<a id="fn-kinslotattrs"></a>

### `kinSlotAttrs` — L6780
- 问句点了人 + 问到属性（目前只职业）时返回属性名；与 `selfSlotAttrs` 同桥，主语换成称谓。

<a id="fn-kinslotof"></a>

### `kinSlotOf` — L6797
- 一句第三人称话 → (亲属, 属性, 值) 槽。主语来自句子点名或近 4 句内的锚 + 「她/他」；取值只收 `KIN_SLOT_RULES` 的职业三形。
- 只做职业的理由：谓词失配（「退休前干什么」vs「从理货员退下来」）零二元组交集，别名解不了，槽能。

<a id="fn-slotfield"></a>

### `slotField` — L6872
- 清洗槽位的一个字段：去空白、限长、`allowPronoun=false` 时挡掉「用户/他/她」这类空主语。

<a id="fn-slotof"></a>

### `slotOf` — L6883
- 规则槽抽取主入口：先跑第一人称规则（锚句首、形状强），再跑 `SLOT_RULES`（改名/值变更/撤销/并存/移动五形）。
- 嵌套主语取最后一段（「A·B 的 B」归 B），所有格属性取最后一段。`SLOT_VERB` 里「首次确立为」排在「确立为」前，避免前缀残留。
- **值规则不锚句末**：语料写「依赖名调整为 lmdb，起因是容量评估」——带原因从句，锚 `$` 会全漏。

<a id="fn-slotfrommodel"></a>

### `slotFromModel` — L6937
- 模型给的 subject/attr 可用就用（它看了整段），否则回落 `slotOf(text)`。值允许数字。

<a id="fn-userturnsof"></a>

### `userTurnsOf` — L6967
- 从拼好的段文本里取**所有**用户轮（「用户：」行 + 其续行），用句号接起来；不是只取开头那一段。
- 注释里的实测：旧版只取首个「助手：」之前，P16 的 205 轮只留 40 条事实，第 83 轮「她30了…美式加双份奶」整段没进抽取。

<a id="fn-personalias"></a>

### `personAlias` — L7034
- 「她/他」句挂最近称谓作检索别名。三条件：有锚、锚在 4 句内、这句不含锚本身。
- 只收 `THIRD_PROFILE` 画像句（岁数/职业/吃喝/住），不收「她那人听了更烦」这类接话——实测接话挂锚会把真答案挤到第 4 位。

<a id="fn-topicanchor"></a>

### `topicAnchor` — L7048
- 段前翻最多 4 轮用户话，取最近出现的称谓作跨段锚。段是切开的，人称是连着的；规则路径靠它把「她」挂回「我姐」。

<a id="fn-conditionaliases"></a>

### `conditionAliases` — L7106
- 规矩句挂同组情景词的另一种说法（`CONDITION_GROUPS`：下雨/落雨/雨天/地湿…，阴天/天阴/阴起，半夜/夜里/深夜/熬夜）。**只写侧挂索引，一行候选都不加。**
- 注释记了三条实测教训：查询侧扩展三轮全负（§54.5）；对象词同义（咖啡/美式）净 −2（上下位会认错人）；「雨夜」净 +1/−1 因组别名双向扩散（§65.3）→ 只收情景词、不收对象词。

### E 组 · 规则抽取（2 张）

<a id="fn-extractwithrules"></a>

### `extractWithRules` — L7125
- 无模型/降级时的抽取主入口：逐分句过四道「值得留」入口——能读成槽（`kinSlotOf`/`slotOf`）、带锚的第三人称画像、规矩句（有条件词 + 情景词）、`looksWorthKeeping` 第一人称表。
- 规矩句在「以连接词开头且前句够短」时把前一分句接上（`carried`），对应 DAPR 式 decontextualization 的分句版。
- 去重 `jaccard > .6`；ttl 交给 `hasTemporal`；置信度 **`.8`（`STATED_CONFIDENCE`）**——曾写死 `.55` 导致 96.6% 的事实行被标「待确认」（§见注释，M01 385 条）。上限 10 条/段。

<a id="fn-hastemporal"></a>

### `hasTemporal` — L7263
- 用**同一个 `parseDue`** 判断有没有期限，不另写词表（两份表曾漂移：parseDue 学会「下个月五号」而 fallback 不知道）。排除 `每…` 的周期句。

### F 组 · 模型抽取与归一化（3 张）

<a id="fn-extractionfromjson"></a>

### `extractionFromJson` — L7284
- 模型 JSON → 统一抽取结构，逐字段校验（文本 4–240 字、去密钥、kind、ttl、置信度 0..1、quote、aliases、slot）。
- `requireQuote=true`（**仅批量**）时，丢掉 quote 缺失或不在原文里的事实——注释引 DAIR：批量会「编造而非弃答」（50%→60%→2.8%）。单段路径只记录 `quoteVerified` 不拦，因为四套读数钉住了现有行为。
- 标题/摘要空时回落句子版（模型曾给空标题导致一下午的块同名）。

<a id="fn-extractwithmodel"></a>

### `extractWithModel` — L7360
- 单段模型抽取：`extractPrompt` → `deps.llm`（`maxTokens:1200`）→ `parseJsonReply` → `extractionFromJson`。任何异常吞成 `undefined` → 回落规则。
- 1200 而非 900：每条事实多了 quote，同样 8 条多约三分之一输出；截断 = JSON 解析失败 = 整段静默降级。

<a id="fn-extractbatchwithmodel"></a>

### `extractBatchWithModel` — L7418
- 批量模型抽取：一次调用 N 段，`parseJsonLines` 后按 `seg` 对号入座，返回一个 `Map<index, extraction>`（缺号即缺项）。
- 三道机械保险写在注释里：一行一段（截断只丢尾）、对账段号（bigiron 实测 3031 prompt 丢 25 个 id，9.1%，回复全合法）、未知段号丢弃不猜。`recordUsage` 只记 1 次调用，这是批量的意义。

### G 组 · 判定（4 张）

<a id="fn-findneighbours"></a>

### `findNeighbours` — L7460
- 候选 → 库中 Top-5 邻居（`compileMatch` + `searchFacts`），再过 `jaccard ≥ .12`。Q24/Q25 定的 Top-5 宽松口径。

<a id="fn-judgewithrules"></a>

### `judgeWithRules` — L7474
- 规则判定：取 Jaccard 最大的邻居，否定词翻转或数字不同（≥.5）→ `contradicts`，≥.8 → `duplicate`，其余有邻居 → `update`，无 → `unrelated`。salience 取自身与段显著度的 `×.6` 之较大者。

<a id="fn-numbersof1"></a>

### `numbersOf$1` — L7513
- 取出文本里的阿拉伯数字串。`numbersIn` 是它的中文增强版（见 H 组），两者用途不同：这里给规则判定比数字。

<a id="fn-judgewithmodel"></a>

### `judgeWithModel` — L7517
- 模型判定：一次调用给所有候选定关系；某条没答就单条回落 `judgeWithRules`；非法 relation 归 `unrelated`。异常整体吞掉回落。

### H 组 · 改口、到期与冲突（7 张）

<a id="fn-correctionmarker"></a>

### `correctionMarker` — L7557
- 用户说「不对/记错了/我说的是/actually」——**用户纠正我们**：旧事实置 `disputed`（可能我们听错，用户也许仍认可）。

<a id="fn-numbersin"></a>

### `numbersIn` — L7582
- 阿拉伯数字 + 中文数字（`clockNumber`）都读成整数。`THIN_NUMERAL` 挡「一下/一样」里的单字「一」被当数量。
- 中阿要对等：「下个月十号」与「下个月10号」必须相等，否则改口找不到它纠正的那句。

<a id="fn-correctionflip"></a>

### `correctionFlip` — L7612
- **用户自我改口**时说出的旧值：「原来以为是下个月十号」（标记在后）或「十号记岔了」（标记在前）。必须有数字，否则返回 null——指不出目标的改口不许动手。
- 与 `correctionMarker` 分开：前者旧值可退休，后者只是 disputed。

<a id="fn-sharedbigrams"></a>

### `sharedBigrams` — L7623
- 两句共享的实词二元组数（长度 ≥2），用来挡「十号」这种只共享一个词的对。

<a id="fn-findrevisiontarget"></a>

### `findRevisionTarget` — L7650
- 自我改口时找要退休的旧行：拿 `correctionFlip` 说出的旧值去 `compileLooseMatch(flip,12)` 搜 Top-8，要求共享数字 + 至少 2 个二元组（或新句与旧行独立共享 ≥3）+ 不是候选自己。
- 三处实测钉死的细节：① 候选若只复述旧值（「原来以为是十号」本身被抽成事实）不当改口，否则 M01 `#181` 会 supersede `#28`；② 用 OR 不用 AND（「十号」vs「10号」）；③ 裸序数要第二意见，否则「十号记岔了」会退休「物业费每月十号交」。

<a id="fn-reconciledue"></a>

### `reconcileDue` — L7725
- 新期限与旧期限的四种关系：`fill`/`same`/`refine`（新区在旧区内）/`shift`（移走）。
- **`refine` 与 `shift` 都只写 `pendingDue` 待确认，不静默覆盖**——注释：悄悄改掉的截止日会以满置信度渲染在错的那天，且块里看不出那天曾有疑问。旧行只有 end 时用 `startOfLocalDay` 补区间。

<a id="fn-judgeagainst"></a>

### `judgeAgainst` — L7758
- 用槽坐标**覆写判定的一处**：若候选有 slot，且目标 subject/attr 不符则改查 `slotHead`；若值变了且不是同一 l0（重放）则把关系强制升为 `contradicts`。
- 注释记了 853 条属性句的实测：判官对「依赖名是 lmdb→badger」只差一个词，会说 `update` 从而覆盖，链表因此短。整合路径与 `memory_write` **共用**此函数，链不能只在有模型时才成立。

### I 组 · 落库（1 张）

<a id="fn-applycandidate"></a>

### `applyCandidate` — L7777
- 一条已判定的候选落到库里，是全链路的**写口**：
  - instruction / `looksInstructional` → `insertPreference` 常驻区；
  - `duplicate` → 并来源、`boostedStability`、可能写 `pendingDue`；
  - `update` → `updateFactText` + 来源/稳定度；
  - `contradicts` → 新建行 + `addEdge(SUPERSEDES)`，旧行按「用户纠正我们」（`input.correction`）置 `disputed`/加 `CONTRADICTS` 或置 `superseded`；
  - 新建 → `insertFact`，`sourceIds:[l0From,l0To]`（`§` 里事实行的 `⟨L…⟩` 锚就取这里），`quote`/`quoteVerified` 记录但不强制。
- **期限只给 plan**：「今天把车卖了」是已完成的事实，挂今天窗口会导致明天起渲染「已到期」、维护还因「守约」衰减它。其余 ttl 只留 evidence。

### J 组 · 收尾、降级与叙事（5 张）

<a id="fn-seedimpression"></a>

### `seedImpression` — L7956
- 模型没给 impression 且库里没有时，取前 3 条偏好/关系拼一句 `.35` 置信度的印象，别让印象区一直空着。

<a id="fn-narrativeevidence"></a>

### `narrativeEvidence` — L7964
- 事件表计数，作自我叙事的「证据量」。

<a id="fn-worsereason"></a>

### `worseReason` — L8000
- 一段可能同时降级两次（抽取 + 判定），只记最重的那个（budget > model > judge），否则 1 段被报成 2 段。

<a id="fn-dailybudgetspent"></a>

### `dailyBudgetSpent` — L8018
- 读**与闸门同一个计数器**（`dailyCalls` vs `dailyLlmCalls`），不用自己的账，否则「插件以为没钱、闸门还放行」。读失败返回 false（诊断路径不许中断整合）。

<a id="fn-consolidatesession"></a>

### `consolidateSession` — L8034
- **整合总控**（本区主入口，`completeTurn`/`memory_settle` 调它）。流水线：`pendingL0` → `toTurnUnits` → `segmentTurns` → 逐段（预取批量 → 抽取 → 找邻居 → 判定 → 逐候选 `applyCandidate` → 插事件 → 印象/日记/叙事）→ 收尾标 l0 + audit。
- 预算与降级：`deadline = startedWall + maxRunSeconds*1e3`，到点 `break`；`degradeReasons` 分 budget/model/judge；`batchCalls/Segments/Missing` 让「批量开了但每批丢尾」可见。
- **T05 修复（2026-11-15）**：记 `processed`，收尾只标 `row.turn <= 最后一段.turnTo` 的行；有剩余时 `resetSessionCounters(..., deferred=true)` **不清零 token_count**，下一轮立刻补做；新增 `l0Deferred` 与 audit 的 `deferred`。修前 `break` 后仍标全部 pending、游标推到库尾 → 静默漏抽（探针 `loom-e2e/probe-deadline.mjs` 先红后绿）。
- 批量是**滑动窗口预取**而非全量预取：全量预取会把模型工作挪到 `deadline` 检查之前，跑超时还不省；`tried` 防止漏答段被重叠重发。

<a id="fn-revisenarrative"></a>

### `reviseNarrative` — L8371
- 从**证据重写**自我叙事（事实 24 条 + 事件标题 8 条 + 印象），**不把上一版喂回去**——注释引 arXiv 2603.17781：级联压缩第二次就把 95% 约束掉到 10%。代价是措辞会跳，但那是风格变化，漂移才是真相变化。

## 几张卡合起来实现什么

`toTurnUnits + segmentTurns`（上游）把原文变成段 → `extractRules`/`extractPrompt`/`extractWithRules`/`extractWithModel`/`extractBatchWithModel` 抽成候选事实（槽位组给它们「谁·什么属性」的坐标）→ `findNeighbours`/`judgeWithRules`/`judgeWithModel`/`judgeAgainst`/`findRevisionTarget`/`reconcileDue` 定关系 → `applyCandidate` 写库 → `consolidateSession` 串起全链路并账目化降级与超时。

一句话：**把一段对话变成「能被问回来、且知道谁改过什么」的长期事实，并在模型不可用时逐级降级而不是静默丢失。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 模型抽完事实变少、日志没错 | `extractionFromJson` 的 `requireQuote` / `parseJsonLines` | 批量丢 quote 或丢尾；两者都静默，`batchMissing` 是唯一可见处 |
| 一整段掉到规则路径 | `withTimeout` 的 ms、`parseJsonReply`、1200 token | 截断→解析失败→catch 吞掉；失败不报错是设计 |
| 段数变多但事实没变多 | `extractWithRules` 的 10 条上限、`seen` jaccard .6 | 上限是中段截断，不是全局 |
| 到点停下后剩下的段再也不抽 | `consolidateSession` 的收尾（`processed`/`cutoffTurn`/`deferred`） | T05 就是这里；改时必须保住 `l0Deferred` 与保留 token_count |
| 「待确认」标记刷屏 | `STATED_CONFIDENCE` vs `retrieval.unconfirmedBelow` | 曾写死 .55 全低于 .6；现在 .8 表示原话直陈 |
| 改口后新旧两条日期并存 | `findRevisionTarget` 三道守卫、`correctionFlip` | 中阿数字不等/共享二元组不足/候选只复述旧值，任一都会找不到目标 |
| 截止日被悄悄改掉 | `reconcileDue` | refine/shift 应写 `pendingDue` 不覆盖；若直接改了 expiresAt 是回归 |
| 槽位把别人的事挂到同一人 | `slotOf` 的 `SLOT_PRONOUN`、`personAlias` 的 `THIRD_PROFILE` | 空主语/接话句挂锚会伪装成相关；两处都是「宁可漏不可猜」 |
| 同一批数据两次跑读不一样 | `extractBatchWithModel` 的 `seg` 对账、`judgeWithModel` 的非确定性 | 模型路径本身不确定；对拍必须走规则路径或固定模型回复 |
| 审计里 degraded 与事实质量对不上 | `worseReason` / `degradeReasons` | 一段两次降级只记最重一次；看 `reasons` 而非 `degraded` 单 bit |

## 已知边界 / 不碰的地方

- 本区**是产品唯一的事实写口**：`memory_write` 复用 `judgeAgainst`/`applyCandidate` 的判据，改判定必须两边一起看。
- 模型回复的容错（`parseJsonLines`/`jsonObjectsIn`/`requireQuote`）背后都是量过的失败模式，不要「简化」成一次 `JSON.parse`。
- 注释里 「25 ids / 3031 prompts」「853 条属性句」「M01 #181 superseded #28」都是实测口径，改判据前先重跑对应探针，不要凭直觉放宽。
- `EVENT_TITLE_MAX=32`、`STATED_CONFIDENCE=.8`、批量 `requireQuote` 只开批量——这三处是「改过又撤回」的结论，见注释与 §118。
