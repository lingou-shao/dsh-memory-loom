<a id="region-persona"></a>

# src/engine/persona.ts — 人设分区与写入权限

> 源码：`lib/index.js` L11343–11519（177 行）· 4 个函数符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

人设不是一大段提示词，而是**五个带独立权限的分区**（identity / voice / values / boundaries / relationship）。每个区有 `editableBy`（master / ai / both / none）、`locked`、`source`；每次写入都留 history 和 audit。

核心是 Q15–Q17 的权限规则：**AI 不能新建区、不能改锁定区或 master-only 区、改任何区都要带证据；主人解锁要二次确认。**

## 小功能卡（4 张）

<a id="fn-defaultzones"></a>

### `defaultZones` — L11345
- 新库的五个预设分区及默认文本：
  - `identity`（master 锁）：名字年龄背景由用户设定，未设定不编造；
  - `voice`（ai 可改）：自然具体、不客服腔、不假装感官；
  - `values`（ai 可改）：诚实、不编造共同经历；
  - `boundaries`（master 锁）：不泄隐私、不替用户做重大决定、不因关系好放弃提醒风险；
  - `relationship`（both）：可有自己的判断和情绪但不越界。
- 前四区文本是本产品的性格骨架，改它等于改所有用户看到的默认助手。

<a id="fn-seedpersona"></a>

### `seedPersona` — L11390
- 库首次打开时安装预设分区：**已有任何分区就整段跳过**（`personaZones().length > 0` return）。所以默认文本改了不会覆盖用户已改过的库。

<a id="fn-writepersona"></a>

### `writePersona` — L11399
- 人设写入的唯一入口，按来源和分区状态决定放行。拒绝时返回 `{ok:false, reason, zone}`：
  1. 文本空 / >800 字 → 拒；
  2. 新建区：`ai` 拒（AI 不能新建），`master` 建（editableBy master、未锁、source master）+ history + audit；
  3. `overlay:true`（给某个身份的临时覆盖）：AI 不能改 master/none 区；写 `upsertPersonaOverlay`，history 标 `source:overlay`；
  4. 常规改 AI：锁定区拒、master/none 区拒、**没带 `evidenceIds` 拒**（AI 改人设必须附证据）；
  5. 常规改主人：锁定区必须 `confirmUnlock === true` 才放行。
- 放行则 upsert 分区、写 history（记前值→后值）、audit。

<a id="fn-setlock"></a>

### `setLock` — L11499
- 锁/解锁一个区。**解锁（locked→false）必须 `confirmed === true`**（Q17 二次确认）；上锁不需要。写 audit。

## 几张卡合起来实现什么

`defaultZones` + `seedPersona` 定义并首次安装五个分区；`writePersona` 是带权限判定的唯一写入口（空/长度/新建/overlay/AI 证据/锁定二次确认六道门）；`setLock` 单独管锁状态。**它把「助手是什么样的人」变成可审计、可回滚、按身份隔离的结构化数据。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 改了默认人设但老用户没变化 | `seedPersona` 的 `length > 0` 早退 | 已有分区就不重装，改默认只影响新库 |
| AI 改不动某个区 | `writePersona` 的三道 AI 门（locked / editableBy / evidenceIds） | 最常见是没带证据；这是刻意要求，不是 bug |
| 主人解锁失败 | `setLock` 的 `confirmed` | 解锁必须二次确认，上锁不用 |
| 历史记录对不上 | `writePersona` 写 history 的时机（前值→后值） | overlay 和常规更新分别标不同 source |

## 已知边界 / 不碰的地方

- 本区不改提示词本身，改的是**人设数据**；提示词怎样读这些区在 `render.ts` / `index.ts`。
- `overlay` 是按 identity 的临时覆盖，与主分区分开存（`persona_overlays` 表），合并身份时见 `roles.ts` 的 `mergeIdentities`。
- 权限规则是安全边界（和 roles 一样），别为图方便放宽「AI 改人设要证据」。
