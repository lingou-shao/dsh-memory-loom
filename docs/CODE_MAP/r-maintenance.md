<a id="region-maintenance"></a>

# src/engine/maintenance.ts — 周期清理：到期、冲突、访客降级、稳定性、DLQ

> 源码：`lib/index.js` L8603–8772（170 行）· 2 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

`MemoryEngine.maintain()` 真正干的活。无状态函数，接收 `{store, config, now, pendingAccess}`，每轮 tick 跑一次，返回一个 report（计数 + DLQ 状态）。11 件事按固定顺序做，顺序本身有意义（如冲突扫描在到期之后，免得把刚被替代的行标成矛盾）。

## 小功能卡（2 张）

<a id="fn-runmaintenance"></a>

### `runMaintenance` — L8612
初始化 report（`expired/visitorL0Purged/factsPurged/l0Purged/demoted/accessed/deduped/conflicts/tracesPruned/dlq`），按顺序执行：

1. **删除承诺的后半截**：遍历身份，若 `metadata.deletionDeadline` 到期，调 `purgeIdentityLayers`（事件/偏好/日记/印象/覆写——这些没有 status 列，之前从没被删过），清掉 deadline 元数据，审计。之前 erase 只删 L0 和 facts，一半记忆仍可读。
2. **到期打标**：`expireDueFacts(now)` 给过期行打 `expiredAt`（不删除）。
3. **冲突扫描**：每身份 `scanContradictions(store, id, 3)`，旧行标 `disputed`、加 `CONTRADICTS` 边、审计。**只标记不裁决真伪**（降分 + 渲染「可能过时」），避免两条矛盾句以同等权威呈现让模型随便挑一条。
4. **访客清理**：到期的 visitor 清 L0（`purgeExpiredL0ForIdentity`）+ `markVisitorFacts`（事实打标压暗）+ 审计；有未整合 L0 时跳过（先整合再清）。
5. **全局 L0 到期清理** `purgeExpiredL0(now)`。
6. **事实宽限期到** `factsDueForPurge` → `purgeFact` + 审计。
7. **临时 friend 降级**：`provisional=true` 且超过 `demotionDays` 没活跃 → 降成 visitor 并设 purge 时限。
8. **访问转稳定性**：遍历 `pendingAccess`（`noteAccess` 攒的），每条访问 `boostedStability(stability, retrievalBoost, stabilityMax)`，写回 `markAccessed`，然后 clear。
9. **去重扫描**：距上次 ≥ `DEDUP_SWEEP_DAYS=30` 天时跑 `sweepDuplicates`，写 `dedup.sweptAt`。
10. **轨迹清理**：`pruneTraces(now - TRACE_RETENTION_DAYS*864e5)`（14 天）。
11. **DLQ 状态**：`deadJobCount` / `oldestDeadJobAt`；数量 ≥ `dlqItems` 或最老 ≥ `dlqDays` 则 overflow，每天最多记一次 `dlq.overflow` 审计（不重试，只让人看见）。

<a id="fn-sweepduplicates"></a>

### `sweepDuplicates` — L8740
- 对每身份取最近 200 条事实，双重循环找 **kind 相同 且 `jaccard(text) >= .8`** 的对；保留较老一条、把另一条标 `superseded`（weight=.5）+ 加 `SUPERSEDES` 边 + 给保留方一次稳定性奖励。
- 只处理两条都 `active` 的；30 天一次，在「最近、高风险」区域做，不在全库做。有合并才写 `dedup.sweep` 审计。

## 几张卡合起来实现什么

`runMaintenance` 是一条有序的清理流水线，把「写入期攒下的待办」一次性兑现：到期降权、矛盾标记、访客/删除到期清理、临时身份降级、检索访问转稳定性、近似重复合并、轨迹裁剪、死信告警。`sweepDuplicates` 是其中的去重子程序。

一句话：**把散落在各表里的状态列按时间推进一遍，保证「该弱的弱、该删的删、该问的还问得动」，而不碰用户正在说的话。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 删了身份但事件/偏好还在 | 第 1 步 `purgeIdentityLayers` | 这些表没有 status 列，erase 的另一半在这里；deadline 元数据被清掉说明跑过 |
| 两条矛盾都显示成当前事实 | 第 3 步冲突扫描 | 旧行应标 disputed；`scanContradictions` 在 retrieval.ts，本区只落标 |
| 问过的计划不再重问 | `markPlanNudged`（store）/ 本区不动它 | `nudged_at` 是重问锚，加过 `AND nudged_at IS NULL` 就会锁死；本区不改它 |
| 被检索到的事实反而不抗衰减 | 第 8 步访问转稳定性 | 依赖 `noteAccess` 往 `pendingAccess` 攒数；热路径没调 `noteAccess` 就不会增长 |
| 库越来越大、轨迹没清 | 第 10 步 `pruneTraces` | 只看 14 天前的；`now` 是虚拟时钟时按会话时钟算 |
| 死信没人知道 | 第 11 步 DLQ overflow | 只审计告警不自动重试；`dlqItems`/`dlqDays` 由 config 给 |
| 近似重复反复出现 | `sweepDuplicates` 的 jaccard .8 / 200 条上限 | 30 天才扫一次，且只看最近 200 条、只处理都 active 的对 |

## 已知边界 / 不碰的地方

- 本区**不删除活跃记忆**：到期是打 `expiredAt` 降权，删除要过 `pending_delete` 宽限期；只有访客/删除请求/轨迹/死信是硬删。
- 顺序有依赖：冲突扫描在到期之后、访客清理在未整合检查之后。重排可能引入误判或漏整合。
- 稳定性增长用 `boostedStability`（decay.ts）而不是重置时钟；这是「被检索也算一次加强」的兑现处。
