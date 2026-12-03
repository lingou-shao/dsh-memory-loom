<a id="region-arc02"></a>

# src/engine/arc02.ts — 受限接管 `ctx.compaction`：只卸载能逐字取回的区间

> 源码：`lib/index.js` L6542–7509（968 行）· 23 个顶层符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。
> 设计取舍与运维步骤见 `docs/arc02.md`；归档表（`arc_event`/`arc_tool`/`arc_ref`）在 `src/engine/archive.ts`，本索引暂未给它建卡（与 ARC-01 一致）。

## 这一块实现什么（region 级）

`ctx.compaction` 在 cordis 里是**单例服务**（`dsh-base` 的 `compaction-basic` 占着槽位，`provide` 先到者赢、后到者抛错）。本 region 做的就是在这个槽位上放一个「只压能取回来的一段」的后端：

- **选区间只看可恢复性**，不看长度/压力：整段已进 `arc_event`、`seq` 连续、`fidelity=exact`、工具调用与结果成对且都在段内、删除状态明确、不跨当前 turn、不碰 surface 第 0 个节点。
- **遇到第一条不合格就停**：得到的永远是前缀，连续性不用再判一次；没有安全前缀就返回 `null`，surface 一个字节都不动。
- **卸载 = 写引用 → `compaction/start` → `compaction/summary` → 指针消息（`surfaceOp: replace`）→ `compaction/end`**，顺序不能换：引用先落库，才允许出现「指向它的洞」。
- **恢复是取回不是展开**：官方 `replace` 是 N→1，没有反向操作；`memory_expand("A<id>")` 只读地重放原文，幂等。
- **注册延后一拍**：不在 `apply` 里同步抢槽位，否则「谁先加载谁赢」等于靠加载顺序抢服务。

代价写在明处：上下文真溢出又找不到安全区间时，没有任何压缩发生，宿主按超限报错——这是「宁可少压，不留取不回的洞」的代价，不是 bug。

## L3 卡片（22 张，按 6 组）

### A 状态与报告（6 张）

<a id="fn-arc02stateof"></a>

#### `arc02StateOf` — L6624
- 每个 ctx 一份记录（`WeakMap<ctx, record>`），字段：`state`/`occupant`/`reason`/`since`/`backend`/`dispose`/`lastRefusal`/`attempted`/`probe`。
- 按 ctx 隔离而不是模块级单例：一个进程里可能有多个 context（测试、多 profile），共享状态会让 A 的 doctor 报 B 的后端。

<a id="fn-arc02describe"></a>

#### `arc02Describe` — L6648
- 读 `ctx.get("compaction", false)`，按**对象身份**认自己（`current === record.backend`）→ `loom-arc02`；类名含 `Basic` → `official-basic`；其余 → `other`。
- 认不出来就报 `other`，不猜成 `official-basic`：把第三方实现说成官方 basic，和把 `none` 说成 basic 是同一种谎。

<a id="fn-arc02setstate"></a>

#### `arc02SetState` — L6678
- 记录一次状态迁移；`since` 只在状态真的变了时前进。

<a id="fn-arc02live"></a>

#### `arc02Live` — L7291
- 报告那一刻重新问一次槽位（`record.probe`），只有真去抢过槽位（`attempted`）才问。
- 存在的理由：注册是延后一拍完成的，「我们做过什么」和「槽位里现在是谁」天然会短暂不一致。

<a id="fn-arc02report"></a>

#### `arc02Report` — L7300
- doctor 的「压缩后端」一行。状态**跟随槽位**，不跟随记录：待注册报「排期」、被别人占报占用者、注册失败报 `✗`、卸载后报 `none`。
- `none` 分两种：说好不提供（配置关、归档关）是 `·` 信息行；打算提供却没成（注册失败、宿主不支持）才是 `✗`。
- 登记值与实际不一致时附一句「登记值=…」，不重写状态。

<a id="fn-arc02reasontext"></a>

#### `arc02ReasonText` — L7272
- 把 `disabled`/`take-over-off`/`archive-off`/`unsupported-host`/`plugin-disposed`/`pending-register` 翻成运维能照做的一句话。

### B 选区间（5 张）

<a id="fn-arc02scan"></a>

#### `arc02Scan` — L6693
- 扫一遍日志取三个位置：未闭合的 `compaction/start`（官方压缩锁，失败会故意留着）、当前打开的 turn 及其序号。
- 锁只报告不自动清：替官方开锁比加锁更危险。

<a id="fn-arc02tooldelta"></a>

#### `arc02ToolDelta` — L6724
- 一条 surface 事件对「未闭合工具调用」的增减：数助手消息里的 `tool-call` 内容块。
- **不数 `tool/call` 事件**——它是日志事件、不在 surface 上，宿主不一定发。

<a id="fn-arc02balancebefore"></a>

#### `arc02BalanceBefore` — L6737
- 切点之前的未闭合调用数；出现负数（结果找不到调用）返回 `-1`，调用方据此拒绝。

<a id="fn-arc02nodes"></a>

#### `arc02Nodes` — L6749
- `session.surface.nodes` 的只读副本（模型可见顺序）。

<a id="fn-arc02plan"></a>

#### `arc02Plan` — L6807
- **准入的唯一实现**。顺序：锁 → 当前请求边界 → 打开 turn 边界 → surface 第 0 节点 → 逐条查归档（类型可卸 / 行在 / `exact` / 有主 / 未到期）→ 尾部退回完整单位 → 区间内 `seq` 无缺 → 区间内无坏行 → 工具配对（surface 口径 + `arc_tool` 交叉核对）→ 同一身份。
- 一条一条按 `seq` 取，不按 `BETWEEN` 扫：surface 被替换过之后 seq 不再单调（指针 seq 最大却坐位置 0）。
- **开头连续的压缩指针直接跳过**（ARC-03）：指针是派生物，位置 0、`seq` 却最新；不跳的话它会成为区间第一个节点，而新起点往往比它更老，`[seqMin, seqMax]` 必然把它圈进去，取回时又当历史内容吐出来（`A3 → A2 → A1` 的套娃）。跳过的是**位置**，指针本身仍留在 surface 上。
- **中途撞上指针就停**（`checkpoint-in-range`）：正常流程里指针只出现在开头，但别的后端或人工构造的可能落在中间；跨过去等于把旧指针再归档一次。
- `bytes`/`tokens` 只累加非指针行（指针没被卸载，算进「已卸载体积」是虚报）；`events` 仍是区间内总行数，完整性靠它核验。
- 返回 `{ok, start, end, seqMin, seqMax, seqs, events, bytes, tokens}`，`events` 是**日志事件数**不是 surface 节点数。

### C 卸载与取回（6 张）

<a id="fn-arc02digest"></a>

#### `arc02Digest` — L6998
- 区间指纹：session + 两端 + 区间内每一行的 `digest`。

<a id="fn-arc02pointertext"></a>

#### `arc02PointerText` — L7012
- 指针正文：两行，第一行说清「这里少了什么、多少条、怎么拿回来」，第二行给 `ref=A<id>`。不写摘要——本批不做摘要。

<a id="fn-arc02pointermessage"></a>

#### `arc02PointerMessage` — L7016
- 指针消息本体，`source.kind = "compact-checkpoint"`（官方标记），`compactionId` 与 start/summary/end 一致。

<a id="fn-arc02unload"></a>

#### `arc02Unload` — L7042
- 写引用（同区间复用旧行并重置为 active）→ 三次 `session.append` 提交 → 返回官方形状的结果。
- 失败时：引用标 `invalid` + 尽力补一个带 `error` 的 `compaction/end`，不让事务把后续压缩永远锁住。
- `end` 写失败时抛「已卸载但关闭失败」：报成功是假话，报失败也是假话。

<a id="fn-arc02body"></a>

#### `arc02Body` — L7158
- `memory_expand("A<id>")` 的只读实现：校验归属（别人的引用报「没有」而不是「无权」）、`state`、行数与 `fidelity`，再逐条渲染。
- 任一条件不满足就整段不返回：不给半截原文。
- **指针行参与行数核对但不展开**（ARC-03）：它指向更早的归档，展开只会得到一句「上一段在 A4」，而 A4 可能已被删。标题写「其中 N 条归档指针未展开」，少了几条、为什么少，一眼能看到。
- 行数不含指针时才会「完整」；指针行或原始行被过期清掉，一律报 `原文不完整（N/M 条）`，不静默少给一段。

<a id="fn-arc02refstats"></a>

#### `arc02RefStats` — L7236
- 按状态数引用（active/invalid/total），从不抛错——doctor 只能降级，不能崩。

### D 引用维护（1 张）

<a id="fn-arc02invalidatestalerefs"></a>

#### `arc02InvalidateStaleRefs` — L7260
- 归档被清理后把不再完整的引用标 `invalid`（`reason=archive-cleared`）；不删行，doctor 要能说「这里曾经有一段取不回来了」。

### E 后端与注册（2 张）

<a id="fn-arc02backend"></a>

#### `arc02Backend` — L7361
- 三个入口与官方同构：`compactIfNeeded`（只在宿主已经要压时压安全前缀，不自建触发策略）、`compactNow`（打开 turn 时按 busy 抛错）、`compactRegion`（只接受与自动选择完全一致的区间）。
- 选不出区间返回 `null` 并只记一行「上次拒绝」，原因不变不重复刷日志。

<a id="fn-arc02register"></a>

#### `arc02Register` — L7435
- 绑 `probe` → 已注册则不重复抢 → 配置闸门（`enabled`/`takeOver`/`archive.enabled`/宿主能力）→ 标 `pending-register` → `setTimeout(…, 0)` 里再查一次槽位，空着才 `provide`。
- 身份（`backend`/`dispose`）**只在 `provide` 返回后**才写进记录：先写的话，`provide` 抛错时会把没坐上去的对象当成自己，从而把别人的槽位报成 `loom-arc02`。

### F 指针排除（ARC-03，2 张）

<a id="fn-arc02ischeckpoint"></a>

#### `arc02IsCheckpoint` — L6599
- 只有 `user/message` 才可能是指针；取 `data.source`，兼容 `data.message.source`（与 `arc02ToolDelta` 同口径）。
- `true` 的含义是「这是压缩的派生物，不是谁说过的话」：不能成为卸载对象，不能在取回时当历史内容展开。

<a id="fn-arc02ischeckpointsource"></a>

#### `arc02IsCheckpointSource` — L6608
- 只判 `source.kind === "compact-checkpoint"`，与官方 `COMPACT_CHECKPOINT_MARKER` 逐字相同；不 import `dsh-compaction`（本产物只依赖 `schemastery` 与 `dsh-tools`，为一句字符串加 peer 依赖不值得）。
- **不认文本**：用户手打一句一模一样的「〔此处 … ref=A1〕」仍是普通消息，照常归档、照常显示。测试 §31 锁住这一点。
