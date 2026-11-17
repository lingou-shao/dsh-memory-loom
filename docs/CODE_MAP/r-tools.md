<a id="region-tools"></a>

# src/tools.ts — 16 个 memory_* 工具：模型能调用的全部入口

> 源码：`lib/index.js` L14484–16134（1651 行）· 14 个顶层符号；`buildTools` 内联 16 个工具定义，另立卡
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

把 `MemoryEngine` 的方法包成宿主可注册的**文本工具**。每个工具只做三件事：从执行上下文取 actor/session → 调引擎 → 把结果拼成给模型看的一段中文。所有面向模型的文本（工具名、描述、参数说明、返回值）都经 `textTool` 的 `rename`，所以共存前缀（`toolPrefix`）只需改一处。

几个反复出现的口径：
- **actor / 权限**：`actorOf` 取当前身份；`requireMaster` 挡住非主人操作；跨身份查询还要 `privacy.masterCrossIdentity`。
- **ref 编号有类型字母**：E=事件、F=事实、P=偏好、D=整理稿、L=原话指针、T=未整理尾段。三张表 id 各自从 1 起，裸数字有歧义，所以输出一律带字母、`memory_forget` 入参也要区分 id/ref。
- **「非原话」标记**：摘要行要明说自己是要点不是原话，防止模型把「同事评价按摩椅是智商税」说成用户本人观点；引文行不加这个标记（会自相矛盾）。

## 顶层符号卡（14 张）

<a id="fn-sessionof"></a>

### `sessionOf` — L14507
- 从 `exec.agent.id` 取 sessionId；没有 agent 直接 throw（这些工具需要会话上下文）。`memory_doctor` 是例外，它 catch 后允许空 sessionId。

<a id="fn-actorof"></a>

### `actorOf` — L14512
- `sessionOf` + `engine.identityOf(sessionId)`，返回 `{sessionId, actor}`。几乎所有工具的入口。

<a id="fn-requiremaster"></a>

### `requireMaster` — L14519
- `actor.role !== "master"` 就 throw 中文提示。用于 persona 改、identity 管理、import。

<a id="fn-dateof"></a>

### `dateOf` — L14522
- `dayKey(at, timezoneOf(sessionId))`：搜索结果行首那个日期。

<a id="fn-renameparameters"></a>

### `renameParameters` — L14531
- 遍历工具参数的 description，用 `renameToolNames(spec.description, prefix)` 改写里面的工具名。默认前缀则原样返回。

<a id="fn-texttool"></a>

### `textTool` — L14547
- 每个文本工具的总包装：`name`/`description`/参数说明/返回值**全都经 rename**（这是工具名前缀唯一需要生效的地方）。`output.render` 把字符串包成 `[{type:"text",text}]`；`execute` await `run` 后把结果 String 化再 rename。
- 注释点明：模型读到的一切关于工具的东西都过这里，所以一处改名即可，不用改 21 个调用点。

<a id="fn-personaline"></a>

### `personaLine` — L14564
- 人设区的一行：`- 区名（已锁定，可编辑: xxx）：内容`。

<a id="fn-buildtools"></a>

### `buildTools` — L14574
- 工厂：返回 16 个工具定义数组（见下方工具卡）。内部 `tool(options)` 固定注入 `config.toolPrefix`，所以下面写的都是默认 `memory_*` 名。

<a id="fn-composehandoff"></a>

### `composeHandoff` — L15414
- 交接卡（`memory_handoff`）。**只读**：identity/voice/values 三区原文引用、关系与印象、boundaries+最近5条偏好当「不能破的规矩」、最近5条计划和3个事件当「未完成」、下一步留空让人填。
- 不写回记忆，因为身份与边界是最不能漂移的部分，模型摘要必漂移；规矩区引用原文并注明「这张卡不改动它们」。

<a id="fn-rundemo"></a>

### `runDemo` — L15496
- 三十秒演示：在 `:memory:` 库上用可拨的假时钟（`cursor`）走完「写计划→拨到到期→块里回来问→resolve→写新事实」。**全程不读不写真实库**。
- 每一步走生产代码：`writeFact` / `recall` / `renderMemoryBlock` / `resolve` 都真调，`lineFor` 从渲染块里挑含目标词的行；没有为演示另写一套渲染（「你看到的那行就是以后真进提示词的那行」是演示的全部价值）。

<a id="fn-listepisodes"></a>

### `listEpisodes` — L15596
- 事件块列表（`memory_episodes`）：有 query 用 `searchEvents` + 一次 recentEvents 标题/摘要子串补漏（FTS 的 AND 太严），无 query 直接 recentEvents；按 `endedAt` 倒序，限 limit/days。
- 标题与摘要开头足够长相同时只印标题（规则路径下两者来自同一句，重复没意义）。插件不建模「项目」，只把每块列出来让人按标题里的对象名分组。

<a id="fn-humansize"></a>

### `humanSize` — L15654
- doctor 用的人类可读字节数（B / KB / MB），非有限或负数返回「未知」。

<a id="fn-diagnose"></a>

### `diagnose` — L15672
- `memory_doctor` 的实现，**只读、逐项隔离**（一处坏了也要出完整报告）。三个输出函数 `ok/info/bad`（bad 计数并收集 hint）。检查顺序：
  1. 版本：`PRAGMA user_version` vs `SCHEMA_VERSION`，`runtime.previousVersion` 显示「库上次由 X 打开」（升级没重启的证据）。
  2. 时区与农历：`l0Timezones()` 有历史行时区与当前不一致才算 ✗（不是「当前是不是 UTC」——住 UTC 的人不该被误报，见 §108）；`Intl.DateTimeFormat("zh-CN-u-ca-chinese", {year,month,day})` 探测月份是否为中文月名（small-icu 会退化成数字，选项必须和 `lunarTable` 逐字一致）。
  3. 库连接 `SELECT 1`、库文件 stat、WAL、journal_mode/synchronous、quick_check、六张表计数。
  4. 抽取校验：只数 `quoteVerified:true/false` 的行（规则路径没 quote，算进分母会让比例永远假），点名最多两条对不上的。
  5. 别名覆盖率、事件挂事实数、批量抽取省了几次调用、模型预算（按**本会话所属身份**筛 audit，不是「全库最近一次」；配额用尽是 info 级提示不是故障）、可导入文件、计划/矛盾计数、下一步哪天动、时间覆盖（非计划行残留期限单独数 ✗）、最近召回、块实际 token/预算占比、l0_fts 覆盖率。
  6. prompt 三块连续失败次数（≥3 才 bad）、日记目录、结论行（0 问题报「未发现故障」）。
- 每条 bad 都带一句可执行的 hint，最后去重取前两条给「下一步」。

<a id="fn-registertools"></a>

### `registerTools` — L16122
- `for (definition of buildTools(deps))`：`OWN_TOOLS.add(definition)`（存**对象本身**而非名字，用来区分「被别人占了」和「本进程早先注册过」），再 `ctx.tools.register(definition)`。

## buildTools 内的 16 个工具卡

<a id="tool-memory-search"></a>

### `memory_search` — L14587
- 把 `searchFor` 的命中拼成行：`[日期 · 类型 · 领域] 「引文」｜锚定后的摘要 (#F12)（已取消/已被取代）`。
- 每步都有讲究：ref 带字母前缀；quote 先于摘要；事件只在 eventQuote 配置且原话不在摘要里时补一句；相对时间只锚摘要不锚引文（否则「逐字」是假的）；无引文的事实打「· 要点，非原话」；`eventDayKey` 算事件日与说话日不同时补「· 事件 MM-DD」（双时间轴）；界线/原话行用 `「」`。

<a id="tool-memory-write"></a>

### `memory_write` — L14738
- 调 `engine.writeFact`，按 action 返回不同话术（rejected/merged/preference/superseded/created）。

<a id="tool-memory-forget"></a>

### `memory_forget` — L14785
- id/ref 统一成一个 handle：裸数字 → `F<id>`；`parseRef` 解析 → 按 kind 分派。`tail`/`doc` 不可忘、`turn` 要用 memory_identity erase、`event` 删会连带动对话和事实。偏好走 `forgetPreference`，事实走 `forget`。返回里**点名那句话**（id 错是这工具唯一自己检测不到的失败，必须让错误在对话里显形）。

<a id="tool-memory-settle"></a>

### `memory_settle` — L14850
- 调 `engine.settle`，按 settled/reason（resolved/none/denied/missing）返回；拒绝时不说「没办成」，照库里的结局说。

<a id="tool-memory-resolve"></a>

### `memory_resolve` — L14883
- 调 `engine.resolve`；outcome 三选一，明确「改期不是结局」。按 reason 给话术。

<a id="tool-memory-profile"></a>

### `memory_profile` — L14920
- 调 `engine.profile`，拼人设/叙述/印象/计数/日记目录/时区。

<a id="tool-memory-persona"></a>

### `memory_persona` — L14941
- view 默认（所有人可看），update/lock/unlock 要 master；锁定区要 `confirm=true`；可写全局区或 `overlay:true` 只覆写当前用户。

<a id="tool-memory-identity"></a>

### `memory_identity` — L14997
- show/export/claim/list/approve/reject/erase。**claim 刻意放在 `requireMaster` 之前**（认领是当事人自己发起，若要求 master 认领会把自己审批成 friend 丢权限）；其余管理动作要 master。export 只导自己（master 例外）。

<a id="tool-memory-expand"></a>

### `memory_expand` — L15094
- 按 ref 从 `HookIndex.body` 取正文，`sliceByTokens(offset, expandBudgetTokens)` 分页；首次（offset=0）才 `noteAccess`。描述里讲清 E/F/P/D/L/T 各是什么，以及「一次最多约 N token，长文自动分页」。

<a id="tool-memory-pack"></a>

### `memory_pack` — L15121
- 把整理后的叙述存进 loom_docs、挂到某钩子（ref 可选）。三种返回：挂到某 ref / 新 D 编号 / ref 记错没挂上（正文仍可用）/ T 挂不住固定正文单独成篇。

<a id="tool-memory-index"></a>

### `memory_index` — L15155
- view/search/promote/rebuild/gc。search 用 LIKE 且转义 `%`/`_`（否则字面量会放大匹配）；promote 直接改 `score=9, cold_until=NULL` 再 rebuild；gc 清孤儿正文。

<a id="tool-memory-doctor"></a>

### `memory_doctor` — L15216
- 调 `diagnose(deps, sessionId)`；sessionId 取不到也允许（诊断本身能报「库连不上」等问题）。

<a id="tool-memory-demo"></a>

### `memory_demo` — L15228
- 调 `runDemo(deps)`；描述里点明「用户问这东西能干什么时，跑一遍比解释机制有用」。

<a id="tool-memory-import"></a>

### `memory_import` — L15234
- 四种用法：无参列清单 / source|path 预览 / confirm=true 真导 / aliases=true 补别名。master-only。
- 无 selector 时 `refreshIntake(force:true)` 重扫（用户刚问「还有吗」不能等 6 小时）；dismiss 记 meta 以后不提；confirm 前先看 `readIntakeSource`→`normalizeIntakeRows`→`planIntake` 的预览，确认后 `writeIntake`+`recordImported`。**只读源文件，不删不改**。

<a id="tool-memory-handoff"></a>

### `memory_handoff` — L15367
- 调 `composeHandoff`。

<a id="tool-memory-episodes"></a>

### `memory_episodes` — L15376
- 调 `listEpisodes`；query/days/limit 可选，只读。

## 几张卡合起来实现什么

`textTool` 提供统一外壳（改名 + 文本输出），`buildTools` 把 16 个工具装进这个壳，`registerTools` 注册到宿主并登记 `OWN_TOOLS`；其余顶层符号是 actor 解析（`sessionOf`/`actorOf`/`requireMaster`）、命名（`renameParameters`）、展示（`dateOf`/`personaLine`/`humanSize`）和各工具的具体实现（`composeHandoff`/`runDemo`/`listEpisodes`/`diagnose`）。

一句话：**模型的全部手和脚；每个工具只做「取 actor → 调引擎 → 拼人话」，所有权限、改名、ref 语义在这里收口。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 共存前缀下某个工具名没改 | `textTool` / `renameParameters` | 所有模型可见文本都过这里；新增工具忘了用 `tool()` 包装就会漏改 |
| `memory_forget` 删错事实 | 该工具的 handle 归一 + `parseRef` | 裸数字当 F；P/F id 各自从 1 起；类型字母是唯一消歧手段 |
| 搜索结果把摘要说成用户观点 | `memory_search` 的「· 要点，非原话」标记 | 受 `quoteInSearch` 开关控制（回滚闸门），关掉时要求逐字等于 0.2.33 |
| 引文里的「明天」被改写了 | `memory_search` 的 `anchorRelativeTime` 只作用于 base | 锚摘要不锚引文，否则逐字承诺失效 |
| claim 流程走不通 | `memory_identity` 里 claim 的位置 | 必须在 `requireMaster` 之前；master 不需要也不能认领 |
| doctor 报假故障 | `diagnose` 对应项 | 时区判据是「历史行不一致」不是「当前 UTC」；引用核对分母只算带 quote 的行；降级只数 budget/model |
| 装插件说工具名被占 | `registerTools` 的 `OWN_TOOLS.add(definition)` + index.ts 的撞名探测 | 存对象而非名字；探测靠 `OWN_TOOLS.has(existing)` 排除自己 |
| 演示和真实行为不一致 | `runDemo` 的 `lineFor` | 它真调 recall/renderMemoryBlock/resolve；若另写渲染就会演成另一套东西 |

## 已知边界 / 不碰的地方

- 16 个工具名来自 `TOOL_SUFFIXES`；新增工具要同步 `text.ts` 的 `renameToolNames` / `TOOL_SUFFIXES` / `OWN_TOOLS` 和 README，否则撞名探测与前缀改写会漏。
- 所有 run 返回纯文本（不是结构化对象），因为宿主 output schema 是 string；结构化需求要靠文本里的 ref 编号传递。
- `diagnose` 的每一项独立 try/catch，新增探测项也要自带兜底，否则一项坏掉会让整份报告消失。
- 中文文案是产品的一部分（用户直接读），改动前想清楚是否影响 `check-docs.mjs` 的工具文档一致性校验。
