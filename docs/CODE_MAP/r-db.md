<a id="region-db"></a>

# src/engine/db.ts — 建表与迁移：schema v10、FTS5、WAL

> 源码：`lib/index.js` L1336–1963（628 行，绝大部分是 DDL 字符串）· 4 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

一个**纯 schema 层**：`openDatabase` 开连接、设 PRAGMA、调 `migrate`；`migrate` 先无条件跑一遍 `SCHEMA`（全是 `CREATE ... IF NOT EXISTS`），再按版本补列、重建 FTS。所有业务 SQL 都不在这里（在 store.ts）。

三个关键版本号：`SCHEMA_VERSION = 10`（磁盘格式）、`BUILD_VERSION = "0.2.79"`（代码自身，写死给 doctor / CI 比对）、`ALIAS_FIELD_WEIGHT = 5`（facts_fts 第 4 列别名权重）。

表一览（20 张）：`meta`、`identities`、`sessions`、`l0` + `l0_fts` + `l0_due` + `l0_vocab`、`facts` + `facts_fts`、`events` + `events_fts`、`event_facts`、`memory_edges`、`narrative`、`impressions`、`diary`、`persona_zones` / `persona_overlays` / `persona_history`、`preferences` + `preferences_fts`、`identity_claims`、`audit`、`usage_daily`、`jobs`、`traces`。

## 小功能卡（4 张）

<a id="fn-opendatabase"></a>

### `openDatabase` — L1788
- 非内存库先 `mkdirSync(dirname(path))`。`new DatabaseSync(path)`。
- PRAGMA：`journal_mode=WAL`（**失败则退回 DELETE**，因为网络盘/某些 FUSE/公司漫游目录不支持共享内存，抛错会让整个 profile 在第一轮之前垮掉），`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`。
- 最后 `migrate(db)` 并返回连接。

<a id="fn-ensurecolumn"></a>

### `ensureColumn` — L1820
- `PRAGMA table_info(table)` 看列在不在，不在就 `ALTER TABLE ADD COLUMN`（SQLite 只改文件头，大表上很便宜）。返回是否真的加了。
- 所有 v1 之后新增的列都靠它补；`CREATE TABLE IF NOT EXISTS` 不会动老库。

<a id="fn-migrate"></a>

### `migrate` — L1826
按 `PRAGMA user_version` 逐段补：
- 无条件 `db.exec(SCHEMA)`。
- v2：facts/events 的 `aliases` 列。
- v3：facts 的 `due_from`（窗口起点；没有它「下周一」和「下周」一个样）。
- v4：`nudged_at` / `resolved_at` / `outcome`（计划结局；注释强调 `nudged_at` 是**重问间隔的锚**不是一次性闩锁）。
- v5：`subject`/`attr`/`value` 槽位 + `facts_slot` 索引（**索引必须在这里建不能在 SCHEMA**，因为 SCHEMA 跑时列还不存在，会抛错让老库打不开）。
- v6：`l0_fts` 已由 SCHEMA 建好，`INSERT INTO l0_fts VALUES('rebuild')` 回填内容（FTS5 外部内容表只能靠触发器填充，老库没经历过写入）。
- v7：别名单独一列——drop 三触发器 + 表，逐行重算 `tokens`（去别名）/ `alias_tokens`（只放别名），重建索引 + rebuild。**不做这步的话 rebuild 会把旧的混合索引原样搬回，迁移看着成功行为没变。** 根据 BM25F（别名是锚文本不是正文）。
- v10：`events.body` + 四列 `events_fts` 重建（列数变了 `CREATE IF NOT EXISTS` 会跳过旧表，rebuild 也按旧列数读）；DDL 在这里重写一遍而不是引用 SCHEMA——迁移是那一刻的快照，以后改 SCHEMA 不该改变它在旧库上做过的事。若 `body` 列是新加的（`eventBody=true`）也 rebuild。
- 最后 `PRAGMA user_version = 10` 只往前进（打开更新版本写的库不能假装降级）。

<a id="fn-checkpoint"></a>

### `checkpoint` — L1957
- `PRAGMA wal_checkpoint(PASSIVE)`，try/catch 吞错。压缩前 / 关停前由 `emergencyFlush` / `close` 调用。

## DDL 里的关键口径（不是函数，但必须知道）

- **l0 两条 v8 索引**（L1456-1457）：`l0_session_pending(session_id, consolidated, id)` 解决整合入口从 id=0 逐行扫的 19ms 问题；`l0_turn(session_id, turn)` 解决 `#L` 区间翻轮号要扫完整会话。纯索引不改结果。
- **l0_due 表**（v8）：写侧 `rememberDue` 就算好的到期窗口，两套列（普通 `due_*` / 节日 `fest_*` 都可空）。附 `l0_due_ad` 触发器，原话被忘时缓存跟着删。**模板串里不能写反引号**（会提前闭合，node --check 才看得出来）。
- **l0_vocab**（v9）：`fts5vocab(l0_fts, 'row')` 只读词表，让文档频率 O(log n)（原来每次检索三十多次排序检索 71ms→词表常数级）。口径是整张表不认身份，多身份时 termDf 退回逐身份计数。
- **facts_fts 四列**（v7）：`tokens, text, tags, alias_tokens`，三个触发器 ai/ad/au 同步；权重 `5.0, 1.0, 2.0, ALIAS_FIELD_WEIGHT(5)`。
- **events_fts 四列**（v10）：`tokens, title, summary, body`；body 只进索引不进渲染。
- **traces**：`operation/channel/detail/duration_ms/error`，Q51 只记 id/分数/通道不记记忆正文。

## 几张卡合起来实现什么

`openDatabase` 建连接 + 设 WAL/降级 → `migrate` 用 `SCHEMA` + `ensureColumn` + 按版本重建 FTS 把任意旧库升到 v10 → `checkpoint` 在关键时刻把 WAL 落盘。

一句话：**磁盘格式的唯一真源；所有「升级后老库能打开且行为真的变了」都靠这里的分段迁移。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 升级后新索引/列没生效 | `migrate` 对应版本段 | `CREATE IF NOT EXISTS` 跳过旧对象；必须显式 drop + rebuild（v7/v10） |
| 老库打不开 | v5 索引的位置 | SCHEMA 先跑，列还不存在时 `CREATE INDEX` 会抛 |
| journal 模式是 DELETE | `openDatabase` 的 WAL try/catch | 网络盘/受限目录不支持共享内存，退回 DELETE 是设计，不是故障；doctor 会报「期望 wal」 |
| 搜索行为没变但 DDL 改了 | FACTS_INDEX_DDL / events_fts 重建 | 列数变了必须 drop+rebuild，否则 rebuild 按旧列数读 |
| 数据文件 schema 版本不对 | 末尾 `PRAGMA user_version` | 只往前进；doctor 第一行对照 `SCHEMA_VERSION` 和 `BUILD_VERSION` |
| 反引号导致迁移静默失败 | l0_due 的模板串注释 | 模板串里写反引号会提前闭合，运行期 ReferenceError 被 catch 吞成「到期区为空」 |

## 已知边界 / 不碰的地方

- `SCHEMA` 用 `IF NOT EXISTS` 是故意的：升级靠 `migrate` 的显式段落，不要往 SCHEMA 里塞「改列」逻辑。
- 每次改 FTS 列都要同时改三处：SCHEMA 的 DDL、v7/v10 迁移段落、`store.ts` 的 bm25 权重顺序。
- `BUILD_VERSION` 写死，改版要同步 `package.json` / README / release notes，否则 `check-docs.mjs` 红。
