# parts/ 是生成中间层，不要手改

**唯一权威源是仓库根目录的 `src/*.ts`。**

```
src/*.ts  --剥离类型-->  parts/*.jsfrag  --按序拼接-->  lib/index.js
  权威源                  生成中间层                    最终产物
  人手改                  机器写                        机器写
```

改代码只改 `src/*.ts`，然后：

```bash
npm run build         # 重新生成片段与产物
npm run build:check   # 只校验不写（CI 用这一条）
```

## 为什么手改这里会出事

两种手改都有各自 silent 的失败方式：

- **手改 `*.jsfrag`**：能跑通全部测试，但 `src/*.ts` 里没有对应改动。下次任何人跑
  `npm run build`，你的改动就被覆盖，而且不报错。现在 `build.mjs --check` 会拒绝它，
  并指出是哪个 src 文件、第几行、两侧各是什么。
- **手改 `lib/index.js`**：同样能跑通全部测试，下次拼装被静默覆盖。
  `assemble-bundle.mjs --check` 守这一条。

所以两层都不是「可以改的地方」，是「改了就红」的地方。

## 为什么生成物还要提交进仓库

因为现有 CI 的第一步 `assemble-bundle.mjs --check` 只需要 node，不需要 TypeScript
工具链。把片段留在仓库里，干净检出上第一步就能跑，失败得早、也便宜。
生成物提交本身不是问题，**没有闸门强制它由源生成才是问题**——闸门在 CI 里。

## 拼接契约（三条都不能改）

1. 片段以 **LF** 存储，末尾**恰好一个**换行。空片段可以是空文件。
   最后一行可以是空行——文件头就是 5 行 import 加一个空行，那个空行是产物的一部分。
2. 产物用 **CRLF** 拼接，末尾**没有**换行。
3. `//#region` / `//#endregion` 由拼装器按 manifest 注入，**片段里不写**。
   标记里的路径重复两遍会漂移，`parts[].src` 是唯一真源。

换行由 `.gitattributes` 钉住（`parts/**/*.jsfrag text eol=lf`、`lib/index.js text eol=crlf`），
因为 `core.autocrlf=true` 的机器上默认检出会破坏这两条。

## 片段不是模块

27 个片段**共享同一个顶层作用域**，没有 import/export。顺序由 `manifest.json` 决定，
**调换顺序会改变行为**。`$1` / `$2` 这类后缀是手工去冲突留下的，不是打包器产物。
类型检查因此必须按 manifest 顺序拼成一个程序再查（`npm run typecheck`），
逐文件孤立查会全报「找不到名字」。

## 本目录里什么是手写的

| 文件 | 谁写 |
| --- | --- |
| `manifest.json` | **人**（顺序、`src`↔`file` 映射、拼接契约） |
| `_header.jsfrag` | **人**（外部 import 清单） |
| `_footer.jsfrag` | **人**（公开 export 清单） |
| `**/*.jsfrag`（27 个） | 剥离器，来自 `src/*.ts` |

`manifest.json` 的 `parts[].src` 同时是 `//#region` 标记的路径和权威源的相对路径，
新增模块时两处一起加，不要只加一处。

## 相关

- `.github/scripts/strip.mjs` —— 按 AST 精确删除类型跨度，不占位、不重排版。
  会改变运行行为的语法（参数属性、`enum`、`namespace`、auto-accessor、内联 `type` 说明符）
  一律抛错拒绝，而不是静默剥掉。
- `.github/scripts/build.mjs` —— 三闸：逐片段比对、复用拼装器、产物逐字节比对。
- `.github/scripts/assemble-bundle.mjs` —— 拼接器，契约的实现。
- `src/` 与 `parts/` 都不在 `package.json` 的 `files` 里，**不进 npm 包**。
  发布物只有 `lib/`，所以这套治理对消费者零影响。