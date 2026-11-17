<a id="region-roles"></a>

# src/engine/roles.ts — 身份归属、认领审核、删除权限

> 源码：`lib/index.js` L8405–8602（198 行）· 8 个函数符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

管三件事：**会话绑到哪个身份**、**访客自报身份后主人怎么审核**、**谁能删谁的数据、谁能跨身份读**。核心权限判断都在这里，是「多用户隔离」这一层规则的集中地。

身份有三态：`master`（主人）/ `friend`（审核通过的熟人）/ `visitor`（未识别访客）。新会话默认绑 master；访客认领后进入 `pending_review`，只有主人能 approve。

## 小功能卡（8 张）

<a id="fn-identityforsession"></a>

### `identityForSession` — L8415
- 会话首次使用时创建绑定。已有 session 返回其身份（取不到就回退 master）；没有就 `upsertSession(sessionId, "master", now, timezone)` 并绑 master。
- 即：**默认一切都是主人**，身份要靠显式认领流程才改变。

<a id="fn-claimidentity"></a>

### `claimIdentity` — L8426
- 访客自报身份（Q61）：插入一条 claim（`claimedIdentity: null` 待定），把申请者身份状态设为 `pending_review`，metadata 记 `claimedName`，写 audit `identity.claim`。
- **批准权只在主人**，申请者自己改不了。

<a id="fn-mergeidentities"></a>

### `mergeIdentities` — L8453
- 把 `fromId` 的所有层迁到 `toId`：直接 SQL 改 `l0` / `facts` / `events` / `sessions` / `diary` 的 identity_id，`persona_overlays` 用 `UPDATE OR IGNORE`（避免目标已有同区 overlay 冲突）。来源身份标记 `status:"merged"` + `mergedInto`、`purgeAt: null`。
- 返回迁移行数 `{l0, facts, events}`。**这是少数几个本区直接写 SQL 的地方**（其余走 store 方法）。

<a id="fn-reviewclaim"></a>

### `reviewClaim` — L8480
- 主人裁决 claim。驳回：申请者回 `active`。批准：若已有同名 active friend 就 `mergeIdentities` 合并过去，否则把申请者提升为 friend（改名、清 purgeAt）。
- 非 pending 的 claim 返回 `rejected`。

<a id="fn-requestdeletion"></a>

### `requestDeletion` — L8528
- 两种删除语义（Q20/Q43/Q62）：
  - **visitor 立即删**：raw turns + facts 删除，`keepFacts:true` 时改为 `markVisitorFacts` 留暗，印象层保留；
  - **friend 宽限期**：facts 置 `pending_delete` + `weight:0`，l0 设 `purge_at = now + pendingDeleteDays`，metadata 记删除时间/期限，到期才硬删。
- 主人可以立即抹掉访客。写 audit。

<a id="fn-markvisitorfacts"></a>

### `markVisitorFacts` — L8571
- `requestDeletion(keepFacts)` 的帮手：不删访客 facts，把 weight 压到 ≤0.4、evidence 标记 `fromVisitor:true`，让它留着但变暗。

<a id="fn-cancrossquery"></a>

### `canCrossQuery` — L8589
- 跨身份查询权限（Q21）：**只有 master**。一行判断，是检索层跨身份入口的守卫。

<a id="fn-isvisiblecrossidentity"></a>

### `isVisibleCrossIdentity` — L8596
- 跨身份的一条 fact 能不能给主人看：非 visitor 一律可见；visitor 的 fact 默认敏感，除非 `evidence.public === true`。
- 和 `canCrossQuery` 配套：前者管「能不能发起跨身份读」，后者管「读回来哪些行能显示」。

## 几张卡合起来实现什么

`identityForSession` 定默认身份 → `claimIdentity` + `reviewClaim` + `mergeIdentities` 走认领/审核/合并 → `requestDeletion` + `markVisitorFacts` 管删除的两种语义 → `canCrossQuery` + `isVisibleCrossIdentity` 管跨身份读写权限。**这套规则定义了「谁的数据谁能看能删」，是隐私承诺的代码落点。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 所有人都读到了同一个人的记忆 | `identityForSession` 的默认 master 绑定 | 不认领就都是 master；检查 session 绑定是否按预期 |
| 访客自己把自己升级成 friend | `claimIdentity` / `reviewClaim` | 批准权必须只在主人；claim 的 `claimedIdentity` 一直是 null 直到审核 |
| 删除后数据还在 | `requestDeletion` 的 visitor 立即删 vs friend 宽限期 | friend 是软删 + 到期硬删，删完当场查还在是设计 |
| 跨身份查询泄漏访客隐私 | `canCrossQuery` + `isVisibleCrossIdentity` | 两道分别管入口和行级可见性，缺一不可 |
| 合并身份后 overlay 冲突 | `mergeIdentities` 的 `UPDATE OR IGNORE persona_overlays` | 目标已有同区 overlay 时忽略来源，不会覆盖 |

## 已知边界 / 不碰的地方

- 本区**多数走 store 方法，但 `mergeIdentities` / `requestDeletion` 有直接 SQL**——改表结构时要同步看这里。
- 权限判断（`canCrossQuery` / `isVisibleCrossIdentity`）是**安全边界**，改之前先想清楚「谁能看到谁的话」，别只顾功能。
- `promotionVisits`（配置里那个字段）在这里**没有被读取**——晋升靠主人 approve，不靠访问计数，别往这里加。
