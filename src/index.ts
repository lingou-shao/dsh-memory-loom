import type { Context } from "@deepseek-ai/cordis";
import type { SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session";
/** 四个压缩事件键（compaction/…）在运行时事件目录里存在，但声明它们的包不是本仓库依赖，
 *  `SessionEventMap` 里没有它们。所以加宽本地事件来源，而不是增补外部 interface：
 *  `declare module` 属 ModuleDeclaration，剥离器拒绝（不可擦除），走那条路要改构建协议。
 *  seq / ignorable 沿用宿主声明的 SessionSeq 与 `true`，不宽化成 number / boolean。 */
type CompactionKind = "compaction/start" | "compaction/end" | "compaction/prune" | "compaction/summary";
type LoomSessionEvent = SessionEvent | { type: CompactionKind; seq: SessionSeq; time: number; data: unknown; ignorable?: true };
/** Plugin display name, as shown in loader diagnostics. */
const name = "memory-loom";
/** Services this plugin needs before `apply` runs. */
const inject = ["tools", "systemPrompt"];
/** Validated configuration schema. */
const Config = Config$1;
/** Join the text blocks of one model message. */
function textOf(content) {
	const parts = [];
	for (const block of content) if (block.type === "text") parts.push(block.text);
	return parts.join("\n").trim();
}
/**
* Install the plugin.
* @param ctx - plugin context.
* @param config - validated plugin config.
*/
function apply(ctx: Context, config: ConfigT) {
	validateConfig(config);
	const logger = ctx.logger("memory-loom");
	/*
	* 测试模式必须在任何东西打开库之前切路径——引擎、工具、doctor 读的都是同一个
	* `config` 对象，晚一步就有东西指着真实库了。默认关闭，关着时这一行不做事。
	*
	* eval 会返回一份工作区；它的清理必须排在引擎关闭之后（Windows 上打开着的
	* 库文件删不掉），所以不在这里注册 dispose，而是并进下面那个 store effect。
	*/
	const workspace = config.testMode.enabled ? enterTestMode(config, logger) : null;
	const cleanupWorkspace = workspace === null ? null : () => releaseTestWorkspace(workspace, logger);
	/**
	* Everything the model reads passes through here on its way out: the two
	* global protocol sections, the three per-session blocks, and every tool
	* return. One renamer instead of 21 call sites — see `renameToolNames`.
	*/
	const rename = (text) => renameToolNames(text, config.toolPrefix);
	/** eval 只在丢弃的副本上跑：任何自动 rebuild 都不该改这份索引。 */
	const evalReadOnly = config.testMode.enabled && testModeOf(config) === "eval";
	/** The zone every conversation in this deployment is dated in. */
	const timezone = (() => {
		if (config.timezone.trim().length > 0) return config.timezone.trim();
		try {
			return Intl.DateTimeFormat().resolvedOptions().timeZone;
		} catch {
			return null;
		}
	})();
	let closed = false;
	let engine: ReturnType<typeof MemoryEngine.open> | undefined;
	let indexStore: HookIndex | undefined;
	/*
	* 到 store effect 注册成功，中间每一步都可能失败：工具名冲突、引擎打不开、索引
	* 初始化不了、日记镜像写不出去。任何一步抛出去之前都要把副本收掉，否则临时目录
	* 里会留一整份数据库。两个变量在 catch 里用可选链读——失败时可能还没赋值。
	*/
	try {
		/*
		* Refuse early, in words a person can act on.
		*
		* The host keys tools by name (`NamedEntries.insert` throws on a duplicate)
		* and a throw from `apply()` rolls the *whole* plugin back — not just the
		* colliding tool. At least four memory plugins in this ecosystem ship
		* `memory_search` / `memory_write` / `memory_forget`, so this is the likely
		* first failure a new user hits, and the host's own message names neither
		* the cause nor a way out.
		*
		* Checking all 15 up front (rather than letting `register` fail) also means
		* the message is the same no matter which name collides first.
		*/
		if (config.toolPrefix === DEFAULT_TOOL_PREFIX) {
			const taken = TOOL_SUFFIXES.map((suffix) => `${DEFAULT_TOOL_PREFIX}${suffix}`).find((name) => {
				const existing = ctx.tools.get(name);
				return existing !== void 0 && !OWN_TOOLS.has(existing);
			});
			if (taken !== void 0) throw new Error([
				`memory-loom: 工具名 ${taken} 已被另一个插件占用（多半是另一个记忆插件）。`,
				"DSH 的工具名全局唯一，重名会让整个插件加载失败——所以这一版不会半残运行，也不会顶掉对方。",
				"两种解法，任选一种：",
				"  ① 二选一：dsh plugin --profile <你的 profile> remove <那个记忆插件>（它的记忆文件不会被删除，以后装回来还在）",
				`  ② 共存：在 profile 的 cordis.patch.yml 给本插件设置 toolPrefix: loom_，本插件改用 loom_search 等名字，两套记忆各自保留（代价见 README「和别的记忆插件一起装」）`
			].join("\n"));
		}
		const engineConfig = toEngineConfig(config);
		const bridge = createLlmBridge(ctx, config);
		/** The readable diary mirror, resolved against `path` instead of any absolute location. */
		const diaryRoot = config.diary.mirror ? diaryMirrorRoot(config.path, config.diary.mirrorDir) : null;
		engine = MemoryEngine.open({
			path: config.path,
			config: engineConfig,
			llm: bridge.complete,
			ownerName: config.ownerName,
			timezone,
			diaryRoot,
			/*
			* 召回只读：记忆块渲染时会顺手把「这一轮问过了」写进 `facts.nudged_at`，
			* 那是长期记忆上的一列，写下去会改掉后面每一轮的起点。ingest 与常态
			* 不传这个字段，照旧落盘。
			*/
			recallReadOnly: evalReadOnly,
			/*
			* 到期区只读：`l0_due` 与 `due-scan:*` 是长期记忆上的派生状态，评测中途
			* 写下去会改掉后面每一轮的起点。候选改在内存里算，到期区内容不变。
			*/
			dueReadOnly: evalReadOnly
		});
		/** The hook index shares the engine's connection; `engine.close()` closes both. */
		indexStore = new HookIndex(engine.store.db, {
			...config.index,
			locale: config.locale
		}, () => engine.now());
		/*
		* 记下「这次真正跑起来的是哪一版」。升级后没重启时，新代码根本不会执行到这里，
		* 所以这一行同时也是升级是否真的生效的证据：医生里显示的运行版本永远不会撒谎。
		* 上一次的值另存一份——升级第一次启动之后，用户能看见「库上次由 0.2.12 打开」。
		*/
		try {
			const previous = engine.store.getMeta("runtime.version");
			if (previous !== BUILD_VERSION) {
				if (previous !== void 0) engine.store.setMeta("runtime.previousVersion", previous);
				engine.store.setMeta("runtime.version", BUILD_VERSION);
			}
		} catch (error) {
			logger.warn(`memory-loom: 记不下运行版本（${String(error?.message ?? error)}），不影响记忆`);
		}
		if (diaryRoot !== null) {
			const written = engine.syncDiary(config.diary.mirrorDays);
			logger.info(`diary mirror at ${diaryRoot}${written.length > 0 ? ` (${written.length} day file(s) written)` : ""}`);
		}
		ctx.effect(() => () => {
			closed = true;
			/*
			* 先关引擎（连接），再删工作副本：Windows 上还开着的 SQLite 文件删不掉。
			* 关引擎抛错也必须继续删；两步的错误都记 warn，最早的那个抛出去——不静默
			* 吞掉，也不让后发生的清理错误盖掉先发生的关闭错误。
			*/
			const result = runTeardown(() => engine?.close(), cleanupWorkspace, logger);
			if (result.failed) throw result.error;
		}, "memory-loom:store");
	} catch (error) {
		/*
		* 启动失败：收尾照做，但收尾自己的错误只记日志——抛出去的必须是最初那个
		* 启动异常，否则排查的人会去查一个不存在的根因。
		*/
		runTeardown(() => engine?.close(), cleanupWorkspace, logger);
		throw error;
	}
	ctx.systemPrompt.section({
		name: "memory-loom:protocol",
		order: config.prompt.protocolOrder,
		text: () => rename(renderProtocol(engine.config)),
		interpolate: false
	});
	ctx.systemPrompt.section({
		name: "memory-loom:index-protocol",
		order: config.prompt.protocolOrder + 5,
		text: () => rename(renderIndexProtocol(config.locale)),
		interpolate: false
	});
	const agentDisposers = /* @__PURE__ */ new Map();
	ctx.effect(() => () => {
		for (const dispose of agentDisposers.values()) try {
			dispose();
		} catch {}
		agentDisposers.clear();
	}, "memory-loom:agents");
	const turns = /* @__PURE__ */ new Map();
	/**
	* 宿主不兜底 section/context 的 `text()`：这里抛一次，本轮 turn 就以 error 结束
	* （`dsh-agent-loop` 的 preStep → turn 的 catch → `turn/end: error`），下一次组装还会再抛。
	* 所以降级成空块：这一轮没有记忆，但对话继续。两个空块都会被宿主过滤掉
	* （`renderPrompt` / `renderContextSections` 都 filter(text.length > 0)），不会留下空标题。
	*
	* 但是空块没人看得见：模型不知道自己失忆，会照常答、甚至编。所以连续失败
	* PROMPT_NOTICE_AFTER 次之后，由 memory 块（三块里唯一每轮都会被求值的那块）吐一句
	* 状态说明，告诉模型别硬编、需要排查就调 memory_doctor。任一 label 成功即清零，
	* 库恢复后这句自动消失。
	*/
	const PROMPT_LABELS = ["persona", "hooks", "memory"];
	const PROMPT_NOTICE_AFTER = 3;
	const promptHealth = /* @__PURE__ */ new Map();
	const healthState = (sessionId) => {
		let state = promptHealth.get(sessionId);
		if (state === void 0) {
			state = {};
			promptHealth.set(sessionId, state);
		}
		return state;
	};
	const notePromptFailure = (sessionId, label, error) => {
		const state = healthState(sessionId);
		const prev = state[label];
		const now = Date.now();
		const entry = {
			count: (prev?.count ?? 0) + 1,
			at: now,
			error: clip(String(error?.message ?? error), 160),
			warnedAt: prev?.warnedAt ?? 0
		};
		state[label] = entry;
		if (now - entry.warnedAt > 6e4) {
			entry.warnedAt = now;
			logger.warn(`memory-loom: ${label} prompt failed ${entry.count} time(s) in a row: ${entry.error}`);
		}
	};
	const notePromptSuccess = (sessionId, label) => {
		const state = promptHealth.get(sessionId);
		if (state !== void 0 && state[label] !== void 0) delete state[label];
	};
	const failingBlocks = (sessionId) => {
		const state = promptHealth.get(sessionId);
		if (state === void 0) return [];
		return PROMPT_LABELS.filter((label) => (state[label]?.count ?? 0) >= PROMPT_NOTICE_AFTER).map((label) => ({
			label,
			...state[label]
		}));
	};
	const degradeNotice = (sessionId) => {
		const failing = failingBlocks(sessionId);
		if (failing.length === 0) return "";
		const worst = failing.reduce((a, b) => b.count > a.count ? b : a);
		const names = failing.map((row) => row.label).join("/");
		if (config.locale === "en") return `\n\n[Memory status] Memory reads failed ${worst.count} times in a row (${names}); this turn's memory is missing or incomplete (${worst.error}). Say plainly that memory is temporarily unavailable and do not fill the gap from imagination. Run memory_doctor to diagnose — not every turn.`;
		return `\n\n【记忆状态】记忆读取已连续失败 ${worst.count} 次（${names}），本轮的记忆内容缺失或不完整（${worst.error}）。请如实说明记忆暂时读不出来，不要凭印象编造；需要排查时可调用 memory_doctor，不必每轮都调。`;
	};
	/**
	* The offer: something on disk that this plugin has not read.
	*
	* Three constraints shape it. It has to name the file, because 「有一份可导入的
	* 记忆」 is a sentence nobody can answer. It has to hand the model the exact two
	* calls (预览 / 导入 / 拒绝), because the whole point is that the user decides and
	* the model's only job is to ask — a paragraph of explanation without a call
	* shape gets paraphrased into 「我已经导入了」. And it has to stop: a plugin that
	* re-asks every turn is a plugin people uninstall, so each session hears it at
	* most `INTAKE_NOTICE_TURNS` times and `memory_doctor` keeps reporting it after.
	*
	* Counted per turn, not per evaluation: the block is rendered on every step of
	* a turn, and counting renders would spend all three chances inside the first
	* reply.
	*/
	const intakeAsks = /* @__PURE__ */ new Map();
	const intakeNotice = (sessionId) => {
		let pending;
		try {
			/*
			* A file that could not be read is not a question anybody can answer
			* yet — it is either corrupt, still being written, or not a memory file
			* at all. It stays in `memory_doctor` so the curious can find it, but it
			* does not spend a turn asking about something with no count and no way
			* to say yes.
			*/
			pending = pendingIntake(engine.store).filter((entry) => entry.rows !== null);
		} catch {
			return "";
		}
		if (pending.length === 0) return "";
		const turn = turns.get(sessionId) ?? 0;
		const state = intakeAsks.get(sessionId) ?? {
			turn: -1,
			shown: 0,
			sig: ""
		};
		/*
		* A different pending set is a different question. Without this signature a
		* session that answered the first file would stay silent forever about a
		* second one that appeared an hour later — the count would still be spent.
		*/
		const sig = pending.map((entry) => `${entry.path}:${entry.bytes}:${entry.mtime}`).join("|");
		if (state.sig !== sig) {
			state.sig = sig;
			state.turn = turn;
			state.shown = 1;
			intakeAsks.set(sessionId, state);
		} else if (state.turn !== turn) {
			state.turn = turn;
			state.shown += 1;
		}
		if (state.shown > INTAKE_NOTICE_TURNS) return "";
		const detail = pending.map((entry, index) => `${index + 1}. ${intakeLabel(entry)}${entry.rows === null ? "" : ` ${entry.rows} 条`}`).join("；");
		// One file, one number: 说 source=1 才成立。多份时先让他自己数一遍，
		// 否则模型会把「第一份」当成「我要的那份」，导错文件比不导更糟。
		const example = pending.length === 1 ? "1" : "清单里的编号";
		if (config.locale === "en") return `\n\n[Importable memory] Another memory plugin left memory on this disk that this plugin has not read: ${detail}. Ask the user first whether to import it — do not decide for them, and do not pretend you have read the contents. If yes: memory_import(source=${example}) shows the list and the cost, then memory_import(source=${example}, confirm=true) after they confirm. If no: memory_import(source=${example}, dismiss=true), and never bring it up again.`;
		return `\n\n【可导入的记忆】磁盘上还有别的记忆插件留下的记忆没搬过来：${detail}。这不是本插件的数据，内容还没读进来。先问用户要不要导入（大意：「发现你以前装的记忆插件里还有这些记忆，要搬到现在这个记忆里吗？搬过来就能一起检索到」），不要自己决定，也不要假装已经读过里面的内容。用户说要：memory_import(source=${example}) 看清单和代价，他确认后再 memory_import(source=${example}, confirm=true)；用户说不用：memory_import(source=${example}, dismiss=true)，以后不再提。`;
	};
	const attachAgent = (agent) => {
		const sessionId = String(agent.id);
		if (agentDisposers.has(sessionId)) return;
		const guardPrompt = (label, fn) => () => {
			try {
				const text = fn();
				notePromptSuccess(sessionId, label);
				return rename(label === "memory" ? text + degradeNotice(sessionId) + intakeNotice(sessionId) : text);
			} catch (error) {
				notePromptFailure(sessionId, label, error);
				return rename(label === "memory" ? degradeNotice(sessionId).replace(/^\n+/u, "") : "");
			}
		};
		const disposers: (() => void)[] = [];
		try {
			disposers.push(agent.ctx.systemPrompt.section({
				name: `memory-loom:persona:${sessionId}`,
				order: config.prompt.personaOrder,
				text: guardPrompt("persona", () => engine.personaFor(engine.identityOf(sessionId).id)),
				interpolate: false
			}));
			disposers.push(agent.ctx.systemPrompt.context({
				name: `memory-loom:hooks:${sessionId}`,
				order: config.prompt.indexOrder,
				required: true,
				text: guardPrompt("hooks", () => {
					const identityId = engine.identityOf(sessionId).id;
					const has = engine.store.db.prepare("SELECT 1 AS hit FROM loom_hooks WHERE identity_id = ? AND resident = 1 LIMIT 1").get(identityId);
					if (has === void 0 && !evalReadOnly) indexStore.rebuild(identityId);
					return indexStore.render(identityId);
				}),
				interpolate: false
			}));
			disposers.push(agent.ctx.systemPrompt.context({
				name: `memory-loom:memory:${sessionId}`,
				order: config.prompt.memoryOrder,
				required: true,
				text: guardPrompt("memory", () => engine.recallFor(sessionId).text),
				interpolate: false
			}));
		} catch (error) {
			logger.warn(`could not attach memory prompt to session ${sessionId}: ${String(error)}`);
		}
		agentDisposers.set(sessionId, () => {
			for (const dispose of disposers) try {
				dispose();
			} catch {}
		});
	};
	ctx.on("agent/created", ({ agent }): undefined => {
		attachAgent(agent);
	});
	/**
	* DSH composes plugins into a *running* process (live reconcile): `dsh plugin
	* add` appends the bundle, activates this layer and calls `apply()` without
	* restarting. Sessions that already exist will never emit `agent/created`
	* again, so their per-session blocks must be attached here — otherwise a
	* freshly installed plugin is invisible to the session it was installed in
	* until that session is reopened.
	*/
	(() => {
		let registry;
		try {
			registry = ctx.get("agents", false);
		} catch {
			return;
		}
		if (registry === undefined || typeof registry.list !== "function") return;
		try {
			for (const agent of registry.list()) attachAgent(agent);
		} catch (error) {
			logger.warn(`could not attach memory prompt to live sessions: ${String(error)}`);
		}
	})();
	ctx.on("agent/disposed", ({ agent }) => {
		const sessionId = String(agent.id);
		agentDisposers.get(sessionId)?.();
		agentDisposers.delete(sessionId);
		turns.delete(sessionId);
		promptHealth.delete(sessionId);
		intakeAsks.delete(sessionId);
	});
	ctx.on("session/event", (session, event: LoomSessionEvent) => {
		const sessionId = String(session.id);
		const kind = event.type;
		try {
			/*
			* 归档在所有分支之前。`turn/start`、`compaction/start`、
			* `request/header` 这些下面会 return 掉的事件也要落库——它们是
			* 重建会话的一部分，不是噪声。
			*
			* 失败只 warn，且**不进外层 try**：写归档失败必须继续写 L0，否则
			* 一个坏掉的归档会连带把记忆捕获停掉。日志里只带
			* session/type/seq 与截断后的错误消息，绝不带事件体。
			*/
			if (config.archive.enabled) try {
				engine.captureEvent(sessionId, event);
			} catch (error) {
				logger.warn(`archive failed for ${sessionId}/${event.type}/${event.seq}: ${clip(String(error?.message ?? error), 200)}`);
			}
			if (event.type === "turn/start") {
				turns.set(sessionId, event.data.turn);
				return;
			}
			if (event.type === "request/context") {
				const data = event.data;
				engine.noteRoute(sessionId, data.provider, data.model);
				return;
			}
			if (kind === "compaction/start") {
				engine.emergencyFlush();
				return;
			}
			if (!config.capture) return;
			if (event.type === "user/message") {
				const message = event.data;
				if (message.source?.kind !== "user") return;
				const text = textOf(message.content);
				if (text.length === 0) return;
				const id = engine.recordMessage({
					sessionId,
					turn: turns.get(sessionId) ?? 0,
					role: "user",
					text,
					timezone,
					createdAt: event.time
				});
				// -1 = 清洗后为空，那一轮没有 L0 行，也就没有可建立的映射
				if (id > 0) engine.linkArchive(sessionId, event.seq, id);
				return;
			}
			if (event.type === "assistant/message") {
				const data = event.data;
				const text = textOf(data.message.content);
				if (text.length === 0) return;
				const id = engine.recordMessage({
					sessionId,
					turn: data.turn,
					role: "assistant",
					text,
					timezone,
					createdAt: event.time
				});
				if (id > 0) engine.linkArchive(sessionId, event.seq, id);
			}
		} catch (error) {
			logger.warn(`capture failed for ${sessionId}/${event.type}: ${String(error)}`);
		}
	});
	let ticking = false;
	let lastIndexRebuild = 0;
	let lastDiaryError: string | null = null;
	/** Day (YYYY-MM-DD) the budget warning was last written, so it prints once. */
	let budgetWarnedOn = "";
	const tick = async () => {
		if (closed || ticking) return;
		ticking = true;
		try {
			/*
			* 只读评测不跑自动维护。`maintain()` 会在这一拍里把到期、冲突、去重、身份
			* 降级、访问计数和 14 天前的 trace 裁剪写进这份副本——评测中途改掉被测的
			* 记忆，后面每一轮的起点都不一样。访问记录仍然留在引擎内存里（`#access`），
			* 唯一的落盘出口就是这里，随工作副本一起丢弃。ingest 与常态照常。
			*/
			if (!evalReadOnly) engine.maintain();
			/*
			* 装好之后先看一眼周围有没有别人的记忆文件。放在维护里而不是只放在 apply() 里，
			* 是因为「装好」这个时刻经常不是「用上」这个时刻：用户可能装完就关了 DSH，
			* 三天后才第一次打开；也可能装完继续用，而那之后另一个插件又写了新记忆。
			* 6 小时一次足够 —— 这不是一个会自我变化的事实。
			*
			* 只读评测不自动扫盘：扫一次就把别的插件留在磁盘上的文件写进 meta，提示词
			* 随之多出「可导入的记忆」那一段——评测的 prompt 不该因为一次自动扫描而变，
			* 也不该为此去读宿主磁盘。手动 `memory_import` 的语义不变（评测里它照旧被
			* 写入闸门拒绝）。ingest 与常态照常。
			*/
			if (!evalReadOnly) refreshIntake(config, engine.store);
			/*
			* Rolling snapshot. The store is a single plaintext file with no replica,
			* and "make a backup yourself" is advice nobody follows — losing it means
			* losing every memory at once. One copy per `backup.everyHours`, newest
			* `backup.keep` kept, skipped while the store is still empty.
			*/
			if (config.backup.enabled) try {
				const dir = backupDirFor(config.path, config.backup.dir);
				const content = asNumber(engine.store.db.prepare("SELECT (SELECT COUNT(*) FROM l0) + (SELECT COUNT(*) FROM facts) + (SELECT COUNT(*) FROM events) AS n").get()["n"]);
				const previous = backupLastAt(engine.store);
				const written = snapshotStore({
					db: engine.store.db,
					dir,
					now: engine.now(),
					timezone,
					everyHours: config.backup.everyHours,
					hasContent: content > 0,
					lastAt: previous,
					/* 值没变就不写：同一分钟里反复判定「已经有了」时，别每轮都去
					 * UPDATE 一次 meta。 */
					record: (ms) => {
						if (ms !== previous) engine.store.setMeta("backup.lastAt", String(ms));
					}
				});
				if (written !== null) {
					const dropped = pruneSnapshots(dir, config.backup.keep);
					logger.info(`memory-loom: snapshot ${written}${dropped.length > 0 ? ` (pruned ${dropped.length})` : ""}`);
				}
			} catch (error) {
				logger.warn(`memory-loom: snapshot failed: ${String(error)}`);
			}
			if (!evalReadOnly && config.index.rebuildMinutes > 0 && Date.now() - lastIndexRebuild >= config.index.rebuildMinutes * 60000) {
				lastIndexRebuild = Date.now();
				try {
					for (const row of engine.store.db.prepare("SELECT DISTINCT identity_id FROM loom_hooks").all()) indexStore.rebuild(row.identity_id);
				} catch (error) {
					logger.warn(`index rebuild failed: ${String(error)}`);
				}
			}
			// `consolidation.enabled = false` skips every model-backed step but keeps
			// capture, maintenance and the hook index running: L0 still lands on disk
			// and the `T` tail still covers it.
			if (config.consolidation.enabled) for (const session of engine.dueSessions()) try {
				const report = await engine.consolidate(session.sessionId);
				/*
				* 每天第一次因配额降级时写一条 warn，之后不再重复。
				*
				* 一次批量整合会让每一段都降级，逐段打日志等于把真正的问题埋进
				* 日志洪水；而一条都不写，用户只能靠「它好像变笨了」这种几周后才
				* 形成的感觉，去猜预算早就用光了。一天一条，够查，不吵。
				*/
				if (asNumber$1(report?.degradeReasons?.["budget"]) > 0) {
					let day = "";
					try {
						day = dayKey(engine.now(), engine.timezoneOf(session.sessionId));
					} catch {
						day = dayKey(engine.now(), null);
					}
					if (day !== budgetWarnedOn) {
						budgetWarnedOn = day;
						logger.warn("memory-loom: 今日模型配额已用尽（consolidation.dailyLlmCalls），后续对话只走规则抽取——原话仍会入库，但抽不出压缩后的事实，之后更难被搜到。明天零点恢复，也可以调大该配置。memory_doctor 能看到当前用量。");
					}
				}
			} catch (error) {
				logger.warn(`consolidation failed for ${session.sessionId}: ${String(error)}`);
			}
			// Diary entries are written during consolidation, so the readable mirror
			// is refreshed right after it — never inside the transaction path.
			engine.syncDiary(2);
			const diaryError = engine.diaryMirror.error;
			if (diaryError !== null && diaryError !== lastDiaryError) {
				lastDiaryError = diaryError;
				logger.warn(`diary mirror failed (entries stay in the database): ${diaryError}`);
			}
		} catch (error) {
			logger.warn(`maintenance failed: ${String(error)}`);
		} finally {
			ticking = false;
		}
	};
	ctx.on("agent/turn-stopping", ({ agent }) => {
		const sessionId = String(agent.id);
		/** Fallback for hosts that expose no `agents` registry: attach on next turn. */
		if (!agentDisposers.has(sessionId)) attachAgent(agent);
		let due = false;
		try {
			due = engine.completeTurn(sessionId);
		} catch (error) {
			logger.warn(`turn close failed for ${sessionId}: ${String(error)}`);
			return;
		}
		if (due) tick();
	});
	ctx.effect(() => {
		const timer = setInterval(() => {
			tick();
		}, config.maintenanceIntervalSeconds * 1e3);
		timer.unref?.();
		return () => clearInterval(timer);
	}, "memory-loom:maintenance");
	/*
	* 装好就先检查一遍。这是用户第一次打开对话之前唯一的一次机会 —— 错过了，那份
	* 记忆就要等到六小时后的维护才被看见，而用户可能那天就再没打开过。
	* 失败只记一行日志：扫不到别人的文件，不影响本插件自己的工作。
	*
	* 只读评测跳过这一次强制扫描，理由和 tick 里那条一样：评测的 prompt 不该因为
	* 自动扫盘而变化。引擎初始化、工具注册和后面的注册都不受影响。
	*/
	if (!evalReadOnly) {
		try {
			const pending = refreshIntake(config, engine.store, {
				force: true,
				now: engine.now()
			});
			if (pending.length > 0) logger.info(`memory-loom: found ${pending.length} memory file(s) from another plugin (${pending.map((entry) => basename(entry.path)).join(", ")}) — offered, not imported`);
		} catch (error) {
			logger.warn(`memory-loom: scanning for other plugins' memory files failed: ${String(error?.message ?? error)}`);
		}
	}
	/*
	* ARC-02 的注册放在工具之后、日志之前：它要在下一拍才知道槽位里有没有别人，
	* 所以这里只是挂一个定时器；真正的状态由 `memory_doctor` 每次现查。
	*/
	arc02Register(ctx, {
		engine,
		config
	}, logger);
	registerTools(ctx, {
		engine,
		config,
		index: indexStore,
		health: promptHealth,
		/*
		* 压缩后端的状态按 context 存在 WeakMap 里，doctor 必须拿到**这个**
		* context 的那一份：模块级变量会让同进程的另一个 profile 读错行。
		*/
		arc02: () => arc02StateOf(ctx)
	});
	logger.info(`memory store open at ${config.path}`);
	if (!config.consolidation.enabled) logger.info("memory-loom: consolidation is disabled (consolidation.enabled=false); raw turns are still captured");
}

