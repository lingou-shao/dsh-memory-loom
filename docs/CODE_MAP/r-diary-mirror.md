<a id="region-diary-mirror"></a>

# src/engine/diary-mirror.ts — 日记镜像：把 diary 表导出成人类可读的 Markdown

> 源码：`lib/index.js` L11520–11579（60 行）· 3 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

diary 是最不重要的一层（Q63）：写给助手自己看、不参与检索、不抢召回预算。正因为它不加权，所有者平时只能通过 SQLite 看到它。这里不把它提升到排名里，而是每天导出成纯 Markdown 放在数据库旁边——任何文件管理器都能读。

一句关键设计：**目录相对 `path` 解析，不用绝对路径**，换台机器 checkout 就写进自己的目录，不会写回原作者的路径。

## 小功能卡（3 张）

<a id="fn-diarymirrorroot"></a>

### `diaryMirrorRoot` — L11536
- 求镜像目录：`dir` 为空或库是 `:memory:` 返回 null（关闭镜像）；`dir` 是绝对路径就照用，否则相对库文件所在目录 `join`。
- **换机安全**靠这里：相对路径让别人的 checkout 写进自己的文件夹。

<a id="fn-clockin"></a>

### `clockIn` — L11546
- 一条日记的时间戳 `HH:MM`：优先部署时区（`isValidTimeZone` + `localParts`），非法/缺失时区回退宿主本地时钟。

<a id="fn-renderdiaryday"></a>

### `renderDiaryDay` — L11561
- 一天的 Markdown：按身份分组（`## 身份名`），每条一行 `- HH:MM 内容`，末尾注明「只读镜像，以数据库为准」。
- 输入 `rows` 来自 `diaryOnDay`，已按时间排序；本函数不再排序。

## 几张卡合起来实现什么

`diaryMirrorRoot` 决定写到哪（且换机安全）→ `renderDiaryDay` 把一天的记录按身份排成 Markdown → `clockIn` 给每条打上部署时区的时间。

一句话：**给不参与检索的日记层一个「不用打开数据库也能看」的只读出口，且不破坏可移植性。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 换台机器日记写到了旧路径 | `diaryMirrorRoot` 的相对/绝对分支 | 配成绝对路径就会写死；默认应相对库目录 |
| 内存库模式报错 | `diaryMirrorRoot` 的 `:memory:` 分支 | 内存库没有「旁边」，必须返回 null 关掉镜像 |
| 日记时间对不上 | `clockIn` 的时区回退 | 部署时区非法时静默回退宿主时钟，跨机器会变；先查时区配置 |
| 镜像里顺序乱 | 上游 `diaryOnDay` | 本函数按输入顺序输出，不排序；排序在存储层 |

## 已知边界 / 不碰的地方

- 镜像是**只读导出**，数据库才是真源；末尾那句声明不能删，否则用户会误以为改 Markdown 有用。
- 全区不写库、不检索；改它不影响四套读数，但改错路径会让用户文件写到意外位置。
