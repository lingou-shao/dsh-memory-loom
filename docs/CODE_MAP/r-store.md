<a id="region-store"></a>

# src/engine/store.ts — MemoryStore：全部 SQL 与行映射（134 个符号）

> 源码：`lib/index.js` L3337–5354（2018 行）· 134 个符号（12 个模块级函数 + 1 个类 + 121 个方法）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

**整个产品的数据访问层**：一个 `MemoryStore` 类包住一个 SQLite 连接，所有 SQL 都在这里，上层（engine/tools）只调方法。注释明确写着「typed statements, no policy」——但它其实承载了大量口径（FTS 权重、df 缓存、到期写侧解析、body 索引），只是不做「该不该写」的决策。

结构上分三段：模块级 asXxx / xxxFrom 行映射函数 → `nameClosure`（改名并查集）→ `MemoryStore` 类。类里按表分族：meta / identities / sessions / l0 / facts / events / narrative / impression / diary / preferences / persona / claims / edges / jobs / audit / usage / traces。

两个性能主题贯穿全区：
- **FTS 必须做驱动表**：`searchFacts` / `searchEvents` 用 `CROSS JOIN` 钉住求值顺序，否则优化器在几千行后改成「按 identity 扫全表、每行跑 FTS」，单查询 1209ms → 3ms。
- **文档频率与计数走缓存/词表**：`dfGen` 只在 l0 写删时前进，`termDf` 读 `l0_vocab`（O(log n)，与库大小无关），`countL0` 按代缓存。

## 模块级函数（12 张）

<a id="fn-asstring1"></a>

### `asString$1` — L3338
- 类型守卫：非字符串回 fallback。SQLite 驱动可能返回 bigint/Buffer，所有行映射都经它。

<a id="fn-asnumber1"></a>

### `asNumber$1` — L3341
- number 原样、bigint 转 number、其余回 fallback。计数/时间戳统一入口。

<a id="fn-asnullablenumber"></a>

### `asNullableNumber` — L3344
- 同上但不给 fallback，返回 null（可空列如 expires_at / purge_at）。

<a id="fn-asboolean"></a>

### `asBoolean` — L3347
- `asNumber$1(value) !== 0`，把 SQLite 的 0/1 转布尔。

<a id="fn-parsejson"></a>

### `parseJson` — L3350
- `JSON.parse` + try/catch 回 fallback。evidence / source_ids / metadata / detail 全走它。

<a id="fn-identityfrom"></a>

### `identityFrom` — L3358
- identities 行 → 对象；metadata 是 JSON 字符串，解析成对象。

<a id="fn-sessionfrom"></a>

### `sessionFrom` — L3373
- sessions 行 → `{sessionId, identityId, timezone, ...turnCount, tokenCount, consolidatedThrough}`。

<a id="fn-l0from"></a>

### `l0From` — L3387
- l0 行 → 对象；`consolidated` 经 asBoolean，purgeAt/eventId 可空。

<a id="fn-factfrom"></a>

### `factFrom` — L3402
- facts 行 → 对象（40 个字段）。默认 base=.55 / stability=30 / stabilityMax=1500 / weight=1；`sourceIds`/`evidence` 解析 JSON；空 value 转 null。

<a id="fn-eventfrom"></a>

### `eventFrom` — L3442
- events 行 → 对象；`factIds` 初始空数组（由 `eventFactIds` 另取）；**不读 body**（body 只服务 FTS）。

<a id="fn-narrativefrom"></a>

### `narrativeFrom` — L3465
- narrative 行 → 对象，archived 经 asBoolean。

<a id="fn-nameclosure"></a>

### `nameClosure` — L3490
- 改名等价类的**传递闭包**：`attr='名称'` 的 `[from,to]` 对，用内存并查集（find 带 64 跳上限防环）算出「种子名字 + 所有别名」。
- 「舟子自第2章起改名周舟」——问周舟要够得着改名前的行，否则链像从第2章才开始。没有副表，只有一次小 SELECT。

## MemoryStore 类与基础（9 张）

<a id="fn-memorystore"></a>

### `MemoryStore` 类（含 constructor）— L3514 / L3539
- 只有一个字段 `db` + 五个缓存字段：`dfGen=0`、`dfCache`、`countCache`、`identitySpread`、`seenIdentities`、`vocabOk`。注释详述 v9 的性能问题：一次 search 问几十次「这个词几行」，原来是完整排序检索；现在读词表。
- 所有缓存按 `dfGen` 失效，`dfGen` 只在 l0 写删时前进——一次检索内部无写入，命中的就是当轮的。

<a id="fn-bumpl0"></a>

### `bumpL0` — L3543
- l0 变了：`dfGen++`，清 `countCache` 和 `dfCache`（整批丢，跨轮留着会无限长大）。`identitySpread` 只在**出现新身份**时才失效（每次 append 都失效会多一次 DISTINCT 扫描，正是本版要拆的开销）。

<a id="fn-getmeta"></a>

### `getMeta` — L3562
- 读 `meta` 一个键，没有返回 undefined。

<a id="fn-setmeta"></a>

### `setMeta` — L3567
- `INSERT ... ON CONFLICT DO UPDATE` 写一个键。

<a id="fn-close"></a>

### `close` — L3571
- `db.close()` try/catch。

<a id="fn-ensuremaster"></a>

### `ensureMaster` — L3577
- 没有 master 身份就建一个（role=master, status=active, metadata='{}'）。

<a id="fn-getidentity"></a>

### `getIdentity` — L3587
- 读一个身份。

<a id="fn-listidentities"></a>

### `listIdentities` — L3592
- 所有身份，最早在前。

<a id="fn-upsertidentity"></a>

### `upsertIdentity` — L3596
- 整行 upsert（含 metadata JSON 化），冲突时更新可变字段。

<a id="fn-touchidentity"></a>

### `touchIdentity` — L3608
- 只更新 `last_active_at` + `purge_at`。

<a id="fn-setidentityrole"></a>

### `setIdentityRole` — L3612
- 角色/状态/purge 时限一起改（降级 friend→visitor 用）。

## 会话（7 张）

<a id="fn-getsession"></a>

### `getSession` — L3616
- 读一个会话。

<a id="fn-upsertsession"></a>

### `upsertSession` — L3621
- 新建或改绑身份/时区。只在身份变了或时区不同才 UPDATE。

<a id="fn-touchsession"></a>

### `touchSession` — L3631
- 累加 token_count / turn_count（turnCompleted 时 +1）。整合触发器的计数在这里涨。

<a id="fn-noteroute"></a>

### `noteRoute` — L3638
- 记会话最近一次 provider/model。

<a id="fn-resetsessioncounters"></a>

### `resetSessionCounters` — L3648
- 整合成功后清 token_count / 推进 consolidated_through。`keepTokens=true` 时**不清 token_count**——跑满 `maxRunSeconds` 时未抽的行还 pending，留着计数让下一轮立刻折它们（T05 的后半截修复）。

<a id="fn-sessionsdue"></a>

### `sessionsDue` — L3652
- 有未整合 l0 且（token 达阈值 或 超过 idle 时长）的会话，最早活跃在前，最多 20 个。

<a id="fn-listsessions"></a>

### `listSessions` — L3663
- 所有会话，最近活跃在前（导出/维护用）。

## L0 原话层（17 张）

<a id="fn-appendl0"></a>

### `appendL0` — L3667
- 插入一行原话 `RETURNING id`，token 用 `l0TokensOf(text)` 预算好；随后 `rememberDue(id, input)` + `bumpL0`。

<a id="fn-rememberdue"></a>

### `rememberDue` — L3700
- **写侧解析到期窗口**（v8）。只处理 user 行；`latestDue` 两种模式（普通 / 节日）各算一遍，每条过 `usable`：窗口 > 1 天且非节日 → 丢；提前量 < 2 天 → 丢。命中就 upsert `l0_due`（两套可空列）。
- 同时把 `due-scan:${identityId}` 游标推到这行 id——写侧判过就不用回填重扫。注释详述「为什么写侧算」：块每轮重建、缓存一丢就得从 id=0 扫全库（5000 行 4 秒），写侧只是一次毫秒级 `latestDue`。

<a id="fn-pendingl0"></a>

### `pendingL0` — L3744
- 某会话未整合行，id 升序，默认 400 条。

<a id="fn-pendingl0foridentity"></a>

### `pendingL0ForIdentity` — L3750
- 跨会话按身份取未整合行（idle sweeper / 访客清理前检查用）。

<a id="fn-markl0consolidated"></a>

### `markL0Consolidated` — L3756
- 批量把 l0 标成已整合。**注意：调用方必须只传真正处理过的行**——到点 break 后仍传全部 pending 就是 T05 静默漏抽。

<a id="fn-assignl0event"></a>

### `assignL0Event` — L3762
- 把若干 l0 行挂到事件 id。

<a id="fn-l0textrange"></a>

### `l0TextRange` — L3779
- 取事件覆盖的 l0 原文（id 区间、按字截 `maxChars`），`maxChars<=0` 返回空串。返回**原文**，分词由调用方 `indexText` 做（§126 事件 body）。

<a id="fn-backfilleventbody"></a>

### `backfillEventBody` — L3802
- 给历史事件补 `events.body`（v10）。三个参数 `eventBody / minGain / maxCover` 进 stamp 写 meta，改配置才重跑；一次全表重写（5400 事件约 40 万字，个位秒级），只在升级/改配置时发生。判据与写侧一致：`containment(summary, raw) <= maxCover && raw.length - summary.length >= minGain` 才写 `indexText(raw)`。

<a id="fn-l0byids"></a>

### `l0ByIds` — L3825
- 按给定 id 顺序取行（保持调用方顺序）。

<a id="fn-l0range"></a>

### `l0Range` — L3833
- id 区间内所有 l0，升序。

<a id="fn-recentl0"></a>

### `recentL0` — L3837
- 某身份最近 N 条，新在前（`lastUserText` 用）。

<a id="fn-countl0"></a>

### `countL0` — L3843
- 某身份原话数，按 `dfGen` 缓存（每次检索问十几遍，O(行数) 计数 2.48ms×16.5 = 41ms）。

<a id="fn-l0timezones"></a>

### `l0Timezones` — L3864
- 库里各时区各多少行（doctor 用；历史行按写入时区解析，搬家后会错一天）。空串/NULL 不算。

<a id="fn-l0identityspread"></a>

### `l0IdentitySpread` — L3884
- 库里 l0 覆盖几个身份，带缓存（只在出现新身份时失效）。词表口径是整表不认身份，只有单身份时 `termDf` 才能直接读词表；查不动按「多身份」处理走慢但对的计数。

<a id="fn-termdf"></a>

### `termDf` — L3918
- 一个词在某身份 l0 里出现过几行（v9）。单身份读 `l0_vocab` 的 `doc` 列 O(log n)；`doc` 缺失=0 行，但词表不可用（`vocabOk=false`）时退回逐身份 `COUNT(*)`。**DF=0 与「查不到」必须分开**（§90.2）。按 `dfGen` 缓存。

<a id="fn-deletel0foridentity"></a>

### `deleteL0ForIdentity` — L3945
- 硬删某身份全部 l0（friend 删除请求），删后 bumpL0。

<a id="fn-purgeexpiredl0foridentity"></a>

### `purgeExpiredL0ForIdentity` — L3951
- 硬删某身份 purge 时限已到的 l0。

<a id="fn-purgeexpiredl0"></a>

### `purgeExpiredL0` — L3957
- 全局删 purge 时限已到的 l0（访客到期）。

## facts 写入与查询（30 张）

<a id="fn-insertfact"></a>

### `insertFact` — L3963
- 插一条事实，别名走 `aliasColumn` 独立列（v7），正文 `indexText(text + tags)`，别名 `indexText(aliases)`。一处决定：token 之外所有字段显式给值，`expired_at` 初始 NULL。

<a id="fn-getfact"></a>

### `getFact` — L3985
- 读一条事实。

<a id="fn-updatefacttext"></a>

### `updateFactText` — L3990
- 合并后改文本/标签/显著度/base 并重算 FTS。别名**保留**（新措辞通常精炼旧说法，用户会搜的词不该过期）；槽位跟随文本，没带新槽位就保留旧的。

<a id="fn-updatefactaliases"></a>

### `updateFactAliases` — L4019
- 替换别名并重算两列（tokens 去旧别名、alias_tokens 放新）。也是别名回填路径。返回事实是否存在。

<a id="fn-addfactaliases"></a>

### `addFactAliases` — L4038
- 在已有别名上追加（合并保留旧行时用），去重由 `aliasColumn` 做。

<a id="fn-factsmissingaliases"></a>

### `factsMissingAliases` — L4054
- 没别名的事实，按显著度降序（每日预算下先把钱花在最可能被问的行上）。

<a id="fn-updatefactstate"></a>

### `updateFactState` — L4065
- 改生命周期列（status/superseded_by/weight/due/ttl/evidence/pinned…）。缺省字段沿用当前值（patch 语义），evidence 整体替换。

<a id="fn-updatefactdue"></a>

### `updateFactDue` — L4085
- 重排一个时间窗口，和 `updateFactState` 分开：新日期会复活逾期计划（`expired_at` 归 NULL），且 due_from / expires_at / ttl 必须一起动。合并 extraEvidence 后**删掉 pendingDue**（提案一旦兑现不能留成第二个幽灵日期）。

<a id="fn-searchfacts"></a>

### `searchFacts` — L4101
- facts_fts 检索，`bm25(facts_fts, 5.0, 1.0, 2.0, ALIAS_FIELD_WEIGHT)`——四列（正文二元组/正文/标签/别名）。默认排除已关闭和 isolated 行。CROSS JOIN 钉住 FTS 为驱动表。降别名权重实测掉 3.4–5.2 点，所以取等权。

<a id="fn-slotfacts"></a>

### `slotFacts` — L4141
- 第三通道：问句**同时点名 subject 和 attr** 时才触发的坐标查询（「周舟的立场是什么」拿到链，「最近怎么样」什么也不给）。三个 subject 来源：库里已有 subject、改名闭包（`nameClosure`）、第一人称 `SELF_SUBJECT`（`selfSlotAttrs`）、称谓 `kinSubjectsOf`。取最长匹配、精确 subject（不做前缀扩展——父项目和子模块的属性通常值不同）。新在前。

<a id="fn-slothead"></a>

### `slotHead` — L4246
- 一个槽位当前的值（最新 active/disputed，排除 superseded——那是链不是头）。

<a id="fn-factsforidentity"></a>

### `factsForIdentity` — L4257
- 某身份所有可见事实（active/disputed/pending_delete），新在前（导出/合并用）。

<a id="fn-pinnedfacts"></a>

### `pinnedFacts` — L4264
- 置顶事实，预算内总渲染。

<a id="fn-recentfacts"></a>

### `recentFacts` — L4270
- 最近更新的事实（冷启动召回）。

<a id="fn-recentplans"></a>

### `recentPlans` — L4292
- 最近提的未收尾计划（按创建时间）。「那件事后来办成了吗」问的是最近的事，`openPlans` 按到期日排会把它埋掉。

<a id="fn-openplans"></a>

### `openPlans` — L4300
- 还没到期/没期限的活跃计划，最早到期在前；无期限的沉底（不会迟到就不该占计划区）。

<a id="fn-overdueplans"></a>

### `overduePlans` — L4317
- 到期未收尾计划，**最少被问的在前**（`COALESCE(nudged_at,0) ASC`），避免新计划一直霸占追问名额。

<a id="fn-markplannudged"></a>

### `markPlanNudged` — L4336
- 记下「块问过一次」的时刻，无条件写（是重问间隔的锚，不是一次性闩锁；加 `AND nudged_at IS NULL` 会让第二次追问永远不可能）。

<a id="fn-resolveplan"></a>

### `resolvePlan` — L4340
- 记计划结局（resolved_at + outcome）。

<a id="fn-expireduefacts"></a>

### `expireDueFacts` — L4359
- 到期且未打 expired_at 的事实，排除已收尾计划（已解决的事不该因为日期被 `expiryFactor` 慢慢减分、最后被清掉——那是 resolve 刻意不改的那句承诺）。

<a id="fn-markaccessed"></a>

### `markAccessed` — L4367
- 记一次访问：写 stability / access_count / last_access_at（抬稳定性而非重置时钟，Q23）。

<a id="fn-purgefact"></a>

### `purgeFact` — L4371
- 删一条事实并清 `memory_edges` / `event_facts` 里的关联行（裸 DELETE 会留下指向不存在 id 的边）。

<a id="fn-deletefactsforidentity"></a>

### `deleteFactsForIdentity` — L4379
- 逐条走 `purgeFact` 删某身份全部事实（不能裸 DELETE，理由同上）。

<a id="fn-purgeidentitylayers"></a>

### `purgeIdentityLayers` — L4399
- 删 facts 之外的身份层：events / preferences / diary / impressions / persona_overlays（`event_facts` 靠 ON DELETE CASCADE）。用 `changes` 而非 RETURNING（impressions 按 identity_id 键，没有 id 列）。

<a id="fn-factsdueforpurge"></a>

### `factsDueForPurge` — L4414
- 宽限期到的 pending_delete 事实 id。

<a id="fn-countfacts"></a>

### `countFacts` — L4420
- active+disputed 事实数。

## events 与 L0 搜索 / 时间链（17 张）

<a id="fn-insertevent"></a>

### `insertEvent` — L4424
- 插事件 + event_facts 关联。`body` 用 `l0TextRange` 取原文、按 `containment(summary, raw)<=maxCover && gain>=minGain` 判 worth，写 `indexText(raw)`（§126）。注释钉住「必须是 indexText 不是原文」——unicode61 把整串汉字当一个 token，原文进索引权重扫 0→2.0 一位不动。

<a id="fn-searchevents"></a>

### `searchEvents` — L4465
- events_fts 四列检索，`bm25(events_fts, 5.0, 1.0, 1.0, bodyWeight)`。CROSS JOIN 钉驱动表（1.3 万行上 1209ms→3ms）。bodyWeight>0 时用 `{tokens title summary} : (match)` 列过滤分出 `bodyOnly` 行，交给调用方压到后面（防止只有原话命中的行挤掉摘要命中）。两次 try/catch 兼容不支持列过滤的匹配式。

<a id="fn-searchl0"></a>

### `searchL0` — L4520
- 原话 FTS 检索（唯一返回「实际说了什么」的读路径），bigrams 与原文等权。被用户忘掉的行经 delete 触发器离开索引，不会再作为指针回来。

<a id="fn-topicanchor"></a>

### `topicAnchor` — L4550
- 问句里最专指（DF 最小且 1≤df≤cap）的二元组 + 它命中的原话行。句法线索 `topicPhrase`（「聊/说/讲/编」后那段）优先于纯 DF（`DF` 最小常常是「上次」这种陪衬）。`consider` 里 `df = min(termDf, cap+1)` 保留截断口径（免得判据变成「谁更常见谁输」）。只为赢家取一次行（v9 优化：原来 24 个候选各取一遍）。

<a id="fn-recenttopicturns"></a>

### `recentTopicTurns` — L4614
- `topicAnchor` 的替代：判据从「词多稀有」换成「这一轮与整句问句共享几个内容词」（≥`SAME_EVENT_OVERLAP`=2）。解决 DF 最小二元组常是跨词碎片（「我之」「爸问」）的问题。只扫最近 `TOPIC_RECENT_SCAN` 条、最新在前。

<a id="fn-turnspan"></a>

### `turnSpan` — L4650
- 一轮的 l0 id 区间（MIN/MAX），让命中能指向 `#L` ref 而不是部一次压缩就变义的 id。全被清了返回 null。

<a id="fn-turnmeta"></a>

### `turnMeta` — L4667
- 指定轮号范围的 `{turn, from, to, at, chars}`，按轮升序。用于把命中扩成一小段（后续几轮词面交集为零，只能靠对话时间结构连起来）。

<a id="fn-turnsafter"></a>

### `turnsAfter` — L4694
- 同一会话某轮之后的各轮（只用户轮）。承诺兑现靠顺序往后走而非检索。

<a id="fn-turnsafterat"></a>

### `turnsAfterAt` — L4727
- 某时刻之后**任意会话**的各轮，按 `created_at`（跨会话兑现：轮号各自从 1 起接不上，时间轴连续）。

<a id="fn-userturnsbefore"></a>

### `userTurnsBefore` — L4757
- 同一会话某轮之前的用户轮，最近在前（抽取分段后补「这一段在说谁」的上下文）。

<a id="fn-recentevents"></a>

### `recentEvents` — L4774
- 某身份最近事件，新在前。

<a id="fn-eventfactids"></a>

### `eventFactIds` — L4779
- 一个事件挂的事实 id 列表。

<a id="fn-recenteventlengths"></a>

### `recentEventLengths` — L4783
- 最近事件的轮数，oldest first（分段动态上界 `dynamicBound` 用）。

<a id="fn-currentnarrative"></a>

### `currentNarrative` — L4790
- 当前未归档的自我叙述（版本最大）。

<a id="fn-insertnarrative"></a>

### `insertNarrative` — L4795
- 存新版本、旧版归档、只留最近 `keep=3` 份归档。

## 印象 / 日记 / 偏好（16 张）

<a id="fn-getimpression"></a>

### `getImpression` — L4804
- 某身份的当前印象。

<a id="fn-upsertimpression"></a>

### `upsertImpression` — L4816
- 印象 upsert（text/confidence/observations）。

<a id="fn-countdiaryon"></a>

### `countDiaryOn` — L4825
- 某身份某天日记条数（防同日重复）。

<a id="fn-countdiary"></a>

### `countDiary` — L4829
- 某身份日记总数。

<a id="fn-adddiary"></a>

### `addDiary` — L4833
- 写一条日记（带 day_key）。

<a id="fn-recentdiary"></a>

### `recentDiary` — L4839
- 某身份最近日记。

<a id="fn-diaryonday"></a>

### `diaryOnDay` — L4849
- 某天所有身份的日记，最早在前，带显示名（LEFT JOIN identities）。

<a id="fn-recentdiarydays"></a>

### `recentDiaryDays` — L4862
- 最近有条目的日子（day_key 去重，新在前）——日记镜像只重写这些天。

<a id="fn-insertpreference"></a>

### `insertPreference` — L4866
- 写一条长期规矩（active=1，记 source_l0）。

<a id="fn-searchpreferences"></a>

### `searchPreferences` — L4878
- 偏好 FTS，`bm25(preferences_fts, 5.0, 1.0)`，CROSS JOIN 驱动，只要 active=1。选 created_at 是因为 memory_search 每行都印日期，偏好没有占位日期会让那一行说谎。

<a id="fn-getpreference"></a>

### `getPreference` — L4892
- 一条偏好（含已收回的，调用方自己判语义）。

<a id="fn-retirepreference"></a>

### `retirePreference` — L4911
- 软收回（active=0），行留着供审计与反悔。

<a id="fn-purgepreference"></a>

### `purgePreference` — L4915
- 硬删偏好（FTS 触发器同步）。

<a id="fn-recentpreferences"></a>

### `recentPreferences` — L4927
- 最近偏好（常驻区用；此前只能靠 FTS AND 匹配，长句几乎召不回）。

<a id="fn-clockrulerows"></a>

### `clockRuleRows` — L4946
- 带钟点的规矩行（kind in preference/instruction 且 text LIKE '%点%'）。不能只翻最近几十行——这类规矩常写在开头，几百行事实后 `recentFacts(24)` 够不着。

<a id="fn-quotesonday"></a>

### `quotesOnDay` — L4990
- 「今天该做的事」：查 `l0_due` 里窗口盖住 at 的原话，只看最近 120 天。两种模式各读一列（普通 due_* / 节日 fest_*，命中不了的列存 NULL，比较自然为假）。三种回填：老库没算过的行（按 `due-scan` 游标推进，不按匹配行——否则每轮重扫）、时区变了的行（限 200 条）。排序：提前量大 → 商量句沉后（`DUE_ASK` 必须在 `DUE_INTENT` 前）→ 有明确意图的在前 → 新在前。返回**原话**不是派生事实（X4 的证据几乎都在原话里）。

<a id="fn-preferencetexts"></a>

### `preferenceTexts` — L5122
- 所有偏好文本（含已收回的）供导入去重。排除已收回会让导入把用户后来取消的规矩复活——那是 `memory_write` 的职责，不是导入的副作用。

<a id="fn-boundarypreferences"></a>

### `boundaryPreferences` — L5139
- 界线台账：带 `source_l0` 的偏好（界线必须能回原话——一句话的边界常在两半里），JS 里过 `looksBoundary` 筛，最新在前。

## 人设 / 认领 / 边 / 任务 / 审计 / 用量 / 轨迹（30 张）

<a id="fn-personazones"></a>

### `personaZones` — L5152
- 所有人设区（zone 升序稳定展示）。

<a id="fn-personazone"></a>

### `personaZone` — L5163
- 一个人设区。

<a id="fn-upsertpersonazone"></a>

### `upsertPersonaZone` — L5167
- 区 upsert（text/editableBy/locked/source）。

<a id="fn-setpersonalock"></a>

### `setPersonaLock` — L5175
- 设锁定标志。

<a id="fn-personaoverlays"></a>

### `personaOverlays` — L5179
- 某身份的覆写。

<a id="fn-upsertpersonaoverlay"></a>

### `upsertPersonaOverlay` — L5188
- 覆写 upsert。

<a id="fn-addpersonahistory"></a>

### `addPersonaHistory` — L5195
- 记一次人设变更（Q13/Q16 可审计）。

<a id="fn-personahistory"></a>

### `personaHistory` — L5199
- 人设变更历史，新在前。

<a id="fn-insertclaim"></a>

### `insertClaim` — L5211
- 提交认领（status=pending）。

<a id="fn-claims"></a>

### `claims` — L5218
- 认领列表，可按 status 过滤，新在前。

<a id="fn-pendingclaimforsession"></a>

### `pendingClaimForSession` — L5235
- 某会话的待审认领。

<a id="fn-reviewclaim"></a>

### `reviewClaim` — L5239
- 主人审批认领（approved/rejected + 备注）。

<a id="fn-addedge"></a>

### `addEdge` — L5243
- 加一条带类型的边（SUPERSEDES / CONTRADICTS / CORROBORATES），`INSERT OR IGNORE` 去重。

<a id="fn-edgesfor"></a>

### `edgesFor` — L5247
- 某事实周围的边（双向）。

<a id="fn-enqueuejob"></a>

### `enqueueJob` — L5255
- 入队一个 job；dedupe_key 唯一，重复就保留旧行（catch 吞掉）。

<a id="fn-duejobs"></a>

### `dueJobs` — L5266
- 到点的 pending job，最早在前，限 20。

<a id="fn-updatejob"></a>

### `updateJob` — L5281
- 改 job 状态/重试次数/下次时间。

<a id="fn-deadletter"></a>

### `deadLetter` — L5287
- 记一条不再自动重试的死信（仍留在列表可见）。

<a id="fn-deadjobcount"></a>

### `deadJobCount` — L5296
- 死信数。

<a id="fn-oldestdeadjobat"></a>

### `oldestDeadJobAt` — L5300
- 最老死信时间（DLQ overflow 判据之一）。

<a id="fn-audit"></a>

### `audit` — L5304
- 写一条审计记录（action/entity/entity_id/detail JSON）。

<a id="fn-auditrecords"></a>

### `auditRecords` — L5308
- 最近审计，新在前。

<a id="fn-dailycalls"></a>

### `dailyCalls` — L5320
- 某身份某天的模型调用数。

<a id="fn-addusage"></a>

### `addUsage` — L5325
- 累加当天调用与 token（upsert）。

<a id="fn-trace"></a>

### `trace` — L5333
- 写一条轨迹（**只记 id/分数/通道，绝不记记忆正文**，Q51）。

<a id="fn-prunetraces"></a>

### `pruneTraces` — L5337
- 删某时刻前的轨迹。

<a id="fn-traces"></a>

### `traces` — L5341
- 最近轨迹，新在前（doctor 的「最近召回」「块用量」读它）。

## 几张卡合起来实现什么

xxxFrom 把 SQLite 行统一映射成类型化对象 → `nameClosure` 提供改名闭包 → `MemoryStore` 按表分包 SQL：会话/L0 写入（`appendL0` + `rememberDue`）→ facts（`searchFacts` 四列 bm25 / `slotFacts` 坐标 / 到期与冲突）→ events（`insertEvent` 写 body / `searchEvents` bodyOnly 降权）→ L0 搜索与链（`searchL0` / `topicAnchor` / `turnsAfter*`）→ 偏好/日记/人设/认领/job/审计/用量/轨迹。缓存（`dfGen`/`termDf`/`countL0`）和 FTS 驱动表顺序是贯穿全部读路径的两个性能口径。

一句话：**磁盘上的一切读写都经这里；上层只负责决策，这里负责「怎么取、按什么权重取、缓存怎么失效」。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 搜索突然变慢（卡在 1 秒级） | `searchFacts` / `searchEvents` 的 CROSS JOIN | 优化器按统计信息选了 identity 索引做驱动表，把 FTS 当内表嵌套 N 次 |
| DF 判据全错（词都像最稀有） | `termDf` 的 `vocabOk` 分支 | 词表不可用时必须退回逐身份 COUNT；把 DF=0 当「查不到」会误杀 |
| 到期区空 / 每轮重扫 | `rememberDue` + `quotesOnDay` 的 `due-scan` 游标 | 游标按「扫到哪行」推进；按「匹配到哪行」推进会每轮重扫 |
| 事件字面搜不到 | `insertEvent` 的 `body` + `backfillEventBody` | 必须 `indexText(raw)` 不是原文；迁移没补 body 则老库功能等于没开 |
| 只有原话命中的行挤掉摘要行 | `searchEvents` 的 `bodyOnly` + `eventBodyPenalty` | 列过滤分两段，调用方把 bodyOnly 压到后面 |
| 访问事实不涨稳定性 | `markAccessed` 的调用链 | `noteAccess` 攒数 → `runMaintenance` 转 boostedStability → 这里落库；三处断一处都不涨 |
| 用户让忘的事还能被展开 | `purgeFact` / `purgeIdentityLayers` | 裸删会留边和 event_facts；L0 的 FTS 靠触发器删 |
| 提醒问过一次后再也不问 | `markPlanNudged` | 无条件写是重问锚；加 `AND nudged_at IS NULL` 会锁死 |
| 事实/计数改了但读数不变 | 缓存失效 | `bumpL0` 只在 l0 写删时触发；绕过 appendL0 直接写库不会失效 |

## 已知边界 / 不碰的地方

- 所有读路径都不做「该不该返回」的策略判断（跨身份在 engine 层挡），但 FTS 权重、缓存失效、body 判据在这里——改权重等于改检索行为，要跑四套读数。
- `markL0Consolidated` 是「收尾按已处理范围标」的关键点：任何有上限的整合循环 break 后都只能传处理过的行（T05）。
- `searchFacts`/`searchEvents`/`searchPreferences` 三处 CROSS JOIN 是性能修复，不是写法偏好；去掉会慢三个数量级。
- 模板串里不要写反引号（l0_due DDL），会提前闭合，node --check 才看得出来。
