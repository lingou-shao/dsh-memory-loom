# Windows 上的 EBUSY：库还开着就删目录

结论先说：**这不是产品缺陷，是探针清理顺序在 Windows 上暴露出来的**。记录在这里，
是因为它只在 Windows 本机出现、Linux CI 永远绿，很容易被当成「CI 通过就等于没问题」。

## 1. 现象

`probe-plans` 在 Windows 上跑完打印：

```
Error: EBUSY: resource busy or locked, unlink
  'C:\Users\shaoz\AppData\Local\Temp\loom-plans-uynUZU\early-5Z2mmv\loom.db'
```

同一份代码在 Linux 上（CI 的 ubuntu runner）不会出现。断言本身全部通过，红的只是
退出阶段。

## 2. 最小复现

```js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoom } from './harness.mjs';

const root = mkdtempSync(join(tmpdir(), 'ebusy-'));
const loom = createLoom({ dbPath: join(root, 'loom.db') });
await loom.call('memory_write', { text: '用户养了一只猫' }, 's1');

rmSync(root, { recursive: true, force: true });   // ← 这里抛 EBUSY
loom.dispose();
rmSync(root, { recursive: true, force: true });   // ← 这里成功
```

实测输出（Windows 11 / Node 22.23.4）：

```
RM-THREW EBUSY EBUSY: resource busy or locked, unlink '...\loom.db'
dispose 之后 rm 成功
```

## 3. 为什么只有 Windows

Windows 不允许删除仍被打开的句柄所指向的文件；POSIX 允许 `unlink` 一个仍打开的
文件（空间要等最后一个 fd 关闭才释放）。SQLite 连接一直持有 `.db`（以及 `-wal`/
`-shm`）的文件句柄，所以：

- Linux：`rmSync` 先成功，`dispose()` 只是关掉一个已经脱离目录树的 inode；
- Windows：`rmSync` 直接 EBUSY。

`force: true` 只忽略「文件不存在」，不忽略「文件被占用」。

## 4. 触发条件

探针的清理写法是两段式：

```js
try {
  ...
  loom.dispose();          // 正常路径
} finally {
  rmSync(root, { recursive: true, force: true });   // 无论成败都删目录
}
```

只要有一处 `createLoom` 的实例没有走到 `dispose()`，`finally` 里就会对着一个还开着
的库删目录。实测触发它的那次是 `probe-plans` 的 [6] 组：前面几组断言失败之后，
`dated` 是空串，正则取出的 id 成了 `NaN`，`memory_resolve(id=NaN)` 被宿主参数校验
**抛错**，异常直接跳出分组，`loom.dispose()` 那一行没执行，`finally` 的 `rmSync`
撞上 `early-…\loom.db`。

所以真正的坏处不是那行 EBUSY，而是它把**已经发生的失败**盖住了：控制台上最后一条
信息变成了「删文件失败」，而真正的原因（一个 NaN 编号、一次断言失败）被埋在上面。

## 5. 处置

1. 不把它并入产品语义修改，也不为了「Linux 绿」而跳过真实失败。
2. 探针侧遵守一条：**先 `dispose()`，再 `rmSync()`**；嵌套 `createLoom` 的每一组
   都要在 `finally` 里 dispose，而不是只在 happy path 上。
3. 不在 `rmSync` 外面包 `try {} catch {}` 把它吞掉——吞掉之后「库没关」这件事就
   再也看不见了，而它正是下一条 EBUSY 的来源。
4. CI 跑在 Linux 上，这个类别的问题只能在 Windows 本机复现；本机全量跑一遍
   （`for f in loom-e2e/*.mjs; do node "$f"; done`）是唯一的覆盖方式。
