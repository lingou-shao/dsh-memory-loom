const defaults = defaultEngineConfig();
/** The schemastery schema the harness validates at load time. */
/** Defaults for the hook-index layer (kept beside the config for single sourcing). */
const indexDefaults = {
	hooksBudgetTokens: 300,
	maxHooks: 16,
	minHookScore: .3,
	expandBudgetTokens: 4000,
	maxCharsPerPack: 60000,
	rebuildMinutes: 5,
	coldDays: 7,
	includeAssistant: true
};
/** The prefix every tool name carries unless `toolPrefix` says otherwise. */
const DEFAULT_TOOL_PREFIX = "memory_";
/** A tool name fragment: lowercase start, then name characters only. */
const TOOL_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,23}$/u;
/**
* The 17 suffixes behind the prefix, in registration order.
*
* Kept as data because three separate things need the same list: the collision
* probe in `apply()` (which names have to be free), the renamer below (which
* words in a prompt are tool names), and the tool registry itself. A hardcoded
* second copy would drift, and the drift would be silent — the prompt would
* keep telling the model to call `memory_search` while the registered tool is
* `loom_search`.
*
* This list is the ONLY source for both jobs above, so a tool missing from it
* is invisible to both: `memory_attribution` was added to the registry without
* being added here, and the result was a tool that kept its `memory_` name under
* `toolPrefix: loom_` and was never checked for a collision. The registry is now
* asserted against it (loom-e2e/probe-collision.mjs, probe-intake.mjs), so the
* next omission fails a probe instead of shipping.
*/
const TOOL_SUFFIXES = [
	"search",
	"write",
	"forget",
	"settle",
	"resolve",
	"profile",
	"persona",
	"identity",
	"expand",
	"pack",
	"index",
	"doctor",
	"attribution",
	"demo",
	"handoff",
	"episodes",
	"import"
];
/**
* Definitions this module registered in this process.
*
* The collision guard has to answer "is this name taken by *someone else*".
* Without this set, a second `apply()` in the same process (live reconcile, a
* plugin listed twice) would find its own tool in the registry and report a
* phantom conflict — the one message a user must never see by mistake, because
* it sends them off to uninstall a plugin they do not have.
*/
const OWN_TOOLS = /* @__PURE__ */ new WeakSet();
/**
* Rewrite tool names in a string from the default prefix to the configured one.
*
* Applied at three boundaries rather than at the 21 places the names appear:
* tool definitions (name + description), every prompt section's `text()`, and
* every tool's return value. Those three cover all 21, including the ones
* inside `copy` — and they keep covering any added later.
*
* `memory_edges` (a table) and `memory_loom` (not a name we emit) are not in
* the suffix list, so they pass through untouched.
* @param text - text that may mention tool names.
* @param prefix - the configured prefix.
* @returns the same text with the configured prefix.
*/
function renameToolNames(text: string, prefix: string): string {
	if (prefix === DEFAULT_TOOL_PREFIX || text.length === 0) return text;
	let out = text;
	for (const suffix of TOOL_SUFFIXES) out = out.replaceAll(`${DEFAULT_TOOL_PREFIX}${suffix}`, `${prefix}${suffix}`);
	return out;
}
const Config$1 = z.object({
	path: z.string().required(),
	ownerName: z.string().default("主人"),
	locale: z.union(["zh", "en"]).default(defaults.locale),
	timezone: z.string().default(""),
	capture: z.boolean().default(true),
	/**
	* Raw event archive (v11).
	*
	* Separate from `capture` on purpose: `capture: false` means "don't write
	* L0", not "don't keep the original events". Turning this off stops the
	* archive without touching the tables — an empty table costs nothing, and
	* reopening the switch must not lose what is already there.
	*/
	archive: z.object({
		enabled: z.boolean().default(defaults.archive.enabled),
		/**
		* Per-event cap in characters. `0` stores the event verbatim.
		*
		* When set, `body` becomes `{__truncated, chars, head}` rather than a
		* chopped string, so the column is always valid JSON and a reader never
		* has to guess whether the tail is missing.
		*/
		maxEventChars: z.natural().default(defaults.archive.maxEventChars)
	}),
	/**
	* Context compaction (ARC-02).
	*
	* `enabled: false` means this plugin neither provides nor takes over
	* `ctx.compaction`; everything else (long-term memory, the archive) keeps
	* working. `takeOver: false` keeps the feature off while leaving the door
	* open for an operator who wants the backend object built but not mounted.
	*
	* The range bounds are the only policy knobs on purpose: this backend has no
	* summariser and no trigger of its own. It serves the host's existing
	* pressure / `/compact` calls and only unloads ranges it can give back
	* verbatim. See `docs/arc02.md` for what happens when it cannot.
	*/
	arc02: z.object({
		enabled: z.boolean().default(defaults.arc02.enabled),
		takeOver: z.boolean().default(defaults.arc02.takeOver),
		minNodes: z.natural().min(2).default(defaults.arc02.minNodes),
		maxNodes: z.natural().min(4).default(defaults.arc02.maxNodes)
	}),
	/**
	* Prefix every tool name carries. `memory_` is the ecosystem's de-facto
	* standard, which is exactly why it collides: at least four other memory
	* plugins ship `memory_search` / `memory_write` / `memory_forget`. The host
	* keys tools by name and throws on a duplicate, so a second memory plugin
	* takes the *whole* new plugin down with it.
	*
	* Set this to something private (`loom_`) to run beside another memory
	* plugin. It is off by default on purpose: two memories injected every turn
	* is a different product, not a feature — see design.md §30.
	*/
	toolPrefix: z.string().default("memory_"),
	/**
	* 测试模式（跑分与 CI 用）。默认关闭；关着的时候下面这些代码一行都跑不到。
	*
	* 只读属于「评测」这一次运行，不属于产品：`enabled: false` 时读写、整合、
	* 工具全部照旧。它存在的理由是——回放别人的对话时，那些轮次在插件眼里和
	* 真实用户说的话没有区别，默认配置下跑一次分就会往真实库里写进几百条虚构
	* 记忆，而且没有撤销。
	*
	* 两相的权限正好相反，所以必须分开：
	*   - `ingest`：建库。捕获与整合都开，产物必须是一次性文件，不能是产品的 `path`；
	*   - `eval`：给已有的库打分。文件按字节复制一份再工作，源库整场不打开；
	*     写入类工具拒绝，整合关闭——事实与事件在整场评测里不新增，否则第 40 题
	*     面对的是被第 12 题改过的库。
	*
	* 分开正是「分数可复现」的来源：同一个 ingest 库评两次，起点是同一批行。
	* 建库与评测写在同一相里的做法做不到这一点——第二遍的库已经被第一遍改过。
	*/
	testMode: z.object({
		enabled: z.boolean().default(false),
		/**
		* `auto` 跟着 `readOnly` 走（保留 0.2.79-bench.1 的写法）：
		* `readOnly: false` 等于 `ingest`，其余等于 `eval`。
		*/
		mode: z.union(["auto", "eval", "ingest"]).default("auto"),
		/** 旧别名；新配置写 `mode`，两者都给时 `mode` 优先。 */
		readOnly: z.boolean().default(true),
		/**
		* `eval`：要打分的已有库（必填，且必须存在）。
		* `ingest`：一次性库的位置（留空则在临时目录新建）。
		*/
		path: z.string().default("")
	}),
	maintenanceIntervalSeconds: z.natural().min(10).default(60),
	l0: z.object({
		/** Per-message storage cap. `0` stores the message verbatim. */
		maxCharsPerMessage: z.natural().default(0)
	}),
	consolidation: z.object({
		enabled: z.boolean().default(true),
		provider: z.string().default(""),
		model: z.string().default(""),
		triggerTokens: z.natural().default(defaults.consolidation.triggerTokens),
		idleMinutes: z.natural().default(defaults.consolidation.idleMinutes),
		maxRunSeconds: z.natural().min(10).default(defaults.consolidation.maxRunSeconds),
		itemTimeoutSeconds: z.natural().min(5).default(defaults.consolidation.itemTimeoutSeconds),
		dailyLlmCalls: z.natural().default(defaults.consolidation.dailyLlmCalls),
		sampleK: z.natural().min(3).default(defaults.consolidation.sampleK),
		sampleM: z.natural().default(defaults.consolidation.sampleM),
		coldStartFacts: z.natural().default(defaults.consolidation.coldStartFacts),
		diaryPerDay: z.natural().max(10).default(defaults.consolidation.diaryPerDay),
		narrativeEvidence: z.natural().default(defaults.consolidation.narrativeEvidence),
		retries: z.natural().max(10).default(defaults.consolidation.retries),
		dlqItems: z.natural().default(defaults.consolidation.dlqItems),
		dlqDays: z.natural().default(defaults.consolidation.dlqDays),
		aliasCount: z.natural().max(6).default(defaults.consolidation.aliasCount),
		batchSize: z.natural().max(12).default(defaults.consolidation.batchSize)
	}),
	segmentation: z.object({
		gapMinutes: z.natural().default(defaults.segmentation.gapMinutes),
		hardTopicJaccard: z.number().min(0).max(1).default(defaults.segmentation.hardTopicJaccard),
		softSalience: z.number().min(0).max(1).default(defaults.segmentation.softSalience),
		softDelta: z.number().min(0).max(1).default(defaults.segmentation.softDelta),
		microTopicJaccard: z.number().min(0).max(1).default(defaults.segmentation.microTopicJaccard),
		microSalience: z.number().min(0).max(1).default(defaults.segmentation.microSalience),
		minSecondary: z.natural().min(2).default(defaults.segmentation.minSecondary)
	}),
	decay: z.object({
		d: z.number().min(.1).max(4).default(defaults.decay.d),
		sInitial: z.number().min(1).default(defaults.decay.sInitial),
		sMaxMultiplier: z.number().min(1).default(defaults.decay.sMaxMultiplier),
		floor: z.number().min(0).max(1).default(defaults.decay.floor),
		retrievalBoost: z.number().min(0).default(defaults.decay.retrievalBoost),
		expiryHalfLifeDays: z.number().min(1).default(defaults.decay.expiryHalfLifeDays)
	}),
	emotion: z.object({
		l1Weight: z.number().min(0).max(2).default(defaults.emotion.l1Weight),
		subjectiveWeight: z.number().min(0).max(2).default(defaults.emotion.subjectiveWeight),
		boost: z.number().min(0).max(1).default(defaults.emotion.boost)
	}),
	retrieval: z.object({
		budgetTokens: z.natural().min(200).default(defaults.retrieval.budgetTokens),
		hardCapTokens: z.natural().min(200).default(defaults.retrieval.hardCapTokens),
		subjectiveShare: z.number().min(0).max(.8).default(defaults.retrieval.subjectiveShare),
		maxItems: z.natural().min(1).max(100).default(defaults.retrieval.maxItems),
		residentPreferences: z.natural().min(0).max(20).default(defaults.retrieval.residentPreferences),
		maxPlans: z.natural().min(0).max(10).default(defaults.retrieval.maxPlans),
		planNudgeDays: z.natural().min(0).max(90).default(defaults.retrieval.planNudgeDays),
		diaryShare: z.number().min(0).max(1).default(defaults.retrieval.diaryShare),
		minScore: z.number().min(0).max(1).default(defaults.retrieval.minScore),
		conflictPenalty: z.number().min(0).max(1).default(defaults.retrieval.conflictPenalty),
		unconfirmedBelow: z.number().min(0).max(1).default(defaults.retrieval.unconfirmedBelow),
		/**
		* Second pass over facts with OR instead of the implicit AND. Without it a
		* question that misses one bigram recalls nothing at all.
		*/
		relaxMatch: z.boolean().default(defaults.retrieval.relaxMatch),
		relaxBelow: z.natural().min(0).max(30).default(defaults.retrieval.relaxBelow),
		relaxPenalty: z.number().min(0).max(1).default(defaults.retrieval.relaxPenalty),
		relaxMinOverlap: z.number().min(0).max(1).default(defaults.retrieval.relaxMinOverlap),
		solidOverlap: z.natural().min(0).max(8).default(defaults.retrieval.solidOverlap),
		topicTail: z.natural().min(0).max(6).default(defaults.retrieval.topicTail),
		topicTrigger: z.union(["intent", "always"]).default(defaults.retrieval.topicTrigger),
		tailBeyond: z.boolean().default(defaults.retrieval.tailBeyond),
		tailReserve: z.natural().min(0).max(8).default(defaults.retrieval.tailReserve),
		tailRareOnly: z.boolean().default(defaults.retrieval.tailRareOnly),
		rareInHits: z.boolean().default(defaults.retrieval.rareInHits),
		slotMax: z.natural().min(0).max(50).default(defaults.retrieval.slotMax),
		slotSimilarity: z.number().min(0).max(1).default(defaults.retrieval.slotSimilarity),
		toneHint: z.boolean().default(defaults.retrieval.toneHint),
		quoteInSearch: z.boolean().default(defaults.retrieval.quoteInSearch),
		eventQuote: z.natural().min(0).max(400).default(defaults.retrieval.eventQuote),
		rawSearch: z.boolean().default(defaults.retrieval.rawSearch),
		rawHits: z.natural().min(0).max(10).default(defaults.retrieval.rawHits),
		rawPreview: z.natural().min(20).max(200).default(defaults.retrieval.rawPreview),
		eventBody: z.natural().min(0).max(4000).default(defaults.retrieval.eventBody),
		eventBodyWeight: z.number().min(0).max(5).default(defaults.retrieval.eventBodyWeight),
		eventBodyMaxCover: z.number().min(0).max(1).default(defaults.retrieval.eventBodyMaxCover),
		eventBodyMinGain: z.natural().min(0).max(4000).default(defaults.retrieval.eventBodyMinGain),
		eventBodyPenalty: z.number().min(0).max(1).default(defaults.retrieval.eventBodyPenalty),
		clockRules: z.boolean().default(defaults.retrieval.clockRules),
		clockMax: z.natural().min(0).max(6).default(defaults.retrieval.clockMax),
		dueToday: z.boolean().default(defaults.retrieval.dueToday),
		dueTodayMax: z.natural().min(0).max(6).default(defaults.retrieval.dueTodayMax),
		rareTail: z.boolean().default(defaults.retrieval.rareTail),
		planOutcome: z.boolean().default(defaults.retrieval.planOutcome),
		layerPenalty: z.object({
			fact: z.number().min(0).max(1).default(defaults.retrieval.layerPenalty.fact),
			event: z.number().min(0).max(1).default(defaults.retrieval.layerPenalty.event),
			subjective: z.number().min(0).max(1).default(defaults.retrieval.layerPenalty.subjective),
			l0: z.number().min(0).max(1).default(defaults.retrieval.layerPenalty.l0)
		})
	}),
	roles: z.object({
		visitorPurgeHours: z.natural().min(1).default(defaults.roles.visitorPurgeHours),
		pendingDeleteDays: z.natural().min(1).default(defaults.roles.pendingDeleteDays),
		promotionVisits: z.natural().min(2).default(defaults.roles.promotionVisits),
		demotionDays: z.natural().min(1).default(defaults.roles.demotionDays)
	}),
	backup: z.object({
		enabled: z.boolean().default(defaults.backup.enabled),
		keep: z.natural().min(1).max(60).default(defaults.backup.keep),
		everyHours: z.number().min(1).max(720).default(defaults.backup.everyHours),
		dir: z.string().default(defaults.backup.dir)
	}),
	privacy: z.object({ masterCrossIdentity: z.boolean().default(defaults.privacy.masterCrossIdentity) }),
	prompt: z.object({
		personaOrder: z.number().default(10),
		protocolOrder: z.number().default(930),
		memoryOrder: z.number().default(900),
		indexOrder: z.number().default(895)
	}),
	diary: z.object({
		/** Mirror the diary to readable Markdown next to the database. */
		mirror: z.boolean().default(true),
		/** Mirror folder; relative values are resolved against the database's own folder. */
		mirrorDir: z.string().default("diary"),
		/** How many of the newest day files to (re)write when the plugin loads. */
		mirrorDays: z.natural().max(365).default(14)
	}),
	index: z.object({
		hooksBudgetTokens: z.natural().default(indexDefaults.hooksBudgetTokens),
		maxHooks: z.natural().min(1).default(indexDefaults.maxHooks),
		minHookScore: z.number().min(0).max(1).default(indexDefaults.minHookScore),
		expandBudgetTokens: z.natural().min(200).default(indexDefaults.expandBudgetTokens),
		maxCharsPerPack: z.natural().min(500).default(indexDefaults.maxCharsPerPack),
		rebuildMinutes: z.natural().default(indexDefaults.rebuildMinutes),
		coldDays: z.natural().default(indexDefaults.coldDays),
		includeAssistant: z.boolean().default(indexDefaults.includeAssistant)
	})
});
/** 插件配置的类型单一来源（#032）：直接取 schemastery 的推断助手，不手抄 schema。
 *  已知局限：ObjectT 自带 `& Dict` 字符串索引签名（库契约），schema 键名拼写错误
 *  无法被类型检查发现——键的可靠性仍由 schema 默认值与 validateConfig 的边界检查承载。 */
type ConfigT = Schemastery.TypeT<typeof Config$1>;
/** 引擎侧策略对象 = toEngineConfig 的输出（#030 的单一来源，不另建接口避免双源）。
 *  retrieval.dueTodayFestive 不在此形状中（#031）：默认值独有字段，不在插件 schema、
 *  不被整段展开携带，运行时 retrieval.ts:869 以 `!== false` 吸收缺省。 */
type EngineConfig = ReturnType<typeof toEngineConfig>;
/**
* Flatten the plugin configuration into the engine's policy object.
* @param config - validated plugin config.
* @returns the engine configuration.
*/
function toEngineConfig(config: ConfigT) {
	return {
		locale: config.locale,
		/*
		* 归档截断上限必须随引擎配置下发：captureEvent 从 this.config.archive 读它。
		* 这里只带 maxEventChars，不带 enabled——启用与否由 src/index.ts 的
		* `config.archive.enabled` 门控（完整插件 config），不在引擎侧重复判断。
		* 显式 0 用直接取值保留，不能被 `||` / 可选链回退掉。
		*/
		archive: { maxEventChars: config.archive.maxEventChars },
		l0: { ...config.l0 },
		decay: { ...config.decay },
		emotion: { ...config.emotion },
		retrieval: {
			...config.retrieval,
			layerPenalty: { ...config.retrieval.layerPenalty }
		},
		consolidation: {
			enabled: config.consolidation.enabled,
			triggerTokens: config.consolidation.triggerTokens,
			idleMinutes: config.consolidation.idleMinutes,
			maxRunSeconds: config.consolidation.maxRunSeconds,
			itemTimeoutSeconds: config.consolidation.itemTimeoutSeconds,
			retries: config.consolidation.retries,
			dlqItems: config.consolidation.dlqItems,
			dlqDays: config.consolidation.dlqDays,
			coldStartFacts: config.consolidation.coldStartFacts,
			diaryPerDay: config.consolidation.diaryPerDay,
			narrativeEvidence: config.consolidation.narrativeEvidence,
			sampleK: config.consolidation.sampleK,
			sampleM: config.consolidation.sampleM,
			dailyLlmCalls: config.consolidation.dailyLlmCalls,
			/*
			* Not optional to remember here: this function is an explicit
			* whitelist, so a field left out of it reaches the engine as
			* `undefined` and quietly falls back to the default. `aliasCount: 0`
			* then turns into 3 and the prompt keeps asking for aliases the
			* deployment asked to disable.
			*/
			aliasCount: config.consolidation.aliasCount,
			batchSize: config.consolidation.batchSize
		},
		segmentation: { ...config.segmentation },
		roles: { ...config.roles },
		privacy: {
			masterCrossIdentity: config.privacy.masterCrossIdentity,
			crossIdentityRaw: false
		}
	};
}
/**
* Bounds the schema cannot express, checked once at load so a bad deployment
* fails loudly instead of at the first turn.
* @param config - validated config.
* @throws when a bound is inconsistent.
*/
function validateConfig(config: ConfigT): void {
	if (config.path.length === 0) throw new Error("memory-loom: `path` must not be empty");
	if (config.timezone.length > 0 && !isValidTimeZone(config.timezone)) throw new Error(`memory-loom: timezone "${config.timezone}" is not a valid IANA zone`);
	if (config.retrieval.hardCapTokens < config.retrieval.budgetTokens) throw new Error("memory-loom: retrieval.hardCapTokens must be >= retrieval.budgetTokens");
	if (config.consolidation.maxRunSeconds <= config.consolidation.itemTimeoutSeconds) throw new Error("memory-loom: consolidation.maxRunSeconds must exceed itemTimeoutSeconds");
	/*
	* The prefix becomes part of every tool name, so it has to be a name
	* fragment and nothing else. Allowing `-` or a space produces a tool the
	* model's SDK cannot call, and the failure shows up as "the tool is missing"
	* rather than as a bad config value.
	*/
	if (!TOOL_PREFIX_PATTERN.test(config.toolPrefix)) throw new Error(`memory-loom: toolPrefix "${config.toolPrefix}" must start with a lowercase letter and contain only a-z, 0-9 and _ (e.g. "memory_", "loom_")`);
}

