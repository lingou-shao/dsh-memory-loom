<a id="region-backup"></a>

# src/engine/backup.ts — 库快照：VACUUM INTO + 保留 N 份

> 源码：`lib/index.js` L8773–8852（80 行）· 6 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

一组无状态的备份原语，由 `index.ts` 的 `tick`（每轮 / 每 `backup.everyHours`）调用。核心是用 `VACUUM INTO` 做**一致性快照**——它直接通过活连接写副本，连还在 WAL 里的写入都包含；手工复制 `loom.db` 做不到（这也是 README 以前要求备份两个文件的原因）。

## 小功能卡（6 张）

<a id="fn-backupdirfor"></a>

### `backupDirFor` — L8776
- 目录：配了就用（绝对路径原样，相对路径按库目录解析），否则 `dirname(dbPath)/backups`。所以换机安全——备份永远跟库在一起。

<a id="fn-listsnapshots"></a>

### `listSnapshots` — L8781
- 读目录里匹配 `SNAPSHOT_PATTERN = /^loom-\d{4}-\d{2}-\d{2}-\d{4}\.db$/` 的文件名，按名字排序（时间戳格式保证字典序=时间序）， oldest first。读不到返回 `[]`。

<a id="fn-latestsnapshotms"></a>

### `latestSnapshotMs` — L8789
- 最新那份快照文件的 mtime，没有返回 null。只作兜底——正常判断用库里的 `backup.lastAt`（见下）。

<a id="fn-backuplastat"></a>

### `backupLastAt` — L8802
- 从 `meta["backup.lastAt"]` 读上次快照时刻；老库没这个 key 返回 null，调用方退回文件 mtime。

<a id="fn-prunesnapshots"></a>

### `pruneSnapshots` — L8807
- 保留最新 `keep` 份，删掉多出来的（按名字 oldest first 切）；`rmSync(force)` 吞错。返回被删的名字数组。

<a id="fn-snapshotstore"></a>

### `snapshotStore` — L8832
- 入参 `{db, dir, now, timezone, everyHours, hasContent, lastAt, record}`。库空（`!hasContent`）直接不备份。
- 「上一份什么时候」用 `backup.lastAt` 而**不是文件 mtime**：mtime 是真实时钟，而这里用的是会话/评测的 `now`。两者一旦不同，备份要么停（mtime 在未来）要么每轮都做（§105.9 那个 2100 轮后每轮 190ms 的陡增就是这个 VACUUM INTO）。但记录只在快照文件还在时才算数——用户删了 backups/ 或换了目录，库里那条记录就是谎话，要立刻补一份。
- 距上次 < `everyHours` 小时返回 null；否则按 `formatDateTime(now, timezone)` 生成 `loom-YYYY-MM-DD-HHMM.db`。同一分钟已存在（时钟被拨回重名）时 `record(now)` 后返回 null，不重复问。
- `db.exec("VACUUM INTO '<path>'")`（路径里的 `'` 翻倍转义）→ `record(now)` → 返回路径。

## 几张卡合起来实现什么

`backupDirFor` 定位置 → `snapshotStore` 判时机（库里有无内容 + `backup.lastAt` + 文件是否还在）并用 `VACUUM INTO` 拍一致性快照 → `pruneSnapshots` 保留最新 N 份 → `listSnapshots` / `latestSnapshotMs` / `backupLastAt` 提供读写快照状态的工具。

一句话：**一份库一个明文文件太容易全丢，所以周期性拍一致性副本；判时辰用库里的会话时钟而不是文件 mtime，是这里唯一的坑。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 每轮都在做备份、明显变慢 | `snapshotStore` 的 `previous` 取值 | 用了文件 mtime 而非 `backup.lastAt`；虚拟/真实时钟不同就会每轮重做 |
| 备份一直不产生 | `hasContent` + `everyHours` + 记录有效性 | 空库跳过；或 `backup.lastAt` 记着但文件已被删——这时应视为无效记录立刻补 |
| 快照文件名重复 | `snapshotStore` 的 `existsSync(target)` | 时钟被拨回会撞名，撞了就记时辰返回 null，别每轮重试 |
| 备份目录找不到 | `backupDirFor` | 相对路径按库目录解析；换机后配置里的绝对路径可能失效 |
| 快照越积越多 | `pruneSnapshots` 的 `keep` | 只在写成功一份后调用；keep<=0 会删光（无保护） |

## 已知边界 / 不碰的地方

- `VACUUM INTO` 是 SQLite 3.27+ 的能力；它拿到的是调用那一刻的一致快照，不需要先 checkpoint。
- 全区不读取记忆正文，只碰文件和 `meta`；备份失败在 `index.ts` 的 tick 里被 catch 成 warn，不影响对话。
- 快照文件名含本地时间（含冒号被去掉），排序即时间序——改命名格式要同时改 `SNAPSHOT_PATTERN`。
