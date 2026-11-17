<a id="region-index-layer"></a>

# src/index-layer.ts — 钩子索引层：正文不进提示词，按需 memory_expand 取回

> 源码：`lib/index.js` L16135–16619（485 行）· 19 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

在 store 之上加一层**只含指针**的索引。提示词里只放钩子（每条约 15 token），正文永远不进上下文窗口，留在 `l0` 里靠 `memory_expand` 按需取回——零额外模型调用，因为 `events.l0_from/l0_to` 本来就指向正文。

驻留钩子集是 `loom_hooks` 里的一份**快照**，定时/按需重建，不是每轮重排。稳定性靠快照保证；每轮 top-N 竞争正是人设漂移的来源（§125 的「位置效应」也在此）。

三张自有表（`INDEX_SCHEMA`）：`loom_docs`（策展正文）、`loom_links`（ref→doc 绑定）、`loom_hooks`（驻留钩子快照）。**只读上游表，绝不改**。

## 小功能卡（19 张）

### A 组 · 引用解析与分页（5 张）

<a id="fn-parseref"></a>

### `parseRef` — L16188
- 把 `E37/F12/D3/L120-123/T` 解析成 `{kind,id,to}`。大小写不敏感、允许 `#`；`T`=tail（未整理对话）。
- **只有 `L`（turn）带 `to` 区间**——一条搜索命中落在助手回复上时，没有它前面的问题就没意义。
- 注释里那条正对应 DSH 改动发现的问题：`"L563 L564"` 这种空格分隔解析为 null，正确区间写法是 `L563-564`。

<a id="fn-normalizeref"></a>

### `normalizeRef` — L16220
- 解析结果反规范化成字符串（`tail`→`T`，turn→`L{id}[-{to}]`，其余→字母+id）。与 `parseRef` 成对，保证存进去的 ref 能再解析回来。

<a id="fn-sizehint"></a>

### `sizeHint` — L16230
- 钩子标签里的时间体量提示：≥1000 字显示 `x.xk字`，否则 `N字`。注意 `rebuild` 里有个 `budgetLabel` 会把这个后缀去掉再比标签去重——避免「同一标题不同字数」占两个钩子位。

<a id="fn-safecut"></a>

### `safeCut` — L16242
- 切分时**回退一个字符避开代理对**：在高低代理之间切会产生半个 emoji，到模型那里变成 U+FFFD，每页边界丢一字。聊天里相邻 emoji 常见，不是理论问题。

<a id="fn-slicebytokens"></a>

### `sliceByTokens` — L16252
- 从 offset 起切一段装得下 `budget` token 的正文。
- 关键：**先探测这段文本自己的 token/字比例**（前 2000 字），不假设中文。旧的固定 `budget/0.65` 假定最密情形，导致拉丁日志/代码（约 0.26）只用 40% 预算、页数翻倍。循环只会收缩，所以初始猜测必须给够。最后尽量退到换行边界。

### B 组 · HookIndex 类（11 张）

<a id="fn-hookindex"></a>

### `HookIndex` — L16278
- 类本身：`constructor(db, config, now)` 建三张自有表。只读上游、不改 `facts/events/l0`。

<a id="fn-hookindex-identityof"></a>

### `identityOf` — L16291
- 会话对应的身份 id；没有会话行返回 null。工具路径走 `engine.identityOf`（回落 master），与 persona/记忆块一致。

<a id="fn-hookindex-rebuild"></a>

### `rebuild` — L16296
- **重建驻留快照**（本区最重的方法）。四类候选：
  - 最近 300 个 active 事件：`score = .75×salience + .25×recency(180天)`，标签带体量；
  - pinned 或 salience≥.55 的事实 150 条：pinned 加 .72 基础分，非 pinned .24，再叠 salience/recency；
  - 最近 60 篇 doc：固定 .62；
  - 未整理的 tail：.8，且若没有就删掉旧的 T 钩子。
- 稳定化：读取上次的 `access_count`（`+min(.2, .05×log1p(access))`）给常取的钩子加分；`cold_until` 未到期的扣 10 分（冷宫）。
- 预算裁剪：按分排序后，`minHookScore`/`maxHooks`/`hooksBudgetTokens` 三重上限，标签去重后选定驻留集。
- 从驻留变非驻留的写 `coldUntil`（`coldDays`），从冷宫回来清零；**源已消失（forget/erase/purge）的钩子一律删掉**，不留悬挂。

<a id="fn-hookindex-render"></a>

### `render` — L16409
- 渲染驻留钩子：从 `loom_hooks` 读 `resident=1` 的行，按分倒序输出 `- REF label`，前面加 `header()`。空则返回空串。

<a id="fn-hookindex-header"></a>

### `header` — L16417
- 索引区抬头（中/英），一句「只有钩子，细节用 memory_expand(ref) 取；不要仅凭钩子断言具体内容」。

<a id="fn-hookindex-refalive"></a>

### `refAlive` — L16421
- 一个 ref 指向的记忆是否还在（且没在被删）：doc/event 查存在；**preference 要 `active=1`**（已收回的偏好是死钩子，否则 `P3` 会被当成 fact #3 答非所问且看不出错）；turn 区间任一行还在就算活（半清理的对话返回剩下那一半是诚实答案）；fact 排除 `pending_delete`。

<a id="fn-hookindex-orphandocs"></a>

### `orphanDocs` — L16444
- 找出钩子已死、但正文还在的 doc（用户要求忘记时正文也必须一起走）。

<a id="fn-hookindex-gc"></a>

### `gc` — L16453
- 删掉这些孤儿 doc 及链接，若删了就 `rebuild`。**只在用户/所有者要求时运行**。

<a id="fn-hookindex-body"></a>

### `body` — L16463
- `memory_expand` 的正文解析核心。按 kind 分派：tail 取未整理的 l0 区间；doc 直接读 `loom_docs.body`；event 用 `rangeText(l0_from,l0_to)` 取原文（原文被清理则回落摘要并说明）；turn 直接给原话；preference 给句子（`active=1` 才给，否则拒）；fact 从 `source_ids` 取区间，取不到就回落事实文本。
- 每个失败分支都带**具体原因**（被保留期清理 / 用户要求删除 / 已收回），不让模型把空串读成「这事没发生过」。

<a id="fn-hookindex-rangetext"></a>

### `rangeText` — L16547
- 取 l0 区间的逐字原文，**跨午夜处打日期+星期标记**。不标记的话 reader 会把窗口内每行都算到命中那天的日期，「明天/昨天」全错位（§82 在 `P17-CASE-025` 追过）；星期只多两个字符。默认排除助手轮（除非 `includeAssistant`）。

<a id="fn-hookindex-pack"></a>

### `pack` — L16562
- 存一篇策展正文并挂到 ref 上。三个拒绝/降级：`T` 是滚动窗口，挂固定正文会过期且遮挡实时 tail → 拒挂（doc 仍成为自己的 D 候选）；ref 不存在（`refAlive=false`）→ 不绑定，免得宣布一个永远取不回的成功；绑定后 `rebuild`。

<a id="fn-hookindex-noteaccess"></a>

### `noteAccess` — L16588
- 钩子被真正取用时 `access_count+1`，下次 rebuild 时给常取的钩子加分。

### C 组 · 协议文本（2 张）

<a id="fn-expandfooter"></a>

### `expandFooter` — L16593
- `memory_expand` 分页页脚：本次返回第几到第几字、全文多少字、未读完时给 `memory_expand(ref, offset=…)` 续读指针。接上页时注明起始字。

<a id="fn-renderindexprotocol"></a>

### `renderIndexProtocol` — L16604
- 教模型怎么用索引的约定（中/英）：索引区是钩子不是记忆；说细节前先 expand；钩子不在只表示「当下不相关」不表示「忘了」；**正文与用户刚说的话冲突时以用户为准**。

## 几张卡合起来实现什么

`HookIndex.rebuild` 从事件/事实/doc/tail 造候选、稳定化、预算裁剪成驻留快照 → `render/header/renderIndexProtocol` 把快照和用法送进提示词 → 模型看到钩子用 `parseRef` 定位、`body/rangeText/sliceByTokens/safeCut` 按需取回正文、`expandFooter` 分页 → `noteAccess` 反馈进下次 rebuild；`pack/refAlive/orphanDocs/gc` 管正文的生命周期，`normalizeRef` 保证 ref 往返一致。

一句话：**把「正文进提示词」换成「钩子进提示词、正文按需取」，并用快照 + 冷宫 + 访问计数让钩子集合跨轮稳定。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 钩子每轮跳来跳去、人设漂 | `rebuild` 的快照逻辑、`noteAccess`、冷宫 | 每轮重排就会漂；快照 + access 加分 + cold_until 是为稳定设计的 |
| 重要的钩子进不了索引 | `rebuild` 的三重预算裁剪、`budgetLabel` 去重 | 满员时是阶跃（§126）；标签去重会让「同标题不同字数」只留一个 |
| 一条记忆被忘记后钩子还在提示词里 | `rebuild` 末尾的悬挂清理、`orphanDocs`/`gc` | 源消失必须删；preference 收回靠 `refAlive` 的 `active=1` |
| expand 返回空串，模型以为没这事 | `body` 各分支的 `ok:false` 原因、`rangeText` | 每个失败都有具体原因串；空串是 bug，原因串才是设计 |
| 展开的对话日期/星期错位 | `rangeText` 的跨午夜标记 | 不按天打标会把窗口内所有行算到命中日（§82 off-by-one） |
| 展开正文里有乱码/缺字 | `safeCut` 的代理对回退 | 在 emoji 高低代理间切会产生 U+FFFD |
| 拉丁文本分页特别多 | `sliceByTokens` 的比例探测 | 旧的固定 0.65 只假设中文；探测文本自身比例才不浪费预算 |
| `L120-123` 解析失败或展开错 | `parseRef` 的区间排序、`normalizeRef` | 反序 `L126-120` 查不到会被误读成「对话不存在」；解析时主动排序 |
| 挂了正文但 expand 取不回 | `pack` 的 `bindable` 判定、`refAlive` | ref 不存在时不绑定并报 `missingRef`；T 不挂固定正文 |

## 已知边界 / 不碰的地方

- 三张 `loom_*` 表是本层自有；上游 `facts/events/l0` **只读**。改本层不该改到产品数据。
- 钩子是**指针不是记忆**，`header()` 与 `renderIndexProtocol()` 那两句告诫是防止模型把钩子当结论的唯一护栏，不要为了省 token 删掉。
- 本区是 §125/126 两个结论的落点：「覆盖率是轮次级、会把钩子算成到货」「位置效应比原文没进来小一个量级」——改钩子数量前先读设计文档 §125，别把免费席位当省钱。
