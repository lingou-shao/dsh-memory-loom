<a id="region-intake"></a>

# src/engine/intake.ts — 导入：把别的记忆插件留下的数据搬进来

> 源码：`lib/index.js` L13288–14372（1085 行）· 40 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

换插件不该等于丢掉过去。扫描磁盘上别的记忆插件留下的库/文件，给清单和代价，用户确认后走与整合**相同**的分类与写入路径落库。

三层，每层都能单独失败：
1. **扫描** `scanIntake`/`refreshIntake` —— 只找只数、不读内容，结果存 meta，提示词和医生读它；
2. **预览** `readIntakeSource` + `planIntake` —— 读一份、认格式、给清单与代价，不写库；
3. **落库** `writeIntake` —— 走和整合同样的路径，只多带来源标记。

三条硬规矩：**不自动导入**（别人的东西由他决定）、**不删不改源文件**（搬家没有顺手清空旧房子这步）、**不编造时间**（按原文件时间落库，`importedStability` 按年龄补稳定性，否则两年前的记忆一进来就被衰减判死）。

## 小功能卡（40 张，按 7 组）

### A 组 · 格式与路径识别（7 张）

<a id="fn-quoteident"></a>

### `quoteIdent` — L13451
- SQLite 标识符转义：从 `sqlite_master` 拿到的表名可能带连字符，包双引号并把内部引号翻倍。

<a id="fn-intakeformatof"></a>

### `intakeFormatOf` — L13455
- 只看扩展名决定读取格式：`sqlite` / `json` / `jsonl` / 纯文本。注释明确不嗅 BOM（这里没收益）。

<a id="fn-intakehome"></a>

### `intakeHome` — L13475
- 从 store 路径反推宿主 home：`DSH_HOME` 环境变量优先（搬迁过的库不该把扫描指回旧家），否则取 `memory/` 的父目录。取不到返回 null，扫描就只查项目级 `.dsh/storages`。

<a id="fn-intakepluginfor"></a>

### `intakePluginFor` — L13484
- 按文件名认插件：loom.db / memory.db（dsh-memory）/ memories.db / memory*.json，认不出就说「未知记忆插件」。
- 不是白名单——任何读起来像记忆的文件都会导入，这里只决定**怎么称呼它**（「42 条记忆」和「dsh-memory 的 42 条记忆」可信度不同）。

<a id="fn-intakelabel"></a>

### `intakeLabel` — L13490
- 展示标签 = 插件名（文件名），提示词与报告共用。

<a id="fn-intakefingerprint"></a>

### `intakeFingerprint` — L13494
- 文件当前版本的身份 = `bytes:mtime`。用来区分「没变」与「又长了新的」——后者才值得再问一次。

<a id="fn-intakemeta"></a>

### `intakeMeta` — L13498
- 读一个存 JSON 的 meta 键，坏数据回落默认值。扫出来的名单、已忽略、已导入都靠它。

### B 组 · 扫描与去重提议（4 张）

<a id="fn-pendingintake"></a>

### `pendingIntake` — L13518
- 从上次扫描结果里挑**还没回应**的：不在 dismissed、且指纹与上次导入时不同。
- 指纹是关键：导入过的文件会安静，但对方插件后来又写了新记忆 → 文件变了 → 再问一次，且只带来新行（重复按文本匹配）。

<a id="fn-scanintake"></a>

### `scanIntake` — L13936
- 有界扫描：三次 `readdir` + 每个候选一次 `stat` + 一次 `open(limit=1)`，**不递归**（大 home 下遍历是慢启动且无收益）。
- 查三处：`home/memory`（排掉自己的 loom.db）、`home/storages`（名字含 memor/记忆）、home 下一层的子目录，外加 `cwd/.dsh/storages`。
- 排空文件、排自己的库（按绝对路径）、按 mtime 倒序取前 8 条。读不出来时 `rows=null` 并带 note（清单里显示「条数未知」）。

<a id="fn-refreshintake"></a>

### `refreshIntake` — L14220
- 重扫节流：默认 6 小时一次（`INTAKE_SCAN_MS`），`force` 可绕过。失败时**保留旧结果**——清空名单读起来等于「没东西可导」。

<a id="fn-recordimported"></a>

### `recordImported` — L14248
- 记下这个文件在这个版本被导入过（指纹 + 条数 + 重复数）。下次扫描指纹相同就不再提议，文件再变则重新提议。

### C 组 · 读各种格式（8 张）

<a id="fn-intaketables"></a>

### `intakeTables` — L13533
- 从 SQLite 文件里挑**像记忆的表**：有文本列、有行、不是 `sqlite_*`/`*_fts`/配置/审计/会话/身份等（`INTAKE_SKIP_TABLE`）。
- 两个守卫：带 `role/speaker/direction` 的表直接排除（把对话原文当事实导入是最坏失败——看起来成功、每条对话都进召回层）；名字像记忆的优先（`memor|fact|note|…`），一个都没有才全读。

<a id="fn-readintakesqlite"></a>

### `readIntakeSqlite` — L13577
- `readOnly` 打开别人的库（对方还装着时保留写锁、不破坏不属于自己的库），逐表读、逐表 `catch`——一张怪表不该让整个文件读不出来。
- 返回 records + 完整 total + 跳过表数。读完 `finally` 关库。

<a id="fn-intaketablerows"></a>

### `intakeTableRows` — L13626
- 取一表的行，**最老优先**：优先按时间列排，没有就按 `rowid`，`WITHOUT ROWID` 表报错则退回文件自带顺序。

<a id="fn-intakerecordsof"></a>

### `intakeRecordsOf` — L13635
- 从解析后的 JSON 里找出数组在哪：根是数组就直接返回，否则在 `memories/blocks/items/facts/…` 里找；都没有就把全是字符串的 values 当记忆（`{"1":"…"}` 这种导出按钮格式）。

<a id="fn-intakeisrecord"></a>

### `intakeIsRecord` — L13652
- 一条 JSON 值能不能是一条记忆：非空字符串，或任意对象。

<a id="fn-readintakejson"></a>

### `readIntakeJson` — L13662
- JSON / JSONL 读取，逐行解析坏行跳过；total 是完整计数，records 只取 limit 条（扫描时 limit=1，只为拿行数）。

<a id="fn-readintakelines"></a>

### `readIntakeLines` — L13707
- Markdown / 纯文本：一个 bullet 或一行 = 一条记忆，标题（`#`）当 tag。跳过代码围栏、表格线、空行；< 4 字不要。
- 这是所有「导出我的记忆」按钮的格式，也是手写笔记的格式。

<a id="fn-readintakesource"></a>

### `readIntakeSource` — L13746
- 读一份源的统一入口，按格式分派上面四个读取器。
- **所有失败都返回值不抛**：坏的外部文件是常态（对方可能写到一半就卸了），抛异常会连带搞死本该解释这件事的报告。超 16MB 直接报告并跳过。

### D 组 · 把外部行规范化（8 张）

<a id="fn-intaketextof"></a>

### `intakeTextOf` — L13782
- 取一条外部记录里的句子：先看 SQLite 带来的 `__text`，再按 `INTAKE_TEXT_FIELDS` 顺序找（text/content/memory/body/fact/…/summary 最后——有 body 又有 summary 的插件，summary 是标签不是记忆）。

<a id="fn-intaketagsof"></a>

### `intakeTagsOf` — L13793
- 取标签：数组或按分隔符切的字符串，去空白、小写、限 24 字、最多 6 个。

<a id="fn-intakepinnedof"></a>

### `intakePinnedOf` — L13810
- 各家 pin 字段的拼写归一（`pinned/pin/starred/sticky` × true/1/"yes"/"pinned"）。

<a id="fn-intakekindof"></a>

### `intakeKindOf` — L13820
- 把对方的 kind 映射到本产品的五类（`INTAKE_KINDS`：note→fact、rule→instruction、todo→plan…）；认不出就回落 `parseKind(undefined, text)` 同一套分类器。

<a id="fn-intaketimeof"></a>

### `intakeTimeOf` — L13830
- 从 `created_at/createdAt/…` 里读毫秒：秒戳（<1e11）乘 1000；比当前时间晚超过一天的（时钟歪）钳到 now；都没有返回 null。

<a id="fn-intakeidof"></a>

### `intakeIdOf` — L13846
- 取外部稳定 id，只用于报告里说「第 17 条」。

<a id="fn-intakerowretired"></a>

### `intakeRowRetired` — L13866
- 对方标 `active=0/false/"0"` 的行不再适用，**不搬**——否则从别的安装（或我们自己的 `memory_export`）导入会把用户已收回的规矩全部复活。不认识的形态当 active（拒绝导入比导入后忘掉更响）。

<a id="fn-normalizeintakerows"></a>

### `normalizeIntakeRows` — L13883
- 外部行 → 本库行，过滤与对话路径同一套：太短（<4）、含密钥、已收回的丢弃；超长（>400）留头 + `…` 并计数；上限 2000 条。
- 返回 `{rows, dropped:{short,secret,long,retired}}`，四类丢弃数都在预览里显示。

### E 组 · 计划与落库（3 张）

<a id="fn-planintake"></a>

### `planIntake` — L14017
- 预览时算「会导入什么」，不写库。
- 去重按**精确文本**对活库（`factsForIdentity(identity,5000)`）+ 常驻偏好 `preferenceTexts` 两本账——少算偏好那本，同一文件导两次会每次长一条 preference，且事实层一动不动、完全看不出来。
- **旧 plan 降级成 fact**：「下周三」是对*对方*时钟算出来的，按今天重算是编期限；保留原话、不去到期追问（`wasPlan` 记进 evidence）。

<a id="fn-importedstability"></a>

### `importedStability` — L14079
- 导入行的稳定性按年龄垫底：强度 `base×(1+age/S)^-d`，两年前的行以 `sInitial` 进来只有新行的七分之一、永远过不了门槛——那两年的冷落不是我们观测到的，不该收费。从半强度起步。

<a id="fn-writeintake"></a>

### `writeIntake` — L14096
- 真正落库，路径与整合相同：instruction → `insertPreference`（常驻，每轮都在眼前）；其余 → `insertFact`，带 domain/kind/salience/source=`import:插件`/`evidence.importedFrom`。
- 不调用模型、不编到期日；外部原标签进了 `tokens` 索引，让那行能被它作者当初归档的词找到。

### F 组 · 别名补全（4 张）

<a id="fn-intakespread"></a>

### `intakeSpread` — L14162
- 把清单按某字段计数排成「tech 12 · money 3」一行。

<a id="fn-intakecallestimate"></a>

### `intakeCallEstimate` — L14171
- 补别名要几次模型调用 = `ceil(条数 / 12)`。报告里给**次数**而不是「有成本」。

<a id="fn-aliasbackfillprompt"></a>

### `aliasBackfillPrompt` — L14187
- 补别名的提示词，规则与抽取提示一致：别名是「下次会用什么话问起这件事」，口语、≤6 字、带对象名、不要泛词、想不出给空数组不要编。

<a id="fn-renderaliasreport"></a>

### `renderAliasReport` — L14360
- 别名补全的结果报告：补了几条、调了几次、还剩几条；分别解释 budget/failed/done 三种「没补完」。

### G 组 · 给模型看的文本（6 张）

<a id="fn-routeof"></a>

### `routeOf` — L14262
- 取会话上次用的 provider/model，让导入后的模型调用跟着对话走。

<a id="fn-intakestamp"></a>

### `intakeStamp` — L14272
- 报告里的时间显示：按时区格式化，失败退 `toLocaleString`，再失败退原始数字。

<a id="fn-intakeentryline"></a>

### `intakeEntryLine` — L14284
- 清单里一条源的一行：插件名(文件) · 条数 · 大小 · 修改时间，下一行是路径。

<a id="fn-renderintakelist"></a>

### `renderIntakeList` — L14289
- 裸调用时的回复：没找到就说「有导出文件把路径给我」；找到就列清单 + 一句「`memory_import(source=1)` 看清单，这一步只读」。

<a id="fn-renderintakepreview"></a>

### `renderIntakePreview` — L14308
- 预览文本，三个数必须可见：会导入多少（去重后）、丢了多少及原因、补别名花几次调用。
- 末尾给两条明确指令（确认 / 不再提），并声明「只读源文件，不删不改；原插件卸载了也还在」。

<a id="fn-renderintakedone"></a>

### `renderIntakeDone` — L14345
- 导入后的回执：落了多少、按类型/领域的分布、进常驻区的条数、跳过重复、源文件没动；有别名可补时给下次的调用次数。

## 几张卡合起来实现什么

`scanIntake/refreshIntake/pendingIntake` 发现并记住候选 → `readIntakeSource` + `normalizeIntakeRows` 把任意格式读成统一行 → `planIntake` 对活库去重、算代价、旧计划降级 → `writeIntake` 走与整合相同的分类写库 → `renderIntakePreview/Done/AliasReport` 让整个过程在对话里可询问、可确认、可追责。

一句话：**让「换插件」不再等于「记忆清零」，而且整个过程只读不破坏对方、不自动替用户做主。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 扫描不到明明存在的记忆文件 | `intakeHome` → `scanIntake` 的三处路径 + 8 条上限 | 库在别处要设 `DSH_HOME`；子目录名字不含 memor/记忆会被过滤；只取最近 8 个 |
| 扫出来了但一直重复提议 | `intakeFingerprint` / `recordImported` / `pendingIntake` | 指纹是 bytes:mtime；对方每次动文件都会再问一次，这是设计 |
| 同一文件导两次，规矩越积越多 | `planIntake` 的第二本账（`preferenceTexts`） | 只比 facts 不比 preferences 就会每次长一条常驻行 |
| 把对话原文导成了事实 | `intakeTables` 的 `INTAKE_TRANSCRIPT_COLUMNS` | role/speaker 列是唯一区分「他说过的话」与「他的记忆」的信号 |
| 老记忆导进来就搜不到 | `importedStability` | 年龄未垫底 → 衰减把她压到相关性地板以下，导了等于没导 |
| 报告里「待确认」或到期追问冒出来 | `planIntake` 的 plan 降级 / `writeIntake` 的 `ttl:"none"` | 外部期限是对对方时钟算的，重算就是编；这里必须保留原话 |
| 导入报「读不出来」但文件明明有内容 | `readIntakeSource` 的 try/catch、`readIntakeSqlite` 的逐表 catch | 坏外部文件是常态；note 里带的是被吞掉的真异常（截 80 字） |
| 某张表的数据没进来 | `INTAKE_SKIP_TABLE` / `intakeTables` 的 hint 优先 | 名字含 persona/diary/audit/_fts 会被跳过；有 hint 表时只返回 hint 表 |
| 一条记忆的正文取错了（取到标签） | `intakeTextOf` 的 `INTAKE_TEXT_FIELDS` 顺序 | summary 排最后：有 body 又有 summary 时 body 才是记忆 |
| 用户收回的规矩又活了 | `intakeRowRetired` | 只认显式 `active=0/false`；形态不认识当 active，这是有意的 |

## 已知边界 / 不碰的地方

- 上限都是**静默截断**：2000 行/源、400 字/行、8 个源、16MB/文件。预览必须把跳过数说出来，否则「导完了」和「只导了前 2000 条」在界面上一样。
- 本区**不调用模型**（`writeIntake`），别名补全是单独、明确计价的一步；把模型调用塞进落库路径会让「导入」变成花钱动作。
- `importedStability`、`planIntake` 的 plan 降级、`intakeRowRetired` 三处都是「看起来是优化、改掉就静默出错」的地方，改前先看注释里的实测口径。
