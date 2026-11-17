<a id="region-engine"></a>

# src/engine/index.ts — MemoryEngine：把 store / 检索 / 整合 / 工具装配成一个引擎

> 源码：`lib/index.js` L11580–13287（1708 行）· 35 个符号（1 个类 + 33 个方法 + 1 个 getter + 1 个常量）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

`MemoryEngine` 是**整个产品的门面（facade）**：上层（tools.ts / index.ts）只跟它对话，它内部持有 `MemoryStore`、时钟 `#now`、模型桥 `#llm`、时区、日记镜像，并把工作分派给 `recall` / `consolidateSession` / `runMaintenance` 等纯逻辑模块。

它不是算法所在处，而是**口径统一处**：时区只有一个 `timezoneOf`、预算只有一个 `dailyCalls`、召回只有一个 `recallFor`、去重判定只有 `writeFact` 一条路（整合走同一个 `judgeAgainst`）。这一区里所有「为什么这么写」的注释，大多是踩过回退后钉住的经验（搜索那一段尤其密集）。

私有字段一览（都在构造函数里初始化）：`#now`（可注入时钟）、`#llm`（模型桥）、`#diaryRoot` / `#diaryStamps` / `#diaryError`（日记镜像）、`#access`（待转稳定性的访问计数）、`#recallCache`（同轮召回缓存）、`#inFlight`（防同一会话并发整合）、`#timezones`、`#closed`。

## 构造与生命周期（4 张）

<a id="fn-memoryengine"></a>

### `MemoryEngine` 类（含 `constructor` / `static open`）— L11593 / 构造 L11608 / open L11626
- `open(options)` 就是 `new MemoryEngine(options)`；构造里：`#now = options.now ?? (()=>Date.now())`、`#llm = options.llm`、`#diaryRoot`/`#timezone` 取 options 或 null，`store = new MemoryStore(openDatabase(options.path))`。
- 构造时保证 master 身份存在（`ensureMaster(MASTER_ID, ownerName, now)`）、种人设卡（`seedPersona`）、并 try/catch 吞掉 `backfillEventBody` 的错误（v10 迁移补 `events.body`，失败不影响启动）。
- 顶部常量 `PREFERENCE_HIT_WEIGHT = 0.6`（L11591）：偏好是另一张 FTS 表，bm25 分标度不同，乘 0.6 防止一条只共享一个词的短偏好盖过三项匹配的经历；偏好已常驻块里，搜索只需让旧的「可达」。

<a id="fn-now"></a>

### `now` — L11630
- 返回 `#now()`。全场唯一的「现在」入口；注入假时钟即可让 demo / 探针拨时间。

<a id="fn-close"></a>

### `close` — L11634
- 幂等（`#closed` 守卫）。先 try `syncDiary(1)`，再 `checkpoint(this.store.db)`（把 WAL 落盘），最后 `store.close()`。

<a id="fn-diarymirror"></a>

### `diaryMirror` getter — L11644
- 返回 `{root, error}`：`root` 是镜像目录（null=关闭），`error` 是最近一次写失败信息。doctor / profile 用它报告镜像状态。

## 会话、身份、写入底座（8 张）

<a id="fn-syncdiary"></a>

### `syncDiary` — L11658
- 把最近若干天的日记行重写成 Markdown 文件。`#diaryRoot===null` 直接返回 `[]`。
- 幂等且便宜：用 `stamp = 行数:最后一条createdAt` 和 `#diaryStamps` 比对，没变化就跳过，两个小查询、零 I/O。写文件失败只记录 `#diaryError`，**不让只读目录/锁住的文件夹破坏采集**（条目仍在 SQLite，下轮重试）。

<a id="fn-ensuresession"></a>

### `ensureSession` — L11686
- 保证会话存在并返回它代言的身份。有 timezone 先记进 `#timezones`；已有会话时若传了不同 identityId 会 `upsertSession` 改绑；传了 identityId 的新会话直接建；否则走 `identityForSession`（按会话分身份）。

<a id="fn-identityof"></a>

### `identityOf` — L11700
- 会话的身份，找不到回落 master 身份。几乎所有工具都从这里拿 `actor`。

<a id="fn-noteroute"></a>

### `noteRoute` — L11705
- 把会话最近一次 `request/context` 的 provider/model 记进 store，供整合时复用同一个模型路由。

<a id="fn-timezoneof"></a>

### `timezoneOf` — L11718
- 优先会话存下来的 timezone，其次 `#timezones`（本进程记的），最后部署时区 `#timezone`。
- **回落部署时区而不是 null** 是硬要求：日期在写入和渲染时各解析一次，若两者差 8 小时，一个「明天到期」会渲染成两天窗口——而且只对「会话还没记时区时写的那批行」可见。

<a id="fn-recordmessage"></a>

### `recordMessage` — L11726
- 把一条对话写进 L0：`redactSecrets`（脱敏）→ `storeText`（按 `l0.maxCharsPerMessage` 截断）→ 空文本返回 -1。访客身份额外设 `purgeAt = now + visitorPurgeHours`。
- 写后 `touchSession`（token 计数）、`touchIdentity`、`#recallCache.delete(sessionId)`（新消息必须让下轮重新召回）。

<a id="fn-completeturn"></a>

### `completeTurn` — L11748
- 关一轮：`touchSession(..., true)` 累加轮数，返回 `pendingL0>0 && tokenCount >= triggerTokens` 作为「该整合了」的信号（`tick` 据此触发）。

<a id="fn-emergencyflush"></a>

### `emergencyFlush` — L11756
- `checkpoint(db)`，压缩前或关停前把 WAL 落盘（Q50）。`index.ts` 的 `compaction/start` 事件调它。

## 召回与搜索（4 张，含 1 张巨型）

<a id="fn-recallfor"></a>

### `recallFor` — L11765
- 取默认 query = `lastUserText(identity.id)`；缓存键 `${cacheKey}:${effectiveQuery}`，同轮同 query 直接返回缓存。
- 依次 `recall({...})` → `renderMemoryBlock(...)` → 往 `traces` 记一条 `operation:"render",channel:"block"`（记**实际** token/行数而非预算：`durationMs:null, error:null` 必须显式写，SQLite 驱动拒绝 undefined，而这个调用在 prompt guard 内，漏字段会静默渲染空块）。
- 返回 `{text, result}`。

<a id="fn-personafor"></a>

### `personaFor` — L11827
- `renderPersona(personaZones(), personaOverlays(identityId), config)`：基础区 + 该身份覆写。

<a id="fn-noteaccess"></a>

### `noteAccess` — L11831
- 把被检索到的 id 累加进 `#access`；`maintain()` 转成稳定性增长（Q12：被检索也算一次加强）。

<a id="fn-lastusertext"></a>

### `lastUserText` — L11835
- `recentL0(identityId, 12)` 里找最近一条 `role==="user"` 的 text，没有则空串。

<a id="fn-searchfor"></a>

### `searchFor` — L11987
`memory_search` 的引擎实现。**多通道召回 + 只填空位的追加**，是全区注释最密、踩坑最多的一段。

输入 `{query, actor, identityId?, limit?}`；跨身份查询只允许 master（`canCrossQuery`）且不返回原话/偏好。

**主循环 `collect(expr, factor, guard)`**（`pushFact` + 事实/事件/偏好三路）：
- 候选池 `pool = limit`（**不放宽**——放大到 50 实测净回退：旧旁路行按原分进来挤掉指针，而未命中题里能过闸门的候选只有 1.3% 落在第 10 名之后）。
- 事实：`searchFacts`，`guard` 不过时看 `solidHit`/`rareTokenHit`；弱命中进 `tailRows`（**不写 seen**，否则严格轮被挡的行在放宽轮无法正式入选；`P17-CASE-046/d45` 就是这么退的）。
- 事件：`searchEvents(..., eventBodyWeight)`，分数 `max(.001,-bm25)*factor*(bodyOnly?eventBodyPenalty:1)`（bodyOnly 降权是 §126 的结论）。
- 偏好：`searchPreferences`，乘 `PREFERENCE_HIT_WEIGHT=0.6`，跨身份跳过。
- 命中带 `quote`（evidence.quote 且 quoteVerified）、`planEnd`（已收尾计划写结局），`covered` 记已覆盖的 l0 区间供原话判重。

**通道顺序**：
1. `collect(match, 1, 0)` 严格轮，记 `strictHits` / `strictTop`。
2. 严格命中 < `relaxBelow` 且 `relaxMatch` 开 → `collect(compileLooseMatch, relaxPenalty, relaxMinOverlap)` 放宽轮（OR）。
3. 槽位链 `slotFacts(query, limit)`：锚 `top*0.95`，按返回顺序 newest-first（「这配置改过哪些次」是系列，bm25 不懂系列）。
4. **原话兜底**（`rawSearch && !cross && rawHits>0 && strictHits<relaxBelow`）：只看严格命中是否单薄（放宽是猜的）；`compileLooseMatch(query,200)` + `identitySay`/`addressSay` 自述补全；`rankQuoteRows(searchL0(...,40))` 重排；同轮去重、事件日分组、双时间轴取最晚陈述、`absorb` 同事件、`rest.sort` 按跨天/完成态/互补词排序；还有承诺链（`COMMIT_MARK`+`OWED_INTENT` 往后找结案句）、话题链（`PROGRESS_INTENT`/`wantLater`，`recentTopicTurns` 与 `topicAnchor` 两路并存，都只追加）；产物是 `kind:"quote"` 的 `L` 指针。
5. 界线台账：`BOUNDARY_SITUATION`/`BOUNDARY_WITNESS` 命中时，`boundaryPreferences` 取最新两条界线，以指针形式排到最前（**代价不对称**：踩一次线不能撤回）。

**输出**：`hits.sort(score desc).slice(0,limit)` = `kept`；`tailRows` 逐字去重后按 `room = tailBeyond ? extras.length : max(0,limit-kept.length)` 填空位，再按 `tailReserve` 追加（可选 `tailRareOnly`）。**空位与新花的钱分开算**（§125：把 extras 整体收紧会把免费席位一起扔掉）。

## 整合与预算（5 张）

<a id="fn-consolidate"></a>

### `consolidate` — L11843
- `#inFlight` 防同一会话并发（重复直接返回 `undefined`）。取 identity / timezone / session 的 lastProvider+lastModel 组成 route，调 `consolidateSession({... canUseLlm, recordUsage}, sessionId, identity)`。
- `canUseLlm = id => dailyCalls(id) < dailyLlmCalls`；`recordUsage` 按 `dayKey(now, timezone)` 记 usage。结束清 `#recallCache`，finally 释放 inFlight。

<a id="fn-rebuildaliases"></a>

### `rebuildAliases` — L11886
- 给缺别名的事实批量补别名（`memory_import(aliases=true)`）。`aliasCount<=0` 或没模型直接返回带 reason 的空报告。
- 每批 `INTAKE_ALIAS_BATCH`，预算满则 `stopped="budget"` 停，模型失败则 `stopped="failed"`；prompt=`aliasBackfillPrompt`，`withTimeout`，usage 按 prompt/reply 字符数 ÷3 估；只接受索引 `i` 合法且 `cleanAliases` 非空的项，`updateFactAliases` 成功才计入 filled。结束清全量召回缓存，返回 `{ok,reason,filled,calls,asked,remaining}`。

<a id="fn-duesessions"></a>

### `dueSessions` — L11955
- `store.sessionsDue(now, triggerTokens, idleMinutes)`：该整合的会话清单。

<a id="fn-dailycalls"></a>

### `dailyCalls` — L11969
- 某身份今天的模型调用数。**日键必须和记账一致**：传了 sessionId 就用 `timezoneOf(sessionId)`，没传才拿该身份第一个会话的时区（旧行为的 bug：身份下多会话时区不同会在预算没满时报满，让 `dailyLlmCalls=2` 的库调了第三次）。

<a id="fn-maintain"></a>

### `maintain` — L11974
- `runMaintenance({store, config, now, pendingAccess: #access})`：把访问计数转成稳定性增长、清理到期待删等周期性维护。

## 写侧：事实的增删改与收尾（9 张）

<a id="fn-writefact"></a>

### `writeFact` — L12851
- 工具 `memory_write` 的引擎实现，和整合走**同一条去重/判定路径**（`compileMatch`→`searchFacts`→`judgeWithRules`→`judgeAgainst`→`findRevisionTarget`）。
- `instruction` 类直接 `insertPreference`；其余 clip 到 800、不足 2 字拒绝。重复（`duplicate`）时合并到既有事实并提 confidence / 应用新期限；`contradicts` 时写 `SUPERSEDES` 边并把旧事实标 `superseded`。
- 只有 plan 才有 due 窗口（`parseDue` 用 `timezoneOf(sessionId)`）；new fact 的 `confidence=.9`、`base=.55+.45*salience`、stability 取配置初值。

<a id="fn-forget"></a>

### `forget` — L12971
- 软删默认（`status="pending_delete"`, weight=0，`pendingDeleteDays` 后清），`permanent=true` 立即 `purgeFact`。
- 权限：本人或 master；master 删别人的访客事实要看 `evidence.public`。审计 `fact.forget` / `fact.purge`。

<a id="fn-forgetpreference"></a>

### `forgetPreference` — L13010
- 长期规矩的退出（此前无人写 `active`，「以后别管那条规矩」毫无作用）。软退 `retirePreference`（active=0，块/搜索/导入去重同时消失，因为三处都过滤 active），`permanent` 则 purge。
- **只有本人**——没有 master 例外（偏好没有可见性列，是私令；`searchFor` 也拒绝跨身份返回偏好）。结束后清全量召回缓存。

<a id="fn-settle"></a>

### `settle` — L13058
- 落实「时间待确认」（块打印提案、模型问、用户答后调它）。`accept=false` 是**一等结局**（丢掉提案、保留原期限），否则同一问题会每轮重问直到用户妥协。
- 已 `resolvedAt` 的计划拒绝重排日期（「要做第二次」应是新计划，不是给旧计划改日期）；接受时 `updateFactDue` 带 `previousDue`，拒绝时删掉 `evidence.pendingDue`。审计 `due.accept` / `due.reject`，清召回缓存。

<a id="fn-resolve"></a>

### `resolve` — L13135
- 给计划收尾，三种结局 `done/missed/cancelled`（取消是决定不是失败），不看期限（提前结束也算）。
- **计划原文不改**：`insertFact` 一条新事实「原文 —— 已办成（date 确认）」，再 `resolvePlan` 给旧计划打 `resolvedAt`/`outcome`；未知结局 `isPlanOutcome` 拒绝而不是猜。同时删掉 `pendingDue`（否则医生里永远挂着一笔还不掉的「时间待确认」）。

<a id="fn-writepersona"></a>

### `writePersona` — L13228
- 转调 persona.ts 的 `writePersona({...input, store, now})`（本人/owner 判定与锁定区逻辑都在那一层）。

<a id="fn-lockpersona"></a>

### `lockPersona` — L13236
- 转调 `setLock(store, now, zone, locked, confirmed)`。

<a id="fn-erase"></a>

### `erase` — L13240
- 转调 `requestDeletion({store, config, identity, actor, now, keepFacts})`（立即或N天后清除，由 roles.ts 决定）。

<a id="fn-degradevisitor"></a>

### `degradeVisitor` — L13251
- `markVisitorFacts(store, identity.id, now)`：清掉访客原话，但给事实打标记并压暗（保留可检索、标注来源）。

## 查询、导出、自描述（5 张）

<a id="fn-profile"></a>

### `profile` — L13213
- 汇总 payload：persona / narrative / impression / 各类计数 / role / name，供 `memory_profile`。

<a id="fn-exportdata"></a>

### `exportData` — L13255
- 导出一个身份的全部记忆为普通对象（identity / persona / overlays / narrative / impression / facts / events / diary / preferences）；master 可导出任何人。

<a id="fn-stats"></a>

### `stats` — L13271
- 计数：facts / events / l0 / deadLetters / role，供状态工具。

<a id="fn-hasmodel"></a>

### `hasModel` getter — L13282
- `#llm !== undefined`：是否配置了模型桥。

（注：`writePersona` / `lockPersona` / `erase` / `degradeVisitor` 四张卡见「写侧」组，共 35 个符号全覆盖。）

## 几张卡合起来实现什么

`constructor` 建 store / 补 master / 种人设 → `recordMessage` 落原话、`completeTurn` 计轮 → `recallFor` 出块、`searchFor` 出可展开的指针 → `consolidate`（经 `consolidateSession`）把原话压成事实/事件 → `writeFact`/`forget`/`settle`/`resolve` 是同一套写入口径的工具入口 → `maintain` / `syncDiary` / `dailyCalls` / `dueSessions` 支撑定时维护 → `profile`/`exportData`/`stats` 自描述。

一句话：**上层唯一的对话对象；所有口径（时区、预算、去重、召回判定）在这里收口，算法在被调用的纯模块里。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 提示词块一直空 / 「找不到」 | `recallFor` 的缓存键 + `traces` render 记录 | 同轮同 query 命中缓存；`durationMs/error` 传 undefined 会静默空块 |
| 到日子没来问 | `completeTurn` + `dueSessions` + `dailyCalls` | due 要 pendingL0>0 且 tokenCount 达阈值；日键口径错会在预算没满时误停 |
| 搜索结果顺序变了 / 指针被挤走 | `searchFor` 的 `collect` 与 tailRows 追加逻辑 | 弱命中只填空位；插队实测净回退；bodyOnly 走 eventBodyPenalty |
| 原话没被兜底捞到 | `searchFor` 第 4 通道的 `strictHits<relaxBelow` 条件 | 只用严格命中判断是否单薄；放宽命中不算「派生层够用」 |
| 升级后 v10 body 补不回 | 构造函数的 `backfillEventBody` try/catch | 失败被吞，不影响启动；要查得看日志/单独排查 |
| 事实重复没合并 | `writeFact` 的 `judgeAgainst`/`findRevisionTarget` | 与整合同一路径；模型不可用时的链也必须成立 |
| 访客事实被 master 删掉 | `forget` 的 `evidence.public` 判定 | 访客非公开事实 master 也无权删 |
| 改了判据但读数没变 | 本区只是门面 | 真正算法在 retrieval / consolidate / decay；这里只管拼装和口径 |

## 已知边界 / 不碰的地方

- `searchFor` 里每一段「试过又撤回」的注释都是实测结论（放大候选池、插话题链、按重合判原话翻转等），改之前先读注释，别重走一遍。
- 候选池 = limit、弱命中只填空位、界线排最前、偏好乘 0.6 —— 这四条是排序口径，动一条四套读数全动。
- 跨身份读取永不返回原话和偏好（`canCrossQuery` + `isVisibleCrossIdentity` + 偏好 pass 的 `!cross`），这是隐私边界。
- `#inFlight` 只防同会话并发整合；`#recallCache` 在写侧各方法里显式清理，新增写路径记得清缓存。
