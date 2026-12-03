# ARC-02：压缩后端（受限接管 `ctx.compaction`）

这份文档只讲一件事：本插件占用 DSH 的压缩服务之后，**谁在压缩、什么情况下不压缩、怎么退回去**。

## 1. 为什么是「接管」

`ctx.compaction` 在 DSH 里是单例服务（`dsh-compaction` 的 `Load one implementation per context`）。默认 profile 由官方 `dsh-compaction-basic` 占着，它会把「够长的一段历史」压成一段模型摘要——摘要不是原文，压过就取不回来了。

本插件的做法是：**只压能逐字取回的区间**。整段必须已经进 `arc_event`、`seq` 连续、`fidelity=exact`、工具调用与结果成对且都在段内、删除状态明确、不跨当前 turn、不碰 surface 第 0 个节点。任一条件不满足就停在它之前；一条都不满足就返回 `null`，`surface` 一个字节都不动。

这里的 `exact` 不是「序列化没抛错」，而是**逐值验过结构往返**：`Map`/`Set`、对象里值为 `undefined` 的成员、数组空位、`NaN`/`Infinity`、`Date`、类实例这类值 `JSON.stringify` 都不报错，但会悄悄换成另一副样子。写入归档时逐条扫描，再拿 `JSON.parse` 的结果与原值逐键比一遍；任何一处对不上就记成 `unserializable` 并写明原因，这一行所在的区间从此不进准入。

代价写在明处：上下文真的溢出时，如果找不到安全区间，就**没有任何压缩发生**，宿主会按上下文超限报错。这是「宁可少压，也不留下取不回来的洞」的代价。

## 2. 三个状态

`memory_doctor` 的「压缩后端」一行**每次现查** `ctx.get('compaction')`，报的是实际状态：

| 状态 | 含义 | doctor 表现 |
|---|---|---|
| `official-basic` | 官方 `compaction-basic` 占着槽位，本插件没有接管 | `·` 一行说明「未接管」 |
| `loom-arc02` | 本插件独占后端，只有可逐字取回的区间会被卸载 | `✓` 一行，附已卸载段数与失效段数 |
| `none` | 槽位是空的，没有任何压缩实现 | `✗` 一行，附原因（配置关闭 / 注册失败 / 归档关闭） |

`none` 不会被包装成 `official-basic`。槽位被第三方实现占着时报「其他实现（类名）」，也不冒充官方。

注册是延后一拍做的（不靠加载顺序抢服务），所以启动那一拍内会短暂报 `none（注册已排期，下一拍生效）`；注册失败则报 `✗` 并带 `register-failed` 原因。两种都不会被说成 `loom-arc02`。

## 3. 卸载长什么样

被卸下的区间换成一条 checkpoint 用户消息，形如：

```
〔此处 12 条事件（约 8 KB）已归档卸载：ref=A3〕
原文没有删除，需要逐字核对时用 memory_expand(ref="A3") 取回。
```

原文留在 `arc_event` 与 `arc_ref` 里，`memory_expand(ref="A3")` 按引用取回，分页规则和其他编号一致。

**取回是只读的**，重复取回幂等：不会重复注入，也不会第二次改 surface。官方没有「把一条指针展开回 N 个节点」的操作（`replace` 是 N→1），在 turn 中途把原文 `append` 回 surface 等于往对话里插一轮新的用户消息，风险高于收益，所以本批不做。

### 指针不会被再压一次

指针是压缩的**产物**，不是用户说过的话，所以：

- **不会进入下一次卸载**。`surface` 开头连续的 checkpoint 节点会被跳过（位置跳过，指针本身仍留在上下文里可见），区间从指针之后的那条消息开始；中途遇到指针则直接停，不跨过去。
- **不会在取回时被展开**。`memory_expand` 只渲染原文，指针行照旧参与「条数是否齐全」的核对，但不显示；标题会写「其中 N 条归档指针未展开」。
- **识别只看官方标记** `source.kind = "compact-checkpoint"`，不看文本。用户手打一句一模一样的「〔此处 … ref=A1〕」仍然是普通消息，照常压缩、照常取回。

因此连续压 N 次，引用之间不会串成 `A3 → A2 → A1`：每条引用都独立覆盖自己那段原文，删掉或失效旧引用不影响新引用取回。代价是每次压缩都会在上下文开头留下一条约 140 字的指针（不合并是刻意的——合并就是套娃）。

有一处**已知边界**要说明：日志区间是连续的 `seq` 区间，如果新区间跨过了更早的指针行（指针的 `seq` 夹在区间内部），这条指针行仍算在该引用的 `events` 计数里。它不显示、也不构成内容依赖，但如果它被保留期清掉，这条引用会如实报「原文不完整」而不是静默少给一段。要做到「指针行删除也不影响新引用」，需要给引用记多段区间（表结构改动），不在本批范围。

## 4. 打开与关闭

```yaml
# profile 的 cordis.patch.yml
- id: memory-loom
  config:
    arc02:
      enabled: true    # 关掉 = 既不提供也不接管压缩，其余功能照常
      takeOver: true   # 关掉 = 建好后端对象但不挂上去
      minNodes: 4      # 少于这么多 surface 节点不压（一条指针换一对问答不划算）
      maxNodes: 120    # 一次最多卸这么多节点
```

接管的前提是槽位**空着**。默认 profile 里 `compaction-basic` 占着槽位，所以装上是 `official-basic`、什么都不会变。要真的接管，需要显式关掉官方 basic：

```yaml
- id: dsh-compaction-basic
  disabled: true
```

注册在 `apply` 之后的下一拍执行，**不按加载顺序抢**：谁先在槽位里就是谁，空着才轮到本插件。

## 5. 退回官方 `compaction-basic`（五步）

关掉本插件之后，**官方 basic 不会自动回来**：槽位是释放了，但 profile 里把 `compaction-basic` 设成 `disabled: true` 的那一行还在。必须手动改回来。

1. **禁止 ARC-02 注册**：在 profile 的 `cordis.patch.yml` 里给本插件设 `arc02.enabled: false`（或 `takeOver: false`）。
2. **重新启用官方 basic**：删掉 `dsh-compaction-basic` 条目上的 `disabled: true`，或把它改回 `disabled: false`。
3. **重载或重启 profile**（`dsh` 进程重启，或重载该 profile）。
4. **确认实际后端**：调 `memory_doctor`，看「压缩后端」一行必须是 `official-basic（… 占用槽位，本插件未接管）`。如果还是 `loom-arc02`，说明第 1 步没生效。
5. **确认没有遗留锁**：`memory_doctor` 的「归档」一行不该有缺口；调用一次 `/compact`，如果立刻报 `busy`，说明上一次压缩的 `compaction/start` 没有配对的 `compaction/end`——官方语义就是这样锁住的，重启会话（新 session）之后再试。

不要用私有 API、直接改服务字段、或调整插件加载顺序来抢槽位。这三条都会让另一个实现加载失败，而失败的那一方通常是官方 basic。

## 6. 卸载本插件之前要知道的

**当前 profile 的 `compaction-basic` 仍处于 disabled 状态，卸载本插件不会自动恢复官方压缩。** 卸载之后：

- `memory_doctor` 也就不可用了（工具随插件一起消失），所以「先检查、再卸载」：卸载前先把第 5 步做完。
- 已经写下的 `arc_ref` 行留在库里，但它们对应的原文仍在 `arc_event`；只要库文件还在，重新装回本插件就能继续取回。
- 已卸载区间的那条指针消息仍在会话历史里。它是一句「此处已归档」，模型看得懂，但没人能展开它——所以在卸载前把还可能用到的区间先 `memory_expand` 取回来。

## 7. 删除与保留期

`arc_ref` 跟着身份走：`memory_identity` 的 `erase`（访客立即删、朋友冷静期到期）会同时删掉 `arc_event` 和 `arc_ref`；访客保留期清理会把**不再完整**的引用标成 `invalid` 而不是删行，因为 doctor 要能说「这里曾经有一段取不回来了」。

失效引用一律拒绝取回，不会返回半截原文。
