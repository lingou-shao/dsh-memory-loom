<a id="region-time"></a>

# src/engine/time.ts — 三种时间、相对日期、到期计算

> 源码：`lib/index.js` L7–584（578 行）· 15 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

把「本地墙上时间」和「epoch 瞬间」之间所有换算集中到一处，并把口语里的相对日期（「下周三」「过几天」「下个月五号」）解析成**时间窗**而不是一个点。

两条设计主线：

1. **一切按会话时区算**。所有函数都收 `timeZone`，非法时区回退 UTC。跨 DST 的「加一天」保持本地钟点不变。
2. **解析是算术，不是模型**。注释明确：让模型把「下周三」算成日期等于让它心算日历，静默算错是默认结果；模型只负责把原话抄出来（见 `extractPrompt`），算由这里算。

这一区被 `dayKey`（日记）、到期区、块渲染高频调用，所以 `isValidTimeZone` 的缓存是性能关键（见下）。

## 小功能卡（15 张）

<a id="fn-formatterfor"></a>

### `formatterFor` — L9
- `Intl.DateTimeFormat` 的**带缓存工厂**。`hourCycle:"h23"`、年月日时分秒齐全，按 `timeZone` 复用实例。
- 和 `isValidTimeZone` 的 `VALID_ZONES` 是两张不同的缓存：这里缓存 formatter 本身，那里缓存「时区名合不合法」的布尔结论。

<a id="fn-isvalidtimezone"></a>

### `isValidTimeZone` — L29
- 判断 IANA 时区名运行时认不认，`UTC` 直接 true，其余靠 try/catch 构造 `Intl.DateTimeFormat`，结论存 `VALID_ZONES`。
- **必须缓存**（注释用整段记了一次事故）：原先每次调用都 `new Intl.DateTimeFormat` 探一次，而它是 `localParts` 的第一步、`zonedToUtc` 一次调两次；「今天该做的事」接上后常驻块首建从 46 ms 涨到 **28,273 ms**（6506 行库、1605 行过粗筛、每行 17 ms）。缓存后回到百毫秒内。
- 这就是记忆定律 20「热路径 `Intl` 建造要数遍」的来源。

<a id="fn-localparts"></a>

### `localParts` — L60
- 把 `ts` 在 `timeZone` 的本地墙上时间拆成年月日时分秒 + weekday（`new Date(Date.UTC(y,m-1,d)).getUTCDay()`，周日=0）。
- 非法时区和非字符串都回退 UTC。**本区几乎所有函数的第一步都是它**，所以它的性能取决于上面两个缓存。

<a id="fn-offsetat"></a>

### `offsetAt` — L79
- 某一瞬间在时区的 UTC 偏移毫秒数。用 `Date.UTC(本地部件) - floor(ts/1000)*1000` 算。
- 被 `zonedToUtc` 调两次做迭代收敛。

<a id="fn-zonedtoutc"></a>

### `zonedToUtc` — L89
- 反向：本地墙上时间 + 时区 → epoch 毫秒。
- 算法是**两次迭代**：先按 UTC 组装 `asUtc`，减一次 `offsetAt` 得 guess，再用 guess 的偏移减第二次。这是处理 DST 边界的标准做法（单次在夏令时切换点会偏一小时）。未给的时分秒默认为 0。

<a id="fn-daykey"></a>

### `dayKey` — L97
- `YYYY-MM-DD`（本地时区），日记的文件名与日键。`padStart(2,"0")` 补零。

<a id="fn-formatdatetime"></a>

### `formatDateTime` — L104
- `YYYY-MM-DD HH:mm`，给展示用。内部调 `dayKey` 再拼时分。`WEEKDAY_ZH`（L102，周日起）定义在同一段。

<a id="fn-endoflocalday"></a>

### `endOfLocalDay` — L113
- 含 `ts` 的本地日结束瞬间：本地 23:59:59.999 经 `zonedToUtc` 转回 epoch。

<a id="fn-adddays"></a>

### `addDays` — L127
- 给瞬间加整数天，**保持本地钟点**（先拆本地部件、`day += days`、再 `zonedToUtc`）。所以跨 DST 时加的是「日历上的 24 小时」而不是固定 86400000 ms。
- 注意 `DAY_MS$2 = 864e5`（L125）定义在此，但 `addDays` 本身不用它——用常量做算术会在 DST 上漂移。

<a id="fn-numberfrom"></a>

### `numberFrom` — L158
- 数字解析：`"23"` / 中文数字表 `CN_NUMERALS`（一到十五、二十、三十）/ 组合式 `二十三`、`三十一`、`十`。
- 组合式那条正则 `^([一-九])?十([一-九])?$` 补上查表的缺口——口语日期写成「十二月二十号」。解析不出返回 `undefined`（不是 0）。

<a id="fn-isoweekday"></a>

### `isoWeekday` — L172
- 周日=0 转成 ISO 周一=1…周日=7。只做 `parts.weekday === 0 ? 7 : parts.weekday`。

<a id="fn-startoflocalday"></a>

### `startOfLocalDay` — L199
- 含 `ts` 的本地日开始瞬间：本地 00:00:00.000 经 `zonedToUtc`。与 `endOfLocalDay` 成对。
- `CN_WEEKDAY`（一=1…日/天=7，L175）和 `EN_WEEKDAY`（L185）两张表定义在这之前。

<a id="fn-daywindow"></a>

### `dayWindow` — L212
- 一整个本地日 = `{from: startOfLocalDay, to: endOfLocalDay}`。**所有 deadline 都是 window 不是 point**，这是它的最小实现。

<a id="fn-resolvedue"></a>

### `resolveDue` — L255
- 本区最大函数（约 320 行）。把一句可能带时间的话解析成 window，**不判断这件事是不是还没发生**（那是 `parseDue` 的事）。
- 返回 `{kind:"absolute"|"relative", from, to, precision:"day"|"week"|"month"|"fuzzy", phrase}`。`precision` 让块可以「约」字兜底；`phrase` 留原词，供后续轮次区分「说清了」与「改主意了」。
- 全部是算术 + 正则，按「具体先于模糊」的顺序 try：
  1. 绝对日期 `2026-11-09` / `2026/11/9` / `2026年11月9日` / `11月9号` / `十二月二十号`；
  2. 中文周末 → 双下周几 → 下周几 → 这周几 → 裸周几（裸周几排除「每周」循环式，也排除「上周五」这种历史）；
  3. 英文 `next friday`；
  4. 相对 N 天/周/月/年后（`三天后`、`in 3 days`）；
  5. N 天内（window、`fuzzy`）；
  6. `大后天 / 后天 / 明晚 / 明天 / 今天`（含英文）；
  7. 整周：`下下周`（Mon–Sun）→ `下周` → `这周`；
  8. `下个月五号`（先判月内某日，再判整月；`2月30号` 用 landed 校验挡掉）；
  9. `过几天 / 过几周 / 过几个月`（`fuzzy`，分别 2–10 / 7–28 / 30–120 天）。
- 两处易错已写进注释：**周末要在「下周」之前判**（否则「下周末」被吞成整周），**双下周要在单下之前判**（否则早一周且是个像样的错答案）。裸「1月5日」在年底说会被顺延到下一年，但只顺延「差 >300 天」的那种，11 月说 10 月 15 日不顺延。
- 故意不收：昨天/前天/上周五（历史）、过段时间/以后/改天（太糊）。

<a id="fn-parsedue"></a>

### `parseDue` — L574
- 对外入口，在 `resolveDue` 之上加两道：
  1. `options.festive === true` 时改调 `latestDue(...,{festive:true})`（跨区函数，把节日/农历/节气也当日期来源；只在「今天该做的事」通道启用）；
  2. **落败守卫**：`hit.to < startOfLocalDay(baseTs, timeZone)` 就返回 `undefined`——已关窗的是历史不是截止日，否则「前天我把车卖了」会被写成一条一出生就过期的计划。
- 记忆定律 10 的落点：`resolveDue` 取第一个时间词常是陪衬，`parseDue` 这一层决定「该不该认这个窗」。

## 几张卡合起来实现什么

底层一簇（`formatterFor` / `isValidTimeZone` / `localParts` / `offsetAt` / `zonedToUtc`）做**时区安全的瞬间↔墙上时间换算**；中层（`dayKey` / `formatDateTime` / `startOfLocalDay` / `endOfLocalDay` / `dayWindow` / `addDays`）做**日粒度窗口**；上层（`numberFrom` / `isoWeekday` / `resolveDue` / `parseDue`）把**口语日期解析成窗口并挡掉历史**。

一句话：**给「什么时候」一个可计算、可展示、不会因时区或 DST 漂移的窗口表示。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 常驻块构建慢到几十秒 | `isValidTimeZone` 的 `VALID_ZONES` 缓存是否被绕过 | 注释里 46ms→28,273ms 就是缓存失效的样子（定律 20） |
| 跨夏令时加一天差一小时 | `addDays` 走 `zonedToUtc` 而非 `DAY_MS$2` | 加法必须保持本地钟点；换成固定 86400000 ms 会漂 |
| 「下周末」被当成整周 | `resolveDue` 的 `cnWeekend` 分支顺序 |  weekend 正则必须在 `下周` 之前匹配 |
| 「下下周五」早了一周 | `resolveDue` 的 `cnDoubleNextWeekday` | 双下必须在单下之前判，否则匹配到更短的「下周五」 |
| 已过期的话被写成待办 | `parseDue` 的落败守卫 | `to < startOfLocalDay` 这行是唯一挡历史的地方，`resolveDue` 不管这个 |
| 农历/节日日期没生效 | `parseDue` 的 `options.festive` 与 `latestDue`（跨区） | 开关默认关，只在「今天该做的事」通道打开；普通抽取不认农历 |
| 裸「1月5日」被顺延到下一年或反之 | `resolveDue` 的 `monthDay` 分支 >300 天判断 | 只顺延年底那种「差了大半年」的，近处过去不碰 |

## 已知边界 / 不碰的地方

- 本区是**纯函数**：无 SQL、无模型、无 `Date.now()`（除了传入的 `baseTs`）。可直接对拍。
- `latestDue` / `lunar` 相关实现**不在这个 region**，别在这里找农历算法；`parseDue` 只是按开关路由过去。
- 所有相对日期都相对 `baseTs`（「这句话是什么时候说的」），不是相对当前时刻——复现必须固定 baseTs。
- `WEEKDAY_ZH` 是周日起，和 `isoWeekday` 的周一起是两套编号，改的时候别混。
