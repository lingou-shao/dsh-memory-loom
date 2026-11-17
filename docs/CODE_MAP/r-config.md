<a id="region-config"></a>

# src/config.ts — 配置校验与默认值来源

> 源码：`lib/index.js` L1035–1335（301 行）· 3 个函数符号（另有 5 组关键常量）
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

这里是**「插件配置 → 引擎配置」的唯一通道**。三件事在此定型：

1. `Config$1` 用 schemastery 把宿主传入的配置校验、补默认值；
2. `toEngineConfig` 把它**显式白名单**地摊平成引擎吃的策略对象；
3. `validateConfig` 补 schema 表达不了、但错了会静默变味的约束（时区、预算大小、工具名前缀）。

同时它还管**工具命名**：15 个工具后缀是单一数据源，`renameToolNames` 在三个边界把默认前缀换成用户配置的前缀，避免和别的记忆插件撞名。

## 小功能卡（8 张）

<a id="fn-defaults"></a>

### `defaults` — L1036
- 模块加载时执行一次 `defaultEngineConfig()` 得到的默认对象。后面整个 schema 的 `.default(...)` 都引用它，**不是各写一份字面量**。
- 改默认值要去 `src/engine/types.ts` 的 `defaultEngineConfig`，这里只是它的实例。

<a id="fn-indexdefaults"></a>

### `indexDefaults` — L1039
- 钩子索引层的默认值，特意放在这里和主配置同源（`hooksBudgetTokens:300`、`maxHooks:16`、`minHookScore:.3`、`expandBudgetTokens:4000` 等 8 项）。
- 注释写明「kept beside the config for single sourcing」——和 `defaults` 一样是单一来源，`Config$1` 的 `index` 段从这里取默认值。

<a id="fn-toolsuffixes"></a>

### `TOOL_SUFFIXES` — L1063
- 15 个工具名后缀，按注册顺序：**共享给三处**——`apply()` 里的撞名检测、下面的 `renameToolNames`、工具注册表本身。
- 注释点明不写第二份拷贝的原因：否则提示词还在叫模型调 `memory_search`、注册的工具却已是 `loom_search`，而 drift 是静默的。
- 加工具时**必须同时改这里**，否则改名/撞名两路都会漏掉它。

<a id="fn-owntools"></a>

### `OWN_TOOLS` — L1090
- 一个 `WeakSet`，记「本进程注册过的工具定义」。
- 撞名守卫要答的是「这个名字是不是**别人**占了」；没有它，同进程第二次 `apply()`（热重连、插件列两遍）会把自己的工具当成冲突报出来——注释称这是「用户最不该误看到的一条消息」，因为它会让人去卸一个根本没装的插件。

<a id="fn-renametoolnames"></a>

### `renameToolNames` — L1105
- 把字符串里的默认前缀 `memory_` 换成配置前缀。默认前缀或空串直接原样返回。
- 只在**三个边界**调用（工具定义的 name+description、每段提示词的 `text()`、每个工具的返回值），而不是散落在工具名出现的 21 处——这样新增工具名自动被覆盖。
- `memory_edges`（表名）和 `memory_loom`（本就不发出的名字）不在后缀表里，原样穿过。

<a id="fn-configschema"></a>

### `Config$1` — L1111
- schemastery 的 `z.object`，整个插件配置的形状与默认值。分组：`path` / `ownerName` / `locale` / `timezone` / `capture` / `toolPrefix` / `maintenanceIntervalSeconds`，加 `l0`、`consolidation`、`segmentation`、`decay`、`emotion`、`retrieval`、`roles`、`backup`、`privacy`、`prompt`、`diary`、`index` 十二个子对象。
- 大量字段的 `.default(...)` 指向 `defaults` / `indexDefaults` 的同名项，改默认值只需动源头。
- `retrieval` 段最长，收了所有召回旁路的开关与阈值；`eventBody` 系列四个字段（`eventBody` / `eventBodyWeight` / `eventBodyMaxCover` / `eventBodyMinGain` / `eventBodyPenalty`）在 schema 里都允许非零，但默认按 §126 关着。

<a id="fn-toengineconfig"></a>

### `toEngineConfig` — L1272
- 把校验后的插件配置摊平成引擎策略对象。**关键在它是显式白名单**：大多数段用 `...config.xxx` 展开，但 `consolidation`、`privacy` 是逐字段挑出来的。
- 注释专门警告：`aliasCount: 0` 这类若漏出白名单会以 `undefined` 到引擎、静默回退成 3，于是提示词又去要别名——部署方关掉的功能会自己回来。`aliasCount` / `batchSize` 两个字段紧跟在警告后面，就是曾经差点漏掉的那些。
- `privacy` 里显式补了 `crossIdentityRaw: false`（schema 里没有这个键），即「跨身份读取不返回原文」是引擎侧硬编码，不开放配置。

<a id="fn-validateconfig"></a>

### `validateConfig` — L1321
- 载入时跑一次，补 schema 表达不了的四条约束：
  1. `path` 非空；
  2. `timezone` 非空时必须是通过 `isValidTimeZone` 的 IANA 时区；
  3. `retrieval.hardCapTokens >= retrieval.budgetTokens`；
  4. `consolidation.maxRunSeconds > consolidation.itemTimeoutSeconds`（注释旁边就是 T05 的「到点停下」修复，这两个值的关系直接决定 deadline 是否还给单条留时间）。
  5. `toolPrefix` 必须匹配 `TOOL_PREFIX_PATTERN`（小写字母开头、只含 a-z/0-9/_）——否则 SDK 调不到这个工具，而表现是「工具不见了」而不是配置错。
- 抛错发生在加载期，不是运行时第一次调用，属于「坏部署当场_fail_」。

## 几张卡合起来实现什么

`Config$1` 定形状与默认值 → `validateConfig` 挡住会静默变味的组合 → `toEngineConfig` 白名单摊平成引擎策略；另一侧 `TOOL_SUFFIXES` + `OWN_TOOLS` + `renameToolNames` 管工具命名。**这一区不读库、不碰模型，只把外部输入变成内部不变量。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 改了配置字段但引擎没反应 | `toEngineConfig` 的白名单 | 字段没列进去就以 `undefined` 到引擎、静默回退默认值（`aliasCount: 0` 就是这么变回 3 的） |
| 提示词喊的工具名和注册表对不上 | `TOOL_SUFFIXES` 是否漏了新工具 | 改名只在后缀表覆盖的三处生效 |
| 同进程热重连后报「工具名被占用」 | `OWN_TOOLS` | 守卫没把自己排除，会把自己的工具当外部冲突 |
| 部署加载就抛错 | `validateConfig` 五条约束 | 都是 schema 管不到、但错了更危险的组合；对照报错文案逐条查 |
| 想改默认值 | `src/engine/types.ts` 的 `defaultEngineConfig`，不要改 `Config$1` 里的 `.default` | 默认值在这两处是同源引用，改一处另一处跟着变；改错地方会出现两份真相 |
| 时区配了却像没生效 | `isValidTimeZone` 在 `time.ts` | 本区只做合法性校验，真正的换算全在 `time.ts` |

## 已知边界 / 不碰的地方

- 本区是**纯配置**：不读库、不调模型、无时钟。改完用固定 config 对拍 `toEngineConfig` 的输出即可。
- `prompt` 段的四个 `Order` 值是注入顺序，不在本区消费；改它们要看 `src/engine/index.ts` 的注入逻辑。
- `roles.promotionVisits` 在 `defaultEngineConfig` 里注明是保留字段、没有读取方；不要对用户承诺它有意义。
