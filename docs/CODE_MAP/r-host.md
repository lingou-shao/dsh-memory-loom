<a id="region-host"></a>

# src/host.ts — LLM 桥接：把宿主的模型服务接给整合层

> 源码：`lib/index.js` L14373–14483（111 行）· 3 个符号
> 骨架来自 `bench-hmb/code-map-skeleton.mjs`，本文件是人工语义摘要；`--check` 会校验引用真实性。

## 这一块实现什么（region 级）

一个**很薄但很关键**的适配层：`consolidate.ts` 只认识一个 `complete(request) → {text, provider, model}` 的函数，而宿主 DSH 暴露的是 `ctx.get("llm")` 服务（带 `listProviders` / `listModels` / `stream`）。本区把后者包成前者，并负责「用哪个模型」的路由决策和「模型没回文字」的失败语义。

关键取舍：**任何拿不到非空文本的路径都抛 `LlmUnavailableError`**，而不是返回空串。因为整合层会把空回复判成「这条 model 调用可以降级到规则」，而抛出的错误文本可以被 `consolidate` 的 catch 认出来并归类——这是「永不静默返回空」的硬约定。

## 小功能卡（3 张）

<a id="fn-llmunavailableerror"></a>

### `LlmUnavailableError` — L14375
- 一个带 `name = "LlmUnavailableError"` 的 Error 子类。注释写明用途：错误文本要能让 consolidation **不解析就认出来**。
- 三个抛出点：没有注册 llm 服务、没有可用模型路由、流里 finish=error/aborted、文本空。都走这一种类型，调用方按类型归类而不是猜字符串。

<a id="fn-preferenceof"></a>

### `preferenceOf` — L14381
- 从 `config.consolidation` 读 provider/model，空串转成 `null`。
- 这是「配置里指定的默认路由」；它和请求自带 route、自动发现的 route 一起构成 `resolve` 的三级优先。

<a id="fn-createllmbridge"></a>

### `createLlmBridge` — L14393
- 工厂：返回 `{ complete, available, resolve }`。`llm` 服务通过 `ctx.get("llm", false)` **懒取**（每次调用现取），所以插件先于 llm 服务初始化也不会坏。
- 内部三个闭包：
  * `discover()`：遍历 `listProviders()`，逐家取第一个 `listModels` 成功的模型；结果缓存在 `discovered`，`discovering` 保证并发只发现一次，失败的家 `continue`。
  * `resolve(preference)`：优先级 = 请求自带 > 配置默认 > 已发现 > （给了 provider 时）重新列该 provider 的第一个模型。全失败返回 `undefined`。
  * `complete(request)`：拿路由 → `llm.stream({provider, model, system, messages:[{role:"user",content:[{type:"text",text:prompt}]}], maxTokens, signal?})` → 累加 `text-delta`；遇 `finish.kind=error/aborted` 记 failure；结束按 failure / 空文本抛错，否则连同实际路由一起返回。
- `signal` 只在调用方给了时才塞进 stream 参数（`...request.signal === void 0 ? {} : { signal: request.signal }`），避免给宿主传一个 `undefined` 字段。

## 几张卡合起来实现什么

`preferenceOf` 定默认路由 → `createLlmBridge` 在宿主服务上包出 `resolve`（三级路由）和 `complete`（流式收文本、统一失败）→ 拿不到的所有情况都抛 `LlmUnavailableError`。

一句话：**整合层与宿主模型服务之间的单向适配层，唯一硬规矩是「没文本就抛错，绝不返回空」。**

## 报错 / 改坏了往哪查

| 症状 | 先看 | 为什么 |
|---|---|---|
| 整合全走规则抽取、日志说「no model route」 | `resolve` 的四级优先 + `preferenceOf` 的空串转 null | 配置 provider/model 没填且自动发现全失败 → `undefined` → `complete` 直接抛 |
| 有模型但总报「returned no text」 | `complete` 的 `text` 累加和 `text.trim().length===0` 分支 | 只收 `text-delta`；若宿主用别的 chunk 类型吐正文，这里会漏收 |
| 取消信号没生效 | `complete` 里 `signal` 的条件展开 | 没给 signal 时不传字段；给了才透传给 stream |
| 并发下重复发现模型 | `discovering` 的 `??=` 与 finally 复位 | 只保证单次并发合并；发现结果缓存后不再重列 |
| 错误被当成别的原因 | `LlmUnavailableError` 的 name | 整合层的 catch 靠类型/文本分类，改 name 会让它归错类 |

## 已知边界 / 不碰的地方

- 全区无状态落盘，`discovered` / `discovering` 是本进程内的闭包变量；换模型或换 provider 要重启。
- `complete` 只发一条 user 消息，system 单独传；不要在这里塞多轮对话，整合提示词是单轮的。
- 「无文本即抛错」是和整合层的契约，不是 bug；改成返回空串会让降级静默发生。
