# next/ —— 新骨架（第一批）

这是全插件重写的**独立源码目录**。它与旧版并存：旧版 `src/` → `parts/` → `lib/index.js`
一个字节都没动，`next/` 不参与旧构建，也不被旧 CI 收集。

- 旧版基线：`6d11c44`（`feat/testmode-port-01`）
- 本批目标：可编译、可初始化/关闭、依赖方向可机器检查、关键能力可替换
- 本批**不做**：检索/Embedding/抽取/整合算法、数据库迁移、工具注册

---

## 1. 目录与职责

```
next/
├─ src/
│  ├─ domain/                   纯业务：错误族、品牌 ID、访问判据、记忆形状
│  │  ├─ errors.ts              8 类错误（含 NotImplementedYet 携带 TODO 清单）
│  │  ├─ ids.ts                 IdentityId / SessionId 品牌类型 + 空值拒绝
│  │  ├─ access.ts              mayRead / mayWrite（读可 master，写永不越权）
│  │  └─ memory.ts              RawTurn / MemoryLayer / LayerRef / Budget
│  ├─ application/
│  │  ├─ ports/                 10 个接口（唯一允许被替换的边界）
│  │  ├─ use-cases/
│  │  │  ├─ record-turn.ts      ✅ 唯一完整实现的用例
│  │  │  └─ recall.ts           ⛔ 仅契约，调用即 NotImplementedYet
│  │  ├─ services.ts            LoomServices（装配后的全部依赖面）
│  │  └─ runtime.ts             ✅ 三态生命周期 + 幂等 stop
│  ├─ infrastructure/           适配器（可以 import node: 与外部包）
│  │  ├─ sqlite/connection.ts   ✅ 只读打开旧库 + 版本记录（绝不建库/迁移）
│  │  ├─ queue/in-memory-queue.ts ✅ 并发/FIFO/取消/空转等待/幂等关闭
│  │  ├─ logging/               ✅ ConsoleLogger（JSON 行 + 脱敏） / InMemoryAudit
│  │  ├─ embedding/unconfigured.ts  ⛔ 抛 Unavailable
│  │  ├─ llm/unconfigured.ts        ⛔ 抛 Unavailable
│  │  └─ placeholder/unimplemented.ts ⛔ 仓储/关键词/向量/融合全部抛 NotImplementedYet
│  ├─ composition/              唯一装配点（config + container）
│  ├─ host/dsh/                 唯一认识 DSH 的地方（plugin + logger 适配）
│  └─ index.ts                  公开导出面（很小）
├─ tools/                       构建 / 依赖检查 / 测试入口
└─ test/                        6 个文件、37 个用例（含真实 cordis 集成）
```

## 2. 依赖规则（机器可判，`tools/architecture.mjs`）

```
domain ← application ← infrastructure ← composition ← host
```

| 规则 | 内容 | 由谁守 |
|---|---|---|
| R1 | 只允许依赖更底层；`application` 不得直接依赖 `infrastructure` | architecture.test |
| R2 | `domain` 不得 import `node:` 或任何外部包 | architecture.test |
| R3 | `application` 不得 import `node:` 或宿主包 | architecture.test |
| R4 | `infrastructure` 不得依赖 `host` | architecture.test |
| R5 | 无循环依赖 | architecture.test |
| R6 | `host` 只能经由 `composition` 进入业务层 | architecture.test |

旧版做不到这件事的根因：27 个文件共享同一顶层作用域、0 个 `export`、只有 6 条
`import type`，依赖方向只能靠人记（`assemble-bundle.mjs:5-7` 自述"不是拆模块"）。
新骨架是真 ESM，因此规则可以写成断言。

## 3. 接口契约（10 个 port）

| Port | 关键约束 |
|---|---|
| `MemoryRepository` | 读方法的第一个参数是 `AccessScope` 而不是 `identityId`；区间读取返回行数不符必须抛错 |
| `KeywordIndex` | 暴露 `tokenizerVersion`：token 列是数据格式，改分词器等于改格式 |
| `EmbeddingProvider` | `dim` 构造期固定；`id` 带模型与维度；批量唯一入口；不得返回零向量 |
| `VectorIndex` | 每行带 `modelId`/`dim`；`search` 的第一个参数是身份，跨身份检索在本层**不可表达** |
| `LanguageModel` | 只做一次补全（system + prompt），不含工具/多轮 |
| `Ranker` | 入参是"已排序列表"，不是原始分数；**本批不选算法**（加权和与 RRF 共用契约） |
| `TaskQueue` | `start / submit / drain / close` 四段式；任务必须接受 `AbortSignal` |
| `Clock` | `now()` + `timeZoneOf(sessionId)`；时区来源是显式映射，不用机器时区 |
| `AuditSink` | 同步写入；授权与导出类操作"审计失败即业务失败" |
| `Authorizer` | 唯一可信 scope 生产者；不可信时抛 `Unauthorized`，**不得回落 master** |

## 4. 旧版功能 → 新版模块（初步映射）

| 旧版 | 新版 | 本批状态 |
|---|---|---|
| `src/index.ts` 的 `apply` + `ctx.effect` | `host/dsh/plugin.ts` + `application/runtime.ts` | ✅ 可初始化/关闭 |
| `config.ts`（100+ 键） | `composition/config.ts`（6 键） | 最小集；旧键未迁移 |
| `engine/store.ts`（126 方法、154 条 SQL） | `ports/memory-repository` + `infrastructure/sqlite` | 契约✅ / 实现⛔ |
| `engine/retrieval.ts` 的 `recall()`（~490 行） | `use-cases/recall` + `ports/{keyword,vector,ranker}` | 仅契约⛔ |
| `engine/text.ts` 分词 / FTS | `ports/keyword-index` | 契约✅（含版本约束） |
| `engine/consolidate.ts` 抽取/裁决 | （待 LLM 批次） | 未开始 |
| `engine/render.ts` 预算装配 | `domain/memory.ts#Budget` | 仅类型 |
| `engine/roles.ts` 身份与合并 | `domain/access` + `ports/authorizer` | 判据✅ / merge⛔ |
| `arc02.ts` / `archive.ts` | （待 Archive 模块） | 未开始 |
| 维护任务挂在 turn 钩子上 | `ports/task-queue` + 进程内实现 | 队列✅ / 任务内容⛔ |
| `tools.ts` 的 17 个工具 | （本批不注册） | 刻意空 |
| `index-layer.ts`（30 条裸 SQL） | （待 `KeywordIndex` 实现） | 未开始 |
| `host.ts` 的 `LlmFn` | `ports/language-model` | 契约✅ / 未接入 |

## 5. 明确未实现的东西（都会抛错，不会假装成功）

| 能力 | 抛什么 | 清单在哪 |
|---|---|---|
| 仓储读写 | `NotImplementedYet` | `PENDING_CAPABILITIES.repository` |
| 关键词索引 | `NotImplementedYet` | `...keyword` |
| 向量索引 | `NotImplementedYet` | `...vector` |
| 融合 | `NotImplementedYet` | `...ranker` |
| 检索编排 | `NotImplementedYet` | `RECALL_PIPELINE_TODO`（7 步） |
| Embedding | `Unavailable` + `health().ok=false` | `UnconfiguredEmbedding` |
| LLM | `Unavailable` + `health().ok=false` | `UnconfiguredLanguageModel` |
| 授权 | `Unauthorized` | `refusingAuthorizer` |

空数组、空字符串、"成功但没做事"一律禁止——那会把"没实现"伪装成"查过了没有"。

## 6. 命令

```bash
node next/tools/build.mjs --check    # 只类型检查（strict，0 错误）
node next/tools/build.mjs            # 编译到 next/dist（32 源文件 → 64 产物）
node next/tools/architecture.mjs     # 依赖方向 / 分层 / 无环（32 文件，107 条边）
node next/tools/test.mjs             # 构建 + 37 个用例（Node 22.23.4 与 24.22.1 均通过）
```

## 7. 尚未确定的决策

| # | 决策 | 影响 |
|---|---|---|
| D1 | 宿主 LLM 适配是否提供 `embed` | 决定云端 Embedding 自建 HTTP 还是复用宿主 |
| D2 | 旧版 42 个 `retrieval.*` 键如何迁移（全留/收敛/分组） | 兼容性 vs 可维护性 |
| D3 | 旧库写连接何时开放（v13 迁移批次） | 本批只读是刻意的 |
| D4 | 模块粒度：11 个逻辑模块还是更粗 | 影响后续拆分成本 |
| D5 | 工具命名：接管 `memory_*` 还是新前缀 | 决定模型侧兼容策略 |
| D6 | `Ranker` 首个实现：加权和 还是 RRF | 需真实语料回归才能定 |
| D7 | 审计落表（`audit`）还是进程内环 | 当前是环，容量 256，丢弃计数可见 |
| D8 | 目录名 `next/` 与最终切换方式（`main` 指向、包名） | 切换批次再定 |
| D9 | 同一 session 换绑身份（旧版 P1）的语义 | 混合 session 的整合/清理都依赖它 |
| D10 | 向量存储 A（纯 JS 余弦）还是 B（`sqlite-vec`） | 先 A 再量收益 |

## 8. 兼容承诺（本批）

- 旧版 `src/`、`parts/`、`lib/`、`test/`、schema、CI、`package.json` **零改动**；
  `build.mjs --check` 仍逐字节一致（sha `8deddd2b…`），`typecheck.mjs` 仍 0 错误。
- 新版不改任何旧配置键的含义；它有自己的 `Config`，两套 schema 并存。
- 新版不打开写连接、不迁移、不创建库。
