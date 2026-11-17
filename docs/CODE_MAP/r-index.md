<a id="region-index"></a>

# src/index.ts — 插件装配：apply() 把引擎、提示词、事件、定时维护接到宿主

> 源码：`lib/index.js` L16620–17133（514 行）· 2 个顶层符号（`textOf`、`apply`）；apply 内含多个内联机制，按机制另立卡
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

插件的**唯一入口**。宿主加载插件时调 `apply(ctx, config)`，它按顺序做：校验配置 → 探测工具名冲突 → 建 LLM 桥和 `MemoryEngine` → 建 `HookIndex` → 记运行版本 → 同步日记镜像 → 注册两套全局 section（协议 + 索引协议）→ 给每个会话挂三块 per-session 提示词 → 订阅事件采集对话 → 起定时维护 tick → 注册 16 个工具。

这一区的价值不在算法，而在**一堆「宿主不兜底」的防御**：提示词 `text()` 抛错会让整轮 turn 失败，所以每块都套了 `guardPrompt` 降级成空；装完不重启时老会话不会发 `agent/created`，所以主动扫一遍 live registry 补挂；工具名被别的插件占了会让整个 apply 回滚，所以开头就给人话报错。

## 顶层符号卡（2 张）

<a id="fn-textof"></a>

### `textOf` — L16628
- 把一个 model message 的 `content` 数组里所有 `type==="text"` 的块用 `\n` 拼起来并 trim。
- 事件捕获时从 `message.content` 取纯文本用；非 text 块（图片等）直接忽略。

<a id="fn-apply"></a>

### `apply` — L16638
主装配函数。执行顺序（这也是「插件装不好」时的排查顺序）：
1. `validateConfig(config)` → 建 logger → 定义 `rename`（全插件唯一的工具名改写出口）。
2. **撞名探测**：仅当 `toolPrefix===DEFAULT_TOOL_PREFIX` 时，遍历 `TOOL_SUFFIXES` 找被别的插件占了的 `memory_*` 名（用 `OWN_TOOLS` 排除自己），找到就 throw 一段中文提示（二选一/共存两方案），**不让插件半残运行**。
3. `toEngineConfig` + `createLlmBridge` + 解析 timezone（配置优先，否则 `Intl.DateTimeFormat().resolvedOptions().timeZone`，异常则 null）+ 解析 diaryRoot → `MemoryEngine.open`。
4. `new HookIndex(engine.store.db, {...config.index, locale}, () => engine.now())` —— 与主引擎**共用连接**，close 一起关。
5. 记 `runtime.version` / `runtime.previousVersion` 到 meta（升级是否真生效的证据，失败只 warn）。
6. 首次 `engine.syncDiary`；注册 `memory-loom:store` effect 负责 close。
7. 两套全局 section：`protocol`（order=protocolOrder）和 `index-protocol`（order+5），都 `interpolate:false` 且经 `rename`。
8. 建 `agentDisposers` / `turns` / `promptHealth` / `intakeAsks` 四个 Map。
9. 事件订阅：`agent/created`、`agent/disposed`、`session/event`；再主动补挂 live sessions。
10. 起定时 tick（`agent/turn-stopping` 触发 + `setInterval`）；首次强制 `refreshIntake`。
11. `registerTools(ctx, {...})`；日志收尾。

## apply 内的关键机制卡

<a id="fn-guardprompt"></a>

### `guardPrompt`（内联，apply 内）— L16863
- 三块提示词（persona/hooks/memory）的 `text()` 都套它：成功 → `notePromptSuccess` 清零并返回（memory 块额外拼 `degradeNotice`+`intakeNotice`）；抛错 → `notePromptFailure` 计数，返回空串（memory 块返回纯 `degradeNotice` 去前导换行）。
- 注释要点：宿主**不兜底** section/context 的 `text()`，这里抛一次整轮 turn 就 error 结束，且下次组装还会再抛，所以必须降级成空；宿主渲染时会 filter 掉空文本，不留空标题。

<a id="fn-prompthealth"></a>

### 提示词健康三件套 `promptHealth` / `notePromptFailure` / `degradeNotice` — L16753–16799
- `PROMPT_LABELS = ["persona","hooks","memory"]`，`PROMPT_NOTICE_AFTER = 3`。每 label 记 `{count, at, error, warnedAt}`；失败日志按 6 分钟节流（`now - warnedAt > 6e4`）。
- `failingBlocks` 挑连续失败 ≥3 的 label；`degradeNotice` 拼一段话塞进 memory 块，告诉模型「记忆暂时读不出来，别凭印象编，需要排查调 memory_doctor，不必每轮调」。任一 label 成功即 `delete` 清零，库恢复后提示自动消失。
- 空块没人看得见、模型失忆会照常编——这是「连续失败才出声、且只在唯一每轮都求值的 memory 块出声」的原因。

<a id="fn-intakenotice"></a>

### `intakeNotice`（内联，apply 内）— L16816
- 把「磁盘上有别的插件留下的记忆文件」变成一个**可回答的问题**：列出文件名 + 条数，给模型确切的两条调用（预览 / 导入 / 拒绝），由用户决定。
- 只提示 `rows !== null` 的可读文件；签名 `sig = path:bytes:mtime` 变了就是新问题（重置计数）。按**轮**（`turns` Map）不按渲染计数，否则一轮里三步渲染就花光三次机会；每会话最多 `INTAKE_NOTICE_TURNS` 次，`memory_doctor` 持续报告。
- 多文件时要求用户自己数编号（`example="清单里的编号"`），只有一份才写 `source=1`，防止导错。

<a id="fn-attachagent"></a>

### `attachAgent`（内联，apply 内）— L16860
- 每个会话挂三块：`persona`（systemPrompt.section, personaOrder）、`hooks`（context, indexOrder, required）、`memory`（context, memoryOrder, required）。hooks 块若 `loom_hooks` 没有 resident 行会先 `indexStore.rebuild` 再 render。
- disposer 存在 `agentDisposers`，`agent/disposed` 时统一清理并删 `turns` / `promptHealth` / `intakeAsks`。
- **热加载补挂**：`agent/created` 对已存在会话不会再发，所以 apply 末尾主动 `ctx.get("agents").list()` 逐个 attach；`agent/turn-stopping` 里再兜底一次（宿主没有 agents registry 时下轮补挂）。

<a id="fn-sessionevent"></a>

### `session/event` 订阅（内联，apply 内）— L16942
- `turn/start` → 记 `turns`；`request/context` → `engine.noteRoute`；`compaction/start` → `engine.emergencyFlush()`（压缩前 checkpoint WAL）；`user/message` / `assistant/message` → `textOf` 取文本后 `engine.recordMessage`（user 要 `source.kind === "user"`，以 `event.time` 为 createdAt）。
- `config.capture === false` 时只保留前三种控制事件，不采原文。整个 handler 包 try/catch，采集失败只 warn，不影响对话。

<a id="fn-tick"></a>

### `tick`（内联，apply 内）— L16997
- `closed` 或 `ticking` 时跳过（防重入）。依次：`engine.maintain()` → `refreshIntake`（6 小时一次）→ 若 `backup.enabled` 做快照（`snapshotStore` + `pruneSnapshots`，库空时跳过，记 `backup.lastAt`）→ 若 `index.rebuildMinutes>0` 且到点，重建所有有 hook 的身份 → 若 `consolidation.enabled` 遍历 `engine.dueSessions()` 跑 `engine.consolidate`（预算耗尽时按天 warn 一次）→ `engine.syncDiary(2)`（日记错误变化时 warn 一次）。
- 触发点：`agent/turn-stopping` 里 `completeTurn` 返回 due 时立刻 `tick()`；以及 `setInterval(maintenanceIntervalSeconds * 1e3)`（timer `unref()`）。
- `consolidation.enabled=false` 只跳过模型相关步骤，capture / maintenance / hook 索引照跑，L0 仍落盘。

## 几张卡合起来实现什么

`textOf` 把宿主消息变成纯文本供采集；`apply` 是总装线；`guardPrompt` + 提示词健康三件套保证「一块记忆读不出来不拖垮整轮，且失忆会被说出来」；`intakeNotice` 把导入变成一个有限次、可回答的提问；`attachAgent` 管每会话三块提示词的挂载与热加载补挂；`session/event` 采集对话；`tick` 把所有周期性维护串成一条防重入的链。

一句话：**把无状态的零件装成一个有生命周期的插件，并为每一个「宿主不兜底」的地方准备降级路径。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 插件整个加载失败、报工具名被占 | `apply` 第 2 步撞名探测 | 用默认前缀且 `ctx.tools.get` 命中非 `OWN_TOOLS` 就 throw；改前缀或卸掉冲突插件 |
| 装上后没重启，老会话看不到记忆 | `attachAgent` 末尾的 live registry 补挂 | 老会话不发 `agent/created`；这段靠 `ctx.get("agents").list()`，宿主没 registry 时靠 `turn-stopping` 兜底 |
| 某轮 prompt 直接 error | `guardPrompt` / 提示词健康三件套 | 正常应降级成空块；若还 error，看 `notePromptFailure` 的 warn 原文 |
| 模型不知道自己失忆、照常编 | `degradeNotice` 的触发条件 | 要连续失败 3 次才出声，且只挂在 memory 块；没到次数或没挂在每轮求值的块上就看不到 |
| 导入提示一直问 / 一次都不问 | `intakeNotice` 的 `INTAKE_NOTICE_TURNS` 和 `sig` | 按轮计数；pending 集合变了会重置次数；文件 `rows===null`（读不出）时直接不提示 |
| 升级后行为没变 | `apply` 第 5 步 `runtime.version` + doctor 第一行 | 没重启时新代码根本不执行；两个版本号不一致就是没重启 |
| 到日子没来问 / 没整合 | `tick` + `completeTurn` 的 due 判断 | 要 `pendingL0>0 && tokenCount>=triggerTokens` 才 due；定时 tick 也会扫 `dueSessions` |
| 对话没进库 | `session/event` 的 `config.capture` 与 `textOf` | capture 关了或消息 `source.kind!=="user"` 都要跳过；文本为空也跳过 |

## 已知边界 / 不碰的地方

- 全区是「胶水」，几乎不实现算法；算法在各 engine/*.ts。改这里要先确认是不是真的装配问题，而不是底层函数问题。
- 工具名改写只有 `rename` 一个出口（`textTool` + section text 都经它）；新增面向模型的文本务必经它，否则共存前缀下会漏改。
- 三块提示词的 order（persona/index/memory/protocol）决定模型看到记忆的顺序；排序问题优先查配置而不是改这里。
- tick 的备份、索引重建、整合各自有独立开关和节流；调频率改 config，不要改这里的判断。
