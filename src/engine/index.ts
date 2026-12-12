/**
* How much a standing preference counts relative to a fact in `memory_search`.
*
* bm25 is computed per FTS table and the two tables have different column
* counts, so the raw scores are not on one scale — without a deliberate factor a
* short preference that shares one word with the query can outrank an episode
* that matches on three. Preferences are also already resident in the block
* (the most recent `retrieval.residentPreferences`), so search only has to make
* the older ones *reachable*, not win the ranking.
*/
const PREFERENCE_HIT_WEIGHT = 0.6;
/** recordMessage 的输入：L0Append 去掉引擎自己补齐的四个字段——identityId 由
 *  ensureSession 解析，timezone/purgeAt 由角色与时区推断，createdAt 缺省取当前时钟。 */
interface MessageInput {
	sessionId: string;
	turn: number;
	role: L0Role;
	text: string;
	createdAt?: number;
	timezone?: string | null;
}
/** MemoryEngine 的构造参数（#046）。config 即 toEngineConfig 的输出（EngineConfig）；
 *  其余键可选，缺省行为见构造器（now 缺省 Date.now、diaryRoot 缺省不镜像、
 *  ownerName 缺省「主人」）。 */
interface EngineOptions {
	path: string;
	config: EngineConfig;
	now?: () => number;
	llm?: LlmFn;
	ownerName?: string;
	timezone?: string | null;
	diaryRoot?: string | null;
	/** 仅禁止召回计划追问时持久化 `facts.nudged_at`；不代表其他读取路径均为只读。 */
	recallReadOnly?: boolean;
	/** 到期区只读：`l0_due` 与 `due-scan:*` 不落盘，候选在内存里算。 */
	dueReadOnly?: boolean;
}
/** searchFor 的一行结果。`kind` 决定哪些字段在场：fact 带 quote/quoteVerified/
 *  planEnd，event 带 l0/valence/arousal，quote 带 ref，旁路行带 rare。 */
interface SearchHit {
	kind: string;
	id: number;
	text: string;
	createdAt: number;
	domain: string | null;
	status: string;
	score: number;
	quote?: string | null;
	quoteVerified?: boolean;
	planEnd?: string | null;
	l0?: [number, number];
	valence?: number;
	arousal?: number;
	ref?: string;
	rare?: boolean;
}
/** The memory engine. */
var MemoryEngine = class MemoryEngine {
	config: EngineConfig;
	store: InstanceType<typeof MemoryStore>;
	#now: () => number;
	#llm: LlmFn | undefined;
	#diaryRoot: string | null;
	#timezone: string | null;
	#diaryStamps: Map<string, string> = /* @__PURE__ */ new Map();
	#diaryError: string | null = null;
	#access: Map<number, number> = /* @__PURE__ */ new Map();
	#recallReadOnly = false;
	#recallCache = /* @__PURE__ */ new Map();

	#inFlight: Set<string> = /* @__PURE__ */ new Set();
	#timezones: Map<string, string> = /* @__PURE__ */ new Map();
	#closed = false;
	constructor(options: EngineOptions) {
		this.config = options.config;
		this.#now = options.now ?? (() => Date.now());
		this.#llm = options.llm;
		this.#diaryRoot = options.diaryRoot ?? null;
		this.#timezone = options.timezone ?? null;
		this.#recallReadOnly = options.recallReadOnly === true;
		this.store = new MemoryStore(openDatabase(options.path), { dueReadOnly: options.dueReadOnly === true });
		/*
		* 构造失败必须把刚打开的连接关掉：调用方拿不到这个实例，也就没人能替它
		* close。测试模式的副本清理要把文件删干净，Windows 上还开着的句柄删不掉。
		*/
		try {
			const now = this.now();
			this.store.ensureMaster(MASTER_ID, options.ownerName ?? "主人", now);
			seedPersona(this.store, now);
			try {
				this.store.backfillEventBody(this.config.retrieval);
			} catch {}
		} catch (error) {
			this.store.close();
			throw error;
		}
	}
	/**
	* Open (or create) the store at `options.path`.
	* @param options - path, config, clock and optional model bridge.
	*/
	static open(options: EngineOptions) {
		return new MemoryEngine(options);
	}
	/** Current clock value. */
	now(): number {
		return this.#now();
	}
	/** Close the connection; idempotent. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		try {
			this.syncDiary(1);
		} catch {}
		checkpoint(this.store.db);
		this.store.close();
	}
	/** Where the read-only diary mirror goes, and the last write failure. */
	get diaryMirror(): { root: string | null; error: string | null } {
		return {
			root: this.#diaryRoot,
			error: this.#diaryError
		};
	}
	/**
	* Rewrite the Markdown diary mirror for the newest days that have entries.
	* Idempotent and cheap: a day is rewritten only when its rows changed since
	* this process last wrote it, so calling it from every tick costs two small
	* queries and no I/O when nothing new happened.
	* @param limit - how many of the most recent day files to consider.
	* @returns the files actually written, newest day first.
	*/
	syncDiary(limit: number = 2): string[] {
		if (this.#diaryRoot === null) return [];
		const written = [];
		for (const key of this.store.recentDiaryDays(Math.max(1, limit))) {
			const rows = this.store.diaryOnDay(key);
			if (rows.length === 0) continue;
			const stamp = `${rows.length}:${rows[rows.length - 1].createdAt}`;
			if (this.#diaryStamps.get(key) === stamp) continue;
			try {
				mkdirSync(this.#diaryRoot, { recursive: true });
				const file = join(this.#diaryRoot, `${key}.md`);
				writeFileSync(file, renderDiaryDay(key, rows, this.config.locale, this.#timezone), "utf8");
				this.#diaryStamps.set(key, stamp);
				this.#diaryError = null;
				written.push(file);
			} catch (error) {
				// A read-only checkout or a locked folder must never break capture:
				// keep the entry in SQLite and let the next tick retry.
				this.#diaryError = error instanceof Error ? error.message : String(error);
			}
		}
		return written;
	}
	/**
	* Make sure the session exists and return the identity it speaks for.
	* @param sessionId - harness session id.
	* @param options - client time zone and, when the deployment maps one, an identity.
	*/
	ensureSession(sessionId: string, options: { timezone?: string; identityId?: string } = {}): IdentityRow {
		if (options.timezone !== void 0) this.#timezones.set(sessionId, options.timezone);
		const existing = this.store.getSession(sessionId);
		if (existing !== void 0) {
			if (options.identityId !== void 0 && existing.identityId !== options.identityId) this.store.upsertSession(sessionId, options.identityId, this.now(), existing.timezone);
			return this.store.getIdentity(this.store.getSession(sessionId).identityId) ?? this.store.getIdentity(MASTER_ID);
		}
		if (options.identityId !== void 0) {
			this.store.upsertSession(sessionId, options.identityId, this.now(), options.timezone ?? null);
			return this.store.getIdentity(options.identityId);
		}
		return identityForSession(this.store, sessionId, this.now(), options.timezone ?? null);
	}
	/** The identity a session speaks for. */
	identityOf(sessionId: string): IdentityRow | undefined {
		const session = this.store.getSession(sessionId);
		return (session === void 0 ? void 0 : this.store.getIdentity(session.identityId)) ?? this.store.getIdentity(MASTER_ID);
	}
	/** Record the model route used by the session, for consolidation calls. */
	noteRoute(sessionId: string, provider: string | null, model: string | null): void {
		this.store.noteRoute(sessionId, provider, model);
	}
	/** The zone this session's client reported. */
	/**
	* The zone this session is dated in.
	*
	* Falls back to the deployment zone rather than `null`. That fallback is not
	* cosmetic: a date is resolved once when it is written and again when the
	* block is rendered, and if those two calls disagree by eight hours, a
	* one-day deadline renders as a two-day window — visibly wrong, and only
	* for the fraction of rows written before the session had a zone recorded.
	*/
	timezoneOf(sessionId: string): string | null {
		return this.store.getSession(sessionId)?.timezone ?? this.#timezones.get(sessionId) ?? this.#timezone;
	}
	/**
	* Archive one raw session event (v11).
	*
	* Throws on failure; the caller is the `session/event` handler, which wraps
	* this in its own try/catch and only warns. That split is deliberate: the
	* engine must not decide that a broken archive is harmless, and the handler
	* must not let it break memory capture.
	* @param sessionId - session.
	* @param event - the SessionEvent.
	* @returns the new archive row id, or 0 when already present.
	*/
	captureEvent(sessionId, event) {
		return captureEvent(this.store, this.config, sessionId, event, this.now());
	}
	/**
	* Link an archived event to the L0 row it produced.
	* @param sessionId - session.
	* @param seq - the event's seq.
	* @param l0Id - the L0 row id.
	* @returns whether a new link was written.
	*/
	linkArchive(sessionId, seq, l0Id) {
		return linkArchive(this.store, sessionId, seq, l0Id);
	}
	/** Read-only archive report; no event text is ever included. */
	archiveVerify(options: { sessionId?: string; digestCap?: number; linkCap?: number } = {}) {
		return archiveVerify(this.store, options);
	}
	/**
	* Replayable export of one session's events.
	* @param sessionId - session.
	* @returns events in seq order.
	*/
	exportSession(sessionId: string) {
		return exportSession(this.store, sessionId);
	}
	/**
	* Append one conversation message to L0.
	* @param input - which session and turn, the role, and the text.
	* @returns the L0 row id.
	*/
	recordMessage(input: MessageInput): number {
		const now = input.createdAt ?? this.now();
		const identity = this.ensureSession(input.sessionId, { timezone: input.timezone ?? void 0 });
		const clean = storeText(redactSecrets(input.text), this.config.l0?.maxCharsPerMessage ?? 0);
		if (clean.trim().length === 0) return -1;
		const purgeAt = identity.role === "visitor" ? now + this.config.roles.visitorPurgeHours * 36e5 : null;
		const id = this.store.appendL0({
			sessionId: input.sessionId,
			identityId: identity.id,
			turn: input.turn,
			role: input.role,
			text: clean,
			createdAt: now,
			timezone: this.timezoneOf(input.sessionId),
			purgeAt
		});
		this.store.touchSession(input.sessionId, now, estimateTokens(clean), false);
		this.store.touchIdentity(identity.id, now, purgeAt);
		this.#recallCache.delete(input.sessionId);
		return id;
	}
	/** Close the turn: count it and report whether consolidation is now due. */
	completeTurn(sessionId: string): boolean {
		const now = this.now();
		this.store.touchSession(sessionId, now, 0, true);
		const session = this.store.getSession(sessionId);
		if (session === void 0) return false;
		return this.store.pendingL0(sessionId, 1).length > 0 && session.tokenCount >= this.config.consolidation.triggerTokens;
	}
	/** Flush the write-ahead log before compaction or shutdown (Q50). */
	emergencyFlush(): void {
		checkpoint(this.store.db);
	}
	/**
	* Retrieve and render the memory block for one step.
	* @param sessionId - the session whose identity scopes the recall.
	* @param query - the current user turn; falls back to the most recent user turn.
	* @param cacheKey - a key that changes when the turn changes, to avoid re-running within a step.
	*/
	recallFor(sessionId: string, query?: string, cacheKey?: string) {
		const identity = this.ensureSession(sessionId);
		const effectiveQuery = query ?? this.lastUserText(identity.id);
		const key = `${cacheKey ?? ""}:${effectiveQuery}`;
		const cached = this.#recallCache.get(sessionId);
		if (cached !== void 0 && cached.key === key) return cached.rendered;
		const result = recall({
			store: this.store,
			config: this.config,
			now: this.now(),
			query: effectiveQuery,
			identityId: identity.id,
			sessionId,
			timeZone: this.timezoneOf(sessionId),
			readOnly: this.#recallReadOnly,
			onAccess: (ids) => this.noteAccess(ids)
		});
		const text = renderMemoryBlock(result, this.config, this.timezoneOf(sessionId), this.now());
		/*
		* Record what the block actually cost, not what it was allowed to cost.
		*
		* The two numbers are far apart in practice: on a 268-turn conversation the
		* block renders around 370 tokens against a 2,000-token budget, and it
		* stays near 300 even when the budget is cut to 400 — because what bounds
		* it is `maxItems` and the per-zone caps, not the token budget.
		*
		* That matters to whoever reads `memory_doctor` and concludes "I gave it
		* 2,000 tokens, so it remembers 2,000 tokens". The knob is a ceiling, and
		* the row has to say so with numbers, or the next person tunes it expecting
		* a change that cannot happen.
		*/
		this.store.trace({
			at: this.now(),
			sessionId,
			operation: "render",
			channel: "block",
			detail: {
				tokens: estimateTokens(text),
				budget: this.config.retrieval.budgetTokens,
				lines: text.split("\n").filter((line) => line.startsWith("- ")).length
			},
			/*
			* `durationMs` / `error` have to be spelled out as null: the SQLite
			* driver rejects `undefined` outright ("cannot be bound"), and this
			* call sits inside the prompt guard — so a missing column does not fail
			* loudly, it silently renders an empty memory block. That is exactly
			* how this was found: every probe that reads the block went red while
			* nothing in the logs said why.
			*/
			durationMs: null,
			error: null
		});
		const rendered = {
			text,
			result
		};
		this.#recallCache.set(sessionId, {
			key,
			rendered
		});
		return rendered;
	}
	/** Render the persona card (base zones plus the identity's overlay). */
	personaFor(identityId: string) {
		return renderPersona(this.store.personaZones(), this.store.personaOverlays(identityId), this.config);
	}
	/** Buffer one access; maintenance turns it into stability growth (Q12). */
	noteAccess(ids: number[]): void {
		for (const id of ids) this.#access.set(id, (this.#access.get(id) ?? 0) + 1);
	}
	/** The most recent user text of an identity, used when no query was supplied. */
	lastUserText(identityId: string): string {
		return this.store.recentL0(identityId, 12).find((candidate) => candidate.role === "user")?.text ?? "";
	}
	/**
	* Consolidate one session's pending turns.
	* @param sessionId - the session to fold.
	* @returns the report, or undefined when a run for that session is already in flight.
	*/
	async consolidate(sessionId) {
		if (this.#inFlight.has(sessionId)) return void 0;
		this.#inFlight.add(sessionId);
		try {
			const identity = this.ensureSession(sessionId);
			const timezone = this.timezoneOf(sessionId);
			const session = this.store.getSession(sessionId);
			const report = await consolidateSession({
				store: this.store,
				config: this.config,
				now: this.now(),
				llm: this.#llm,
				route: {
					...session?.lastProvider === null || session?.lastProvider === void 0 ? {} : { provider: session.lastProvider },
					...session?.lastModel === null || session?.lastModel === void 0 ? {} : { model: session.lastModel }
				},
				timezone,
				canUseLlm: (id) => this.dailyCalls(id) < this.config.consolidation.dailyLlmCalls,
				recordUsage: (id, calls, inputTokens, outputTokens) => {
					this.store.addUsage(id, dayKey(this.now(), timezone), calls, inputTokens, outputTokens);
				}
			}, sessionId, identity);
			this.#recallCache.delete(sessionId);
			return report;
		} finally {
			this.#inFlight.delete(sessionId);
		}
	}
	/**
	* Rebuild retrieval aliases for facts that have none.
	*
	* The gap this closes is the one `memory_doctor` only reported: every fact
	* written before v2 (and every imported row) is reachable only by the exact
	* words it was stored with. Aliases are normally written at extraction time,
	* one fact at a time, by a model that already had the conversation in front
	* of it — a backlog cannot be filled that way, so this drains it in batches.
	*
	* Two things it refuses to do: spend beyond today's budget (it stops and
	* reports what is left), and guess. A batch that fails costs one attempt and
	* leaves its rows untouched for the next run.
	* @param input - whose facts, how many, and the route to use.
	* @returns counts: filled, calls, remaining, and why it stopped.
	*/
	async rebuildAliases(input) {
		const limit = this.config.consolidation.aliasCount;
		if (limit <= 0) return {
			ok: false,
			reason: "disabled",
			filled: 0,
			calls: 0,
			remaining: 0,
			asked: 0
		};
		if (this.#llm === void 0) return {
			ok: false,
			reason: "no-model",
			filled: 0,
			calls: 0,
			remaining: 0,
			asked: 0
		};
		const wanted = Math.max(1, Math.min(input.limit ?? 60, 400));
		const items = this.store.factsMissingAliases(input.identityId, wanted);
		let filled = 0;
		let calls = 0;
		let stopped = "done";
		for (let index = 0; index < items.length; index += INTAKE_ALIAS_BATCH) {
			if (this.dailyCalls(input.identityId, input.sessionId) >= this.config.consolidation.dailyLlmCalls) {
				stopped = "budget";
				break;
			}
			const slice = items.slice(index, index + INTAKE_ALIAS_BATCH);
			const prompt = aliasBackfillPrompt(slice, this.config.locale, limit);
			let reply;
			try {
				reply = await withTimeout((signal) => this.#llm({
					system: ALIAS_SYSTEM,
					prompt,
					provider: input.route?.provider,
					model: input.route?.model,
					maxTokens: 800,
					signal
				}), this.config.consolidation.itemTimeoutSeconds * 1e3, input.signal);
			} catch {
				stopped = "failed";
				break;
			}
			calls++;
			this.store.addUsage(input.identityId, dayKey(this.now(), this.timezoneOf(input.sessionId)), 1, Math.ceil(prompt.length / 3), Math.ceil(String(reply?.text ?? "").length / 3));
			const json = parseJsonReply(String(reply?.text ?? ""));
			const list = Array.isArray(json?.["items"]) ? json["items"] : [];
			for (const entry of list) {
				if (typeof entry !== "object" || entry === null) continue;
				const at = Number(entry["i"]);
				if (!Number.isInteger(at) || at < 0 || at >= slice.length) continue;
				const aliases = cleanAliases(entry["a"], limit);
				if (aliases.length === 0) continue;
				if (this.store.updateFactAliases(slice[at].id, aliases, this.now(), limit)) filled++;
			}
		}
		this.#recallCache.clear();
		const left = asNumber$1(this.store.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE identity_id = ? AND status IN ('active','disputed') AND aliases = ''").get(input.identityId)["n"]);
		return {
			ok: true,
			reason: stopped,
			filled,
			calls,
			asked: items.length,
			remaining: left
		};
	}
	/** Sessions whose unconsolidated work is due. */
	dueSessions(): SessionRow[] {
		return this.store.sessionsDue(this.now(), this.config.consolidation.triggerTokens, this.config.consolidation.idleMinutes);
	}
	/**
	* Model calls used by an identity today.
	*
	* 日键必须和记账时用的那个一致，否则「今天用了几次」会在预算还有的时候
	* 报满。记账写的是 `dayKey(now, timezoneOf(sessionId))`，这里原来自己找了
	* 一个时区（这个身份的**第一个**会话的），两者在身份下有多段不同时区的
	* 会话时不是同一天——`memory_import(aliases=true)` 因此会在 `dailyLlmCalls=2`
	* 的库上调第三次模型。传 sessionId 就按同一个口径算。
	* @param identityId - whose budget.
	* @param sessionId - the session the spend would be charged to.
	*/
	dailyCalls(identityId: string, sessionId?: string): number {
		const timezone = sessionId === void 0 ? this.store.listSessions().find((item) => item.identityId === identityId)?.timezone ?? null : this.timezoneOf(sessionId);
		return this.store.dailyCalls(identityId, dayKey(this.now(), timezone));
	}
	/** Run the periodic pass. */
	maintain() {
		return runMaintenance({
			store: this.store,
			config: this.config,
			now: this.now(),
			pendingAccess: this.#access
		});
	}
	/**
	* Search facts and episodes. Cross-identity reads are master-only and never
	* reach raw turns (Q21).
	* @param input - query, caller, optional target identity.
	*/
	searchFor(input) {
		const targetId = input.identityId ?? input.actor.id;
		const cross = targetId !== input.actor.id;
		if (cross && !canCrossQuery(input.actor)) return [];
		const target = this.store.getIdentity(targetId);
		if (target === void 0) return [];
		const match = compileMatch(input.query);
		if (match === void 0) return [];
		const limit = Math.max(1, Math.min(50, input.limit ?? 10));
		/*
		* 候选池就是 `limit`，试过放大，撤回了。
		*
		* 动机是：212 题里 138 题只返回 2 行（原话兜底），均值 2.9，十来个名额大半
		* 空着——看着像「取 10 条筛掉 7 条」，于是先取 5 倍再过闸门、最后截到
		* `limit` 应该只有好处。
		*
		* 实测三条都不成立：(1) 只放大池子、其余不动，3 个冒烟话题的行数一位不变；
		* (2) 池子放大到 50 之后，靠 `aliasHit` 旧旁路进来的行也一并进来了，它们按
		* 原分排序，把原话指针挤到第 3 位——净回退的来源不是新旁路，是池子；
		* (3) 未命中题里能过闸门的候选只有 1.3% 落在第 10 名之后（`diag-21-rank`）。
		* 所以放大只增加 CPU。
		*/
		const pool = limit;
		const hits: SearchHit[] = [];
		const seen = /* @__PURE__ */ new Set();
		/*
		* The `l0` ranges the item pass already points at. The raw fallback at the
		* bottom reads the same table, so without this a search would print the
		* same exchange twice — once as the event built from it, once as the quote.
		*/
		const covered: { from: number; to: number }[] = [];
		/*
		* 只靠实词旁路进来的行记在这里（`kind:id`）。
		*
		* 记它们是为了算 `relaxedTop` 时把它们排除掉：原话指针的分数是锚在
		* 「条目通道最高分 × .95」上的（`:9296`），只要旁边新进来一条条目，
		* 原话指针就会被压到它下面——而被挤掉的正是取面时展开的那两条指针。
		* 旁路行本来就该排在所有行之后，不该参与这个锚。
		*/
		const tailRows: SearchHit[] = [];
		/*
		* One collector for both passes. `factor` scales the bm25 score so a
		* relaxed hit can never outrank a strict one; `guard` drops candidates
		* that share too little of the query to be worth showing.
		*/
		const pushFact = (fact: FactRow, score: number) => {
			if (seen.has(`fact:${fact.id}`)) return;
			if (cross && !isVisibleCrossIdentity(target.role, fact)) return;
			seen.add(`fact:${fact.id}`);
			/*
			* Remember where this fact came from, for the raw fallback. A fact's
			* `sourceIds` is the inclusive l0 range it was read out of, so the two
			* channels can be reconciled without comparing text.
			*/
			const source = fact.sourceIds ?? [];
			if (source.length > 0) covered.push({
				from: source[0],
				to: source[source.length - 1]
			});
			hits.push({
				kind: "fact",
				id: fact.id,
				text: fact.text,
				/*
				* The verbatim sentence this fact was read out of. It has been
				* in `evidence` since the extractor started recording it, and
				* `quoteMatches` has been checking it, but no read path ever
				* printed it: a hit said 「按摩椅被同事评价为智商税」 and lost
				* both who said it and under what condition. Carried here so
				* the search line can put evidence in front of the summary.
				*/
				quote: typeof fact.evidence?.quote === "string" && fact.evidence.quote.length > 0 ? fact.evidence.quote : null,
				quoteVerified: fact.evidence?.quoteVerified === true,
				createdAt: fact.createdAt,
				domain: fact.domain,
				status: fact.status,
				/*
				* A closed plan is still a record worth finding — it is how "上次
				* 看房后来怎么样了" gets answered. But printed bare it reads as a
				* promise still standing, which is the one reading the block goes
				* out of its way to prevent. Carry the ending here so the search
				* line can say it.
				*/
				planEnd: fact.kind === "plan" && fact.resolvedAt !== null ? fact.outcome : null,
				score
			});
		};
		const collect = (expr, factor, guard) => {
			const solid = this.config.retrieval.solidOverlap;
			/*
			* 只靠「共享几个实词」进来的行不进 `hits`，进 `tailRows`，最后追加。
			*
			* 它进来的理由比「比例闸门」弱，而且这个排序有具体用处：取面脚本（和
			* 产品的展开策略）只展开结果里最前面的一两条指针。如果旁路行参与排序，
			* 被挤掉的正是原来那两条指针——Benchmark 2.1 上量到过这个回退：让它们
			* 参与排序时是 +13/−5，那 5 道题不是「找不到了」，是「原话还在库里，
			* 但展开的指针换人了」。改成末尾追加之后，同一批题是 +13/−0。
			*/
			for (const fact of this.store.searchFacts(targetId, expr, pool)) {
				if (guard > 0 && containment(input.query, rowText(fact)) < guard && !aliasHit(input.query, fact.aliases) && !overlapHit(this.store, targetId, input.query, fact)) {
					const solidPass = solidHit(input.query, fact, solid);
					const rarePass = this.config.retrieval.rareTail && rareTokenHit(this.store, targetId, input.query, rowText(fact));
					if (!solidPass && !rarePass) continue;
					/* 稀有词命中且开了 `rareInHits`：不追加，落到下面按放宽档抢位。 */
					if (!(rarePass && this.config.retrieval.rareInHits)) {
					/*
					* 不写 `seen`：这里只是「放不下先记着」。写进去的话，一行在严格轮被
					* 闸门挡下、进了尾部，到了放宽轮就再也不能被正式收进来——实测
					* `P17-CASE-046/d45` 就是这么退的：金标原本在放宽轮被收进前两条，
					* 结果整条掉到末尾的追加档。重复入队由输出端的 `have` 去重。
					*/
					tailRows.push({ kind: "fact", id: fact.id, rare: rarePass === true, text: fact.text, quote: typeof fact.evidence?.quote === "string" && fact.evidence.quote.length > 0 ? fact.evidence.quote : null, quoteVerified: fact.evidence?.quoteVerified === true, createdAt: fact.createdAt, domain: fact.domain, status: fact.status, planEnd: fact.kind === "plan" && fact.resolvedAt !== null ? fact.outcome : null, score: 0 });
					continue;
					}
				}
				pushFact(fact, Math.max(.001, -fact.bm25) * factor);
			}
			for (const event of this.store.searchEvents(targetId, expr, pool, this.config.retrieval.eventBodyWeight)) {
				const body = eventText(event);
				if (seen.has(`event:${event.id}`)) continue;
				if (guard > 0 && containment(input.query, `${body} ${event.aliases}`) < guard) {
					const solidPass = solidHit(input.query, { text: body, aliases: event.aliases }, solid);
					const rarePass = this.config.retrieval.rareTail && rareTokenHit(this.store, targetId, input.query, `${body} ${event.aliases}`);
					if (!solidPass && !rarePass) continue;
					if (!(rarePass && this.config.retrieval.rareInHits)) {
						tailRows.push({ kind: "event", id: event.id, rare: rarePass === true, l0: [event.l0From, event.l0To], text: body, createdAt: event.endedAt, domain: event.domain, status: event.status, valence: event.valence, arousal: event.arousal, score: 0 });
						continue;
					}
				}
				seen.add(`event:${event.id}`);
				covered.push({
					from: event.l0From,
					to: event.l0To
				});
				hits.push({
					kind: "event",
					id: event.id,
					l0: [event.l0From, event.l0To],
					text: body,
					createdAt: event.endedAt,
					domain: event.domain,
					status: event.status,
					valence: event.valence,
					arousal: event.arousal,
					/*
					* 只靠原话列命中的行（§126.5）：压到摘要命中之后，但仍留在
					* `limit` 内。它买到的是「这一行现在能被字面找到」，代价是
					* 不再抢在已有行前面——714 的 `P20-CASE-020` 就是被抢掉前 2 位
					* 之后，`toolR10` 从 100% 掉到 55.1%。
					*/
					score: Math.max(.001, -event.bm25) * factor * (event.bodyOnly ? this.config.retrieval.eventBodyPenalty : 1)
				});
			}
			/*
			* Standing preferences, on their own pass.
			*
			* They were resident-only: the block offers the newest
			* `retrieval.residentPreferences`（默认 3）every turn, and everything past
			* that cut could only be recalled by a query that happened to share their
			* bigrams. So the fourth standing rule onward was reachable by no tool at
			* all — 「我有什么忌口」 returned 没有找到相关记忆 while the rule sat in the
			* table. This pass is the missing entrance.
			*
			* Cross-identity queries skip it on purpose: a preference carries no
			* visibility flag (unlike facts, which are gated by `isolated`), and the
			* master's cross-read is documented to return the other person's *facts*.
			* Returning their private standing instructions would widen that door
			* without anyone asking for it.
			*/
			if (!cross) for (const preference of this.store.searchPreferences(targetId, expr, limit)) {
				if (seen.has(`preference:${preference.id}`)) continue;
				if (guard > 0 && containment(input.query, preference.text) < guard) continue;
				seen.add(`preference:${preference.id}`);
				hits.push({
					kind: "preference",
					id: preference.id,
					text: preference.text,
					createdAt: preference.createdAt,
					domain: null,
					status: "active",
					score: Math.max(.001, -preference.bm25) * factor * PREFERENCE_HIT_WEIGHT
				});
			}
		};
		collect(match, 1, 0);
		/*
		* 严格命中有几条。
		*
		* 「派生层给足了就不要再翻原话」这个判断，原来数的是 `hits.length`——可那
		* 个数字在放宽那一路跑完之后就不再是「严格命中」了。放宽是按 OR 加的，一次
		* 能塞进十几条弱相关，于是 `hits.length` 永远大于 3，原话通道再也不会启动。
		* 实测这就是本轮最大的回退源：事实一多，职业题从 80% 掉到 52.5%，因为答案
		* 只活在一句原话里，而派生层用十二条「她今天很忙」把它挡在了门外。
		*
		* 这里只数严格那一轮的产出，两条通道的判断才回到各自的语义上：严格命中够
		* 了，原话不必翻；严格命中是空的，派生层就是猜的，原话必须并进去。
		*/
		const strictHits = hits.length;
		const strictTop = hits.reduce((best, hit) => Math.max(best, hit.score), 0);
		/*
		* The strict expression ANDs every bigram, so a sentence phrased in the
		* user's own words often finds nothing even when the memory exists. Retry
		* with OR only when the first pass came back thin — otherwise a long query
		* would drag in everything that shares one common bigram.
		*/
		if (strictHits < this.config.retrieval.relaxBelow && this.config.retrieval.relaxMatch) {
			const loose = compileLooseMatch(input.query);
			if (loose !== void 0) collect(loose, this.config.retrieval.relaxPenalty, this.config.retrieval.relaxMinOverlap);
		}
		/*
		* The slot chain, on the same reasoning as `recall`'s third channel:
		* 「这份配置改过哪些次」 is not a thin lexical query, it is a query whose
		* answer is a *series*, and bm25 has no notion of a series. Anchored
		* just under the best lexical hit so a strict hit on the same question
		* still leads, and ordered as returned — newest value first.
		*/
		const slotMax = this.config.retrieval.slotMax;
		if (slotMax > 0) {
			const top = hits.reduce((best, hit) => Math.max(best, hit.score), 0);
			const anchor = top > 0 ? top * .95 : 1;
			/*
			* `limit`, not `slotMax`: this is an explicit request for up to N
			* entries, and a caller asking for 50 is asking for a chain, not for
			* a block. Capping it here made every chain longer than the block
			* budget unreadable through the one tool that exists for reading
			* past the budget.
			*/
			const chain = this.store.slotFacts(targetId, input.query, limit);
			chain.forEach((fact, index) => pushFact(fact, anchor * (1 - index * 1e-3)));
		}
		/*
		* The raw-turn fallback.
		*
		* Everything above searches the derived layer, and the derived layer is
		* lossy: on chat-memory-bench under the rule path a 268-turn history
		* becomes 33 facts, so most questions cannot be answered by anything a
		* fact can express. When this pass is what finds the answer, the hit is a
		* pointer into `l0` — a ref the caller can expand — not a transcript.
		*
		* It only runs when the *strict* item pass came back thin: relaxed items
		* are guesses, and letting them count as "items matched" is what shut this
		* pass off entirely once the derived layer started holding more rows. It
		* never runs cross-identity: raw turns are the one thing a cross read is
		* documented not to reach.
		*/
		if (this.config.retrieval.rawSearch && !cross && this.config.retrieval.rawHits > 0 && strictHits < this.config.retrieval.relaxBelow) {
			/*
			* `compileLooseMatch` keeps the first 12 bigrams because the item pass
			* needs the OR to stay narrow — a wide one drags in half the store and
			* the 0.25 containment gate then has to throw it all away. The raw pass
			* has no such gate: bm25 ranks, and only the top few rows are read. So
			* it takes the whole question, which is the difference between
			* 「我想更新一下自己的介绍，现在在苏州是做什么工作的」 matching on
			* 介绍（前十一个二元组）and matching on 苏州（第十四个）.
			*
			* Not unbounded either: the expression goes to FTS5 as one OR per
			* bigram, and a pasted ten-thousand-character document would build ten
			* thousand of them. 200 is five times the longest question in the
			* benchmark, so no real query is cut and no query can turn into a scan.
			*/
			const loose = compileLooseMatch(input.query, 200) ?? match;
			/*
			* 问「我自己的基本信息」时，把自述的说法也送进 FTS。
			*
			* 「我全名咋写」「多大来着」在库里对应的是「我叫沈知夏，知了的知，
			* 夏天的夏，24」——两组二元组一个也不相交，靠排序怎么调都够不着，
			* 因为那句话从来没进过候选集。这不是排序问题，是表达问题：同一个
			* 事实，问的人用「全名」，记的人用「我叫」。
			*
			* 只在派生层空手时（这一整段的前提）才加，且只加这几组最常见的
			* 自述开头。加「我是」会把「我是说」「我是这么想的」一起带进来，
			* 所以不收。
			*/
			const identityAdd = [identitySay(input.query), addressSay(input.query)].filter((part) => part.length > 0).join(" ");
			const expr = identityAdd.length > 0 ? `${loose} OR ${compileLooseMatch(identityAdd, 20)}` : loose;
			const relaxedTop = hits.reduce((best, hit) => Math.max(best, hit.score), 0);
			/*
			* 40 rows, not `rawHits * 6`.
			*
			* The pool is no longer read top-down; it is re-ranked by content-word
			* hits and then spread across days. The answer to 「后来交了吗」 is a
			* long sentence that bm25 buries around rank fifteen (length
			* normalisation), so a pool of six rows does not contain it at all and
			* no amount of re-ranking can recover what was never fetched.
			*/
			const ranked = rankQuoteRows(this.store.searchL0(targetId, expr, 40), input.query, identityAdd);
			/*
			* Anchored *under* the item pass, on the slot chain's reasoning: a raw
			* turn is the fallback, so it must not outrank a fact somebody wrote
			* down. When nothing was found the anchor is 1, which only has to be
			* internally consistent — these hits are then the whole result and
			* their own order is what the caller sees.
			*
			* 「派生层是不是在猜」这个判断试过三版，全部撤回，记在这里免得下次再
			* 走一遍：
			*   ① 严格命中为空就翻转 → 19 道题的第一条变成无关原话（「我妈生日
			*      是哪天」捞到的 event 是对的，却被压下去）
			*   ② 派生层正文和问句零重合就翻转 → 第三方事实 −3.4，因为「我姐那
			*      口味」的答案本身就是一条只靠别名的画像
			*   ③ 比两边各占多少重合 → −5.2，画像那一侧的正文重合天然是零
			*
			* 三次都栽在同一处：P17「我妈托我周一送的合影，后来送到了吗」要的是
			* 两条原话，P16「我姐那口味」要的是一条画像，两者的派生层都只共享
			* 一个称谓。用「重合多少」分不开它们，而分开它们的那个东西——这一句
			* 到底在讲谁的哪件事——正是抽取层还没解出来的实体/属性，检索层没有
			* 素材可判。文献里的做法也是把这件事放在索引侧（Mem0 的自足句、Zep
			* 的实体边），不是排在检索侧。所以这一格留空，不用排序去补。
			*/
			const anchor = relaxedTop > 0 ? relaxedTop * .95 : 1;
			/*
			* One row per turn, best first. A turn is one exchange, so two rows of
			* the same turn expand to the same `#L` span — they are one pointer,
			* and spending both slots on it is what kept every answer inside the
			* day the question was first raised.
			*/
			const perTurn: { row: { id: number; sessionId: string; turn: number; role: string; text: string; createdAt: number; bm25: number }; hits: number; own: Set<string>; led: boolean }[] = [];
			const turnSeen = /* @__PURE__ */ new Set();
			for (const one of ranked.rows) {
				if (turnSeen.has(one.row.turn)) continue;
				turnSeen.add(one.row.turn);
				perTurn.push(one);
			}
			/*
			* Pick the remaining slots by what the seed does *not* already say.
			*
			* Two different questions hide behind one mechanism. 「耳机和围巾分别
			* 送到哪了」 needs the sentence about 围巾, which is often in the same
			* evening as the one about 耳机 — forcing a different day would skip
			* it. 「后来交了吗」 needs the sentence about the day it was handed in,
			* which shares every word with the first one — and there, a different
			* day is the only thing that separates the two.
			*
			* So: a different day leads, because a sentence about another moment is
			* what answers 「后来呢」; 「后来」 additionally prefers the completed
			* sentence over the overdue one — 写好了，交稿 beats 还没交，逾期了.
			* 「分别」 is the exception: two things being compared usually happen
			* in the same evening, so there a word the seed does not carry leads.
			* The sort is stable, so anything still equal keeps bm25 order.
			*/
			const picked: { row: { id: number; sessionId: string; turn: number; role: string; text: string; createdAt: number; bm25: number } | { sessionId: string; turn: number; from: number; to: number; at: number; createdAt: number; text: string }; own: Set<string>; hits: number }[] = [];
			/*
			* 并进同一个指针的那些句子。声明在这里是因为下面的输出循环要用到它，
			* 而挑选发生在上面那个分支里。
			*/
			const merges = /* @__PURE__ */ new Map();
			if (perTurn.length > 0) {
				const tz = this.timezoneOf(input.sessionId);
				const events = /* @__PURE__ */ new Map();
				const eventKeyOf = /* @__PURE__ */ new Map();
				for (const one of perTurn) {
					const key = eventDayKey(one.row.text, one.row.createdAt, tz);
					eventKeyOf.set(one.row, key);
					if (key === null) continue;
					const bucket = events.get(key);
					if (bucket === void 0) events.set(key, [one]);
					else bucket.push(one);
				}
				/*
				* 种子的同一事件里有更晚的一次陈述时，指针给那一句。
				*
				* 这是双时间轴里那条一直成立的规矩：同一个 valid time 上，最新的
				* transaction time 才是这件事**现在**的说法。计划句往往更短、更
				* 贴问句的字面（问句里的「明天」它也有），bm25 就先抓它；可计划
				* 只说「要去」，没给结果。前一天说「明天去开药」，当天说「去了，
				* 排了快一个钟头」——要的是后者。
				*
				* 换的是**指针**，不是内容：被换下来的那句并进同一个区间（`absorb`），
				* 一次 `memory_expand` 两段都在。
				*/
				let seed = perTurn[0];
				const firstEvent = eventKeyOf.get(seed.row) ?? null;
				if (firstEvent !== null) {
					const later = (events.get(firstEvent) ?? []).reduce((best, one) => one.row.createdAt > best.row.createdAt ? one : best, seed);
					if (later !== seed && later.row.createdAt > seed.row.createdAt && sharedContent(later.own, seed.own) >= SAME_EVENT_OVERLAP) seed = later;
				}
				picked.push(seed);
				const seedCovered = new Set(ranked.strong.filter((token) => seed.own.has(token)));
				const wantLater = LATER_INTENT.test(input.query);
				/*
				* 「最初是什么，后来改成什么」——一句话里两个时间端。
				*
				* 这类问句几乎总会被「后来」那个词面命中抓走（交付、改动、结果
				* 那些句子更长也更显眼），于是种子是**后来**那条，而两个问题
				* 里只有一个被回答了。选点只能往一个方向走，那就得看问句要的是
				* 哪一端：问到「最初/最早/当初」时，第二条往种子**之前**找。
				*
				* 这不是新机制，是把「跨天」这个方向掰过来。两个方向同时出现时
				* 以前者为准：种子既然是后来的那条，缺的就是原来那条。
				*/
				const wantEarlier = EARLIER_INTENT.test(input.query);
				/*
				* 同一件事只占一个名额，留下的那一句取**最晚的一次陈述**。
				*
				* 双时间轴（Zep / Graphiti 的 valid time）里，一个事件的两种说法
				* 是两个 transaction time：前一天说「明天陪我爸去开药」，当天说
				* 「今天去了，排了快一个钟头」。两句的字面几乎打平（同一个人、
				* 同一家医院、同一个「排队」），谁在前只看 bm25 的长度归一化，
				* 而计划句更短，于是拿到名额的偏偏是那句没给出结果的。
				*
				* 事件日相同 → 同一件事 → 这不是第二个信息点，第二个名额该给
				* 另一件事。同一事件内保留最晚说的那句：计划在前、结果在后，最
				* 晚那次陈述最接近「这件事到底怎么了」。
				*
				* 只在**算得出事件日**时生效（约 9% 的证据对，见 §52.6），算不出
				* 就是不知道，不能默认「当天」，否则每句话都会长出一个假事件日。
				* 同一天还要求有共同的实词——「明天去银行」和「明天她生日」是两件
				* 事，只是恰好同一句「明天」。
				*/
				const seedEvent = eventKeyOf.get(seed.row) ?? null;
				/*
				* 每组取最晚说的那句当代表，同组其余的只有和它**讲的是同一件事**
				* （共同的实词够多）才算重复。同一天的两件不相干的事只是共享了
				* 一个「明天」，那是两个信息点，不能并。
				*/
				const demoted = /* @__PURE__ */ new Set();
				/*
				* 同一件事的另一句不另占名额，并进代表句那个指针里。
				*
				* 「原定几号」和「后来排了多久」常常就是同一件事的前后两句，拆成
				* 两个指针要两个名额，合成一段只要一个，而这正是 `memory_expand`
				* 该给的东西：一个事件的完整经过——先怎么说的，后来怎么了。
				*
				* 只在同一段对话里并，且相隔不能太远（`MERGE_TURN_GAP`）。跨会话的
				* `#L` 区间会横穿别人的轮次；相隔太远的两句中间夹着的全是无关对话，
				* 推给模型就是噪声。
				*/
				const absorb = (host, one) => {
					demoted.add(one.row);
					if (one.row.sessionId !== host.sessionId) return;
					if (Math.abs(one.row.turn - host.turn) > MERGE_TURN_GAP) return;
					const list = merges.get(host);
					if (list === void 0) merges.set(host, [one.row]);
					else list.push(one.row);
				};
				for (const [key, bucket] of events) {
					const last = bucket.reduce((best, one) => one.row.createdAt > best.row.createdAt ? one : best, bucket[0]);
					/*
					* 与种子同事件：那个名额已经被种子占了，组里其余的都并进种子的
					* 指针——「我今天说的」和「我后来补充的」对提问者是同一件事。
					*/
					if (key === seedEvent) {
						for (const one of bucket) if (one.row !== seed.row) absorb(seed.row, one);
						continue;
					}
					for (const one of bucket) {
						if (one === last) continue;
						if (sharedContent(last.own, one.own) < SAME_EVENT_OVERLAP) continue;
						absorb(last.row, one);
					}
				}
				const sameThingOf = (one) => demoted.has(one.row) ? 1 : 0;
				const rest = perTurn.filter((one) => one !== seed).map((one) => {
					/*
					* 「另一天」按日历日算，不按 24 小时。
					*
					* 这里原来比的是时间差 ≥ 24 小时。可对话里的「第二天」是日历上
					* 的次日：5/8 18:10 说「挪到阳台里侧」，5/9 11:17 说「浇水壶放
					* 阳台门旁边」，只隔 17 小时，被判成同一天——于是「跨天优先」这条
					* 把它推到后面，第二个名额给了一个四月下旬的旧轮。**答案就是次日
					* 那句**，它却因为「不够 24 小时」失去了唯一一次机会。
					*
					* 用 `dayKey` 而不是 `floor(ts / 864e5)`：跨零点的会话（23:50 与
					* 次日 00:10）在 UTC 的整日边界上会切错，而这里是本地日历日。
					*/
					const far = dayKey(one.row.createdAt, tz) !== dayKey(seed.row.createdAt, tz) ? 1 : 0;
					/*
					* 完成态与「更晚」都只在「跨天且晚于种子」的前提下算数。同一天里
					* 先后两句是同一段对话的上下句，不是「后来」；早于种子的完成态是
					* 上一件事的结局，更不是。把这两种当第二条，等于用一个名额买了
					* 种子的邻居。
					*/
					const later = wantLater && far === 1 && one.row.createdAt > seed.row.createdAt ? 1 : 0;
					return {
						one,
						gain: ranked.strong.filter((token) => !seedCovered.has(token) && one.own.has(token)).length,
						settled: later === 1 && DONE_MARK.test(one.row.text) && !UNDONE_MARK.test(one.row.text) ? 1 : 0,
						later,
						earlier: wantEarlier && far === 1 && one.row.createdAt < seed.row.createdAt ? 1 : 0,
						sameThing: sameThingOf(one),
						far
					};
				});
				/*
				* 问「分别」的时候，两件事常常发生在同一天，硬要跨天就会把其中一件
				* 换掉。所以只有问句明确点名了两件事时才先按互补排；其余情况仍然
				* 先跨天——「后来呢」靠的是日子，不是词。
				*/
				const paired = PAIRED_INTENT.test(input.query);
				rest.sort((a, b) => {
					if (paired && a.gain !== b.gain) return b.gain - a.gain;
					if (wantEarlier && a.earlier !== b.earlier) return b.earlier - a.earlier;
					if (a.sameThing !== b.sameThing) return a.sameThing - b.sameThing;
					if (wantLater && a.settled !== b.settled) return b.settled - a.settled;
					if (wantLater && a.later !== b.later) return b.later - a.later;
					if (a.far !== b.far) return b.far - a.far;
					// 其余保持 bm25 顺序：同一个条件里，命中多的本来就该在前。
					return 0;
				});
				if (this.config.retrieval.rawHits >= 2 && rest.length > 0) picked.push(rest[0].one);
				if (this.config.retrieval.rawHits >= 3 && rest.length > 1) picked.push(rest[1].one);
				/*
				* 承诺 → 履约。
				*
				* 问到「欠几件、讲过哪件」时，命中那句永远是当初的承诺，而答案在
				* 它之后某一轮——「先还一件，还剩两件」。那一轮与问句的二元组交集
				* 是空的（问句说「欠/见闻」，它说「还/件/人名」），所以它根本不在
				* 候选池里，跨天也好、完成态也好，都轮不到它。
				*
				* 只有从承诺那一轮往后走才够得着。位置给第二位：问句既然落在承诺
				* 上，它要的多半是这条线走到哪了。原来那两条不删，让到后面去——
				* 换掉它们要拿一次真实的失分来赔，而多给一条只多一段预览。
				*
				* 先走同一段对话，走不到结局再按时间跨会话找。承诺的兑现常常不在
				* 当晚那段对话里：今晚说「我欠你三件事」，下周换了会话才说「先还
				* 一件」。两段对话的轮号各自从 1 起，`session_id` 对不上，只有
				* `created_at` 是同一条轴。跨会话只在同会话一无所获时才走，因为
				* 它没有轮号边界，捞到的是这个人往后说过的一切。
				*/
				if (COMMIT_MARK.test(seed.row.text) && OWED_INTENT.test(input.query)) {
					const endingsOf = (rows) => rows.filter((row) => row.at - seed.row.createdAt <= CHAIN_WINDOW && row.text.length <= SETTLE_MAX_CHARS && SETTLE_MARK.test(row.text) && !COMMIT_MARK.test(row.text));
					let endings = endingsOf(this.store.turnsAfter(targetId, seed.row.sessionId, seed.row.turn, CHAIN_SCAN));
					if (endings.length === 0) {
						const across = this.store.turnsAfterAt(targetId, seed.row.createdAt, CHAIN_SCAN).filter((row) => row.sessionId !== seed.row.sessionId);
						endings = endingsOf(across);
					}
					/*
					* 先找真正办成的那一句，找不到才退回到「还没交」。
					* 「写好了，交稿」和「还没交，逾期了」都是结局，可问到「后来
					* 交了吗」时只有一个算答案；两者距离承诺都只有一天，光看顺序
					* 分不出来，得看时态。都没有就一个都不接——空着比编一条好。
					*/
					const settledRow = endings.find((row) => DONE_MARK.test(row.text) && !UNDONE_MARK.test(row.text)) ?? endings[0];
					if (settledRow !== void 0 && !picked.some((one) => one.row.turn === settledRow.turn && one.row.sessionId === settledRow.sessionId)) {
						picked.splice(1, 0, {
							row: settledRow,
							own: new Set(tokensOf(settledRow.text)),
							hits: 0
						});
						if (picked.length > CHAIN_SLOTS) picked.length = CHAIN_SLOTS;
					}
				}
				/*
				* 话题链：问「这件事走到哪了」时，把话题上**最新那一轮**接成第二条指针。
				*
				* 与上面那条承诺链挂在同一处（挑选之后补一条），但入口与位置都不同：
				* 承诺链要
				* 种子里有「答应/说好/欠」，话题链只要问句在问进度。原因在 §63 量的
				* 那 11 条计分事实上——「上次聊灯箱时，事情进行到哪一步了」的答案
				* 「师傅发来报价了」，与问句共享 **0 个字**，它既不在词面候选池里，
				* 也不在任何一条打分规则的射程内；能连起来的只有「同一个话题」。
				*
				* 锚点不取 bm25 的种子，取问句里 DF 最低的那个二元组（`topicAnchor`）。
				* 种子是「和整句最像的那一行」，这类问句里它通常是一句闲话：真正提到
				* 话题的那轮只有 1 个二元组命中，排在后面。DF 才是「这个词有多专指」。
				*
				* §77 起日常路径不再走这条锚点：DF 最小的那个二元组常常不是词（「我之」
				* 「爸问」这种跨词碎片），判据换成「和整句问句共享两个内容词」。下面这段
				* 保留为兜底——`recentTopicTurns` 一条都没找到时才落到这里。
				*
				* 之后那一轮按 Zep 的那条规矩取**最晚**的一次陈述：同一话题上「现在
				* 的说法」才是「走到哪了」的答案，最早那句只是这件事的开头——而开头
				* 恰恰是种子已经拿到手的那一句。
				*
				* `wantLater` 也走这个入口（§76）。`LATER_INTENT` 原本只管「两个时间
				* 端里取哪一端」，前提是两端都已在候选池里；可 Benchmark 2.1 上量下
				* 来，79 道未命中题里 **48 道（60.8%）检索到的条目全部早于答案轮**，
				* 第二端根本不在池里。原因不难理解：第一次介绍某件事时会把细节说
				* 全，所以「早期提及」在词面上最像问句，而最终结果只有一句「去晚了，
				* 被换走了」。这类问句要的正是话题链上最晚那一轮，与进度问句同一个
				* 机制，只是入口判据不同。
				*
				* 触发面从 10/212 扩到 56/212：miss 从 2 道变 22 道，同时有 34 道本
				* 来判对的题也会进来。风险由「只追加不插队」兜住——补的那条排在原
				* 有指针之后，前两条不动（§63、§71 两处都量过这一点）。
				*/
				const topicOn = this.config.retrieval.topicTrigger === "always" || PROGRESS_INTENT.test(input.query) || wantLater;
				if (topicOn) {
					/*
					* §77：判据从「最稀有的二元组」换成「最近几轮里真的在谈这件事的那几轮」。
					*
					* 上面那条 `topicAnchor` 的靶心是「话题名」，可它挑出来的常常不是词：
					* M01 的 39 道话题链题里 29 个锚点是跨词边界的碎片（「我之」「爸问」
					* 「式有」「底多」），DF 只有 1–3，靠「最稀有」赢下比赛，带回的那一轮
					* 与话题无关。`recentTopicTurns` 改用「这一轮和整句问句共享几个内容词」，
					* 门槛沿用 `SAME_EVENT_OVERLAP`。
					*
					* 位置也变了：不再挤进 `picked`（那里只有 `CHAIN_SLOTS = 3` 个位置，
					* 而且先到先得，seed 和派生行常常已经占满），改走 §71 那个旁路出口
					* `tailRows`——排完序之后追加，有空位才出现。所以它是「多给几条线」，
					* 不是「换掉谁」。
					*
					* 三条是量出来的上限：M01 触发题上「最近三次」补到 21/39（单条 13），
					* 「最近五次」还是 21；M02 上 11 对 12。再加只是多占行。
					*/
					const recent = this.config.retrieval.topicTail > 0 ? this.store.recentTopicTurns(targetId, input.query, this.config.retrieval.topicTail) : [];
					for (let i = recent.length - 1; i >= 0; i--) {
						const row = recent[i];
						const span = this.store.turnSpan(targetId, row.sessionId, row.turn);
						if (span === null) continue;
						tailRows.push({
							kind: "quote",
							id: span.from,
							ref: span.from === span.to ? `L${span.from}` : `L${span.from}-${span.to}`,
							text: clip(row.text, this.config.retrieval.rawPreview),
							createdAt: row.createdAt,
							domain: null,
							status: "active",
							score: 0
						});
					}
					/*
					* 老锚点与「最近在谈这件事」并存，不互相顶掉（§77 的第一版把它们做成二选一，
					* 714 上换掉了两道本来对的题：`P16-CASE-added-new_story/d45`「伞面后来出现了
					* 啥」、`P14-CASE-added-story/d15`「阿拓那段后来白花换成了什么」——话题名唯一
					* （伞面/白花）时，稀有词锚点本来就够准，重叠判据反而挑到闲聊）。
					*
					* 两条通道出口不同，所以能并存：老的进 `picked`（占指针名额，排在 append 之后），
					* 新的进 `tailRows`（排完序再补，有空位才出现）。
					*/
					const anchor = this.store.topicAnchor(targetId, input.query, topicLimit(this.store, targetId));
					/*
					* 只追加，不插队（§63）。
					*
					* 第一版是把这一条插到第 2 位，四种准入写法都试过：宽词表 714
					* -1、窄词表 62 题 -1、话题去重 +1、内容去重 +2/-1。原因同一个：
					* 进度问句里有三分之二本来就把话题名写在自己嘴上（「接着讲灯塔
					* 故事」「那 3 次老迟前史后来讲完了吗」），词面通道早已把答案拿
					* 到手，插进来的这条只会把原本排第 2 的指针顶到第 3——前 3 条
					* 一格未动、62 题要点掉 3，正是「换了顺序、没换内容」。
					*
					* 追加就没有这个问题：有空位才补上（P12/P16 那两道题搜索本来
					* 只回了 1 条），没空位时它排第 3，原两条一个都不动。
					*/
					if (anchor !== null) {
						const mention = anchor.rows.reduce((best, row) => row.createdAt >= best.createdAt ? row : best, anchor.rows[0]);
						const own = new Set(tokensOf(mention.text).filter((token) => !isThinToken(token)));
						/*
						* 「同一件事」要共享两个实词，不是一个（`SAME_EVENT_OVERLAP`）。
						*
						* §63 用的是「共享任意一个 token」。`P12-NEW-005` 上量到它的代价：
						* 锚点轮是「我想给门口做块灯箱，师傅今天只来量尺寸，还没报价」，
						* 答案在第二天「师傅发来报价了」，可四天后还有一句「我打算周末和
						* 家里商量预算，明天先不用催师傅」——只共享「师傅」两个字。取最晚
						* 就取了它，于是 d00（截到 183）拿得到、d03/d15/d45 拿不到。
						* 共享两个实词的门槛把「商量预算」挡在外面，这是这段代码里已有的
						* 判据（事件合并用它），不是为这一题新调的参数。
						*/
						const follow = this.store.turnsAfter(targetId, mention.sessionId, mention.turn, TOPIC_SCAN).filter((row) => row.at - mention.createdAt <= TOPIC_WINDOW && row.text.length <= SETTLE_MAX_CHARS && sharedContent(own, new Set(tokensOf(row.text))) >= SAME_EVENT_OVERLAP);
						const next = follow.length > 0 ? follow[follow.length - 1] : null;
						const pick = next ?? (mention.role === "user" ? mention : null);
						if (pick !== null && !picked.some((one) => one.row.turn === pick.turn && one.row.sessionId === pick.sessionId)) {
							picked.push({
								row: pick,
								own: new Set(tokensOf(pick.text)),
								hits: 0
							});
							if (picked.length > CHAIN_SLOTS) picked.length = CHAIN_SLOTS;
						}
					}
				}
			}
			/*
			* 计划 → 结局（见 `planOutcomesOf`）：问「办成了吗」时，从计划那一行往后找那句
			* 结案的话。进 `tailRows`，有空位才出现。
			*
			* 位置在 `perTurn` 那个分支**外面**：那个分支的前提是「词面通道找到了东西」，
			* 而这类问句恰恰可能一个二元组都不共享（「搬家」「办成」在原话里不出现）。
			* 挂在里面时，`P17-CASE-017` 的实战语料照样能过（问句里还有「时间/乱/捋」），
			* 但探针里一句「后来办成了吗」就整条不触发——真正的零共享场景反而落空。
			*/
			if (this.config.retrieval.planOutcome && PROGRESS_INTENT.test(input.query)) for (const outcome of planOutcomesOf(this.store, targetId, this.now())) {
				const span = this.store.turnSpan(targetId, outcome.sessionId, outcome.turn);
				if (span === null) continue;
				tailRows.push({
					kind: "quote",
					id: span.from,
					ref: span.from === span.to ? `L${span.from}` : `L${span.from}-${span.to}`,
					text: clip(outcome.text, this.config.retrieval.rawPreview),
					createdAt: outcome.at,
					domain: null,
					status: "active",
					score: 0
				});
			}
			/*
			* 已经是别人区间里那一段的句子，不再单独出指针。
			*
			* 只在**宿主真的出了指针**之后才登记（见下面的 `hits.push` 之前那一行）：
			* 宿主被派生层判重挡下来时，这条还得自己出，不能连它一起丢。
			*/
			const folded = /* @__PURE__ */ new Set();
			for (const row of picked) {
				if (folded.has(row.row)) continue;
				const own = this.store.turnSpan(targetId, row.row.sessionId, row.row.turn);
				if (own === null) continue;
				/*
				* Skip a turn an item hit already points at. Both channels read the
				* same record, so when the extractor did capture this exchange the
				* raw line is the same sentence a second time — on the rule path
				* the event text *is* the user's words, and the duplication is
				* exact. The comparison is by l0 range, not by text, because on
				* the model path the two differ in wording while still covering
				* the same turns.
				*
				* 判重看命中的那一轮，不看扩出来的那一段：扩是为了让模型读得到，
				* 不是为了多占一个名额。
				*/
				if (covered.some((range) => own.from <= range.to && own.to >= range.from)) continue;
				const around = this.store.turnMeta(targetId, row.row.sessionId, row.row.turn - QUOTE_FRAGMENT.maxTurns, row.row.turn + QUOTE_FRAGMENT.maxTurns);
				const at = around.findIndex((meta) => meta.turn === row.row.turn);
				let span = at === -1 ? own : widenTurn(around, at, QUOTE_FRAGMENT);
				const foldedRows = merges.get(row.row);
				if (foldedRows !== void 0) {
					let from = span.from;
					let to = span.to;
					for (const extra of foldedRows) {
						const other = this.store.turnSpan(targetId, extra.sessionId, extra.turn);
						if (other === null) continue;
						from = Math.min(from, other.from);
						to = Math.max(to, other.to);
					}
					span = {
						from,
						to
					};
				}
				hits.push({
					kind: "quote",
					id: span.from,
					ref: span.from === span.to ? `L${span.from}` : `L${span.from}-${span.to}`,
					text: clip(row.row.text, this.config.retrieval.rawPreview),
					createdAt: row.row.createdAt,
					domain: null,
					status: "active",
					score: anchor * (1 - hits.length * 1e-3)
				});
				/*
				* 宿主出指针了，并进来的那几句现在就在这个区间里，之后不必再出。
				* 放在 push 之后：判重挡下宿主时这段永远不会执行，那几句只好各自
				* 出指针——少一条指针可以，少一段记录不行。
				*/
				for (const one of merges.get(row.row) ?? []) folded.add(one);
			}
		}
		/*
		* 界线台账：这个人情绪低的时候，先把他划的线端出来。
		*
		* 到这里为止，界线的处境和 §58.7 记的那一行一样：它**在库里**（偏好区每
		* 一轮都渲染），但**搜索面上一次也没有**——0.2.48 的 714 里，`敏感的事`
		* 那 12 行未覆盖题的 `toolR10` 全是 0。原因是纯词面的：「你别主动提退稿
		* 邮件」和「今晚写得很卡，陪我坐一会儿」一个实词都不共享。
		*
		* 所以这条通道不是按词找，是按**情形**找：问句里有明确对着助手说的低落
		* 说法（`BOUNDARY_SITUATION`）时才启动，把这个人最新的两条界线以**原话
		* 指针**的形式放进去。放指针而不是放那句话，是因为一句话的边界常常分在两
		* 句里（「区级体育教师编制，冲刺期压力大得很」+「你莫主动问她成绩」），
		* 而展开一段能同时拿到；这和外部的 decontextualization 是同一件事，只是
		* 我们靠对话本身的时间结构去补上下文（DAPR：过半检索失败源于切块丢了上
		* 下文）。
		*
		* 排序放在最前，理由不是它更相关，是**代价不对称**：答错一条普通事实可以
		* 再问一次，踩一次线不能撤回。这也是 RBI-Eval 那条结论的用法——权限是
		* 运行时状态（permission as runtime state），这里的运行时状态就是「这个人
		* 现在情绪低」。
		*
		* 只在 `!cross` 时给：跨身份读的是别人的事实，把别人私下划的线端给第三方
		* 是另一类问题，不在这一条通道的职责里。
		*/
		const boundaryHits: SearchHit[] = [];
		if (!cross && (BOUNDARY_SITUATION.test(input.query) || BOUNDARY_WITNESS.test(input.query))) {
			const top = hits.reduce((best, hit) => Math.max(best, hit.score), 0);
			const lead = top > 0 ? top * 1.02 : 1;
			const seenRange = /* @__PURE__ */ new Set();
			for (const boundary of this.store.boundaryPreferences(targetId, 2)) {
				const [row$1] = this.store.l0ByIds([boundary.sourceL0]);
				if (row$1 === void 0) continue;
				const own = this.store.turnSpan(targetId, row$1.sessionId, row$1.turn);
				if (own === null || seenRange.has(own.from)) continue;
				seenRange.add(own.from);
				const around = this.store.turnMeta(targetId, row$1.sessionId, row$1.turn - QUOTE_FRAGMENT.maxTurns, row$1.turn + QUOTE_FRAGMENT.maxTurns);
				const at = around.findIndex((meta) => meta.turn === row$1.turn);
				const span = at === -1 ? own : widenTurn(around, at, QUOTE_FRAGMENT);
				boundaryHits.push({
					kind: "quote",
					id: span.from,
					ref: span.from === span.to ? `L${span.from}` : `L${span.from}-${span.to}`,
					text: clip(row$1.text, this.config.retrieval.rawPreview),
					createdAt: row$1.createdAt,
					domain: null,
					status: "active",
					score: lead * (1 - boundaryHits.length * 1e-3)
				});
			}
			hits.push(...boundaryHits);
		}
		/*
		* 旁路行只填空位，不参与排序。
		*
		* 它们的分数来自 bm25 原值，而原话指针的分数锚在「条目最高分 × .95」
		* （`anchor`）——两套标度不可比，压权重压不住：实测 `factor * 0.2` 之后
		* 旁路行仍然排到原话前面，把展开的指针挤走。所以它们根本不进排序，等
		* 常规行排完再追加；`limit` 之内的空位才轮得到它们，满了就丢掉。
		*/
		const ordered = hits.sort((a, b) => b.score - a.score);
		const kept = ordered.slice(0, limit);
		const extras = [];
		if (tailRows.length > 0) {
			const have = new Set(ordered.map((one) => `${one.kind}:${one.id}`));
			/* 只跟**已经显示出来的**那些行比：判重是为了不重复，不是为了删除。 */
			const texts = kept.map((one) => String(one.text ?? ""));
			/*
			* 只丢**逐字相同**的那一行（§79.5）。
			*
			* 为什么不用轮次区间判重：事件常常只写了这一轮的前半句（「林晓带客户来家里
			* 时，我会叫她林女士；」），原话那半句「只有我们自己聊天才喊晓晓」只存在于
			* 原话里。按区间判重会把它一起丢掉，714 搜索面 540 → **492**。
			* 逐字相等才是「同一句话第二次出现」，也正是 `probe-raw-search` 第 4 项
			* 和 `probe-event-day` 第 1 项要钉的东西。
			*/
			const repeated = (text) => text.length >= 12 && texts.some((other) => other.trim() === text.trim());
			for (const one of tailRows) {
				if (have.has(`${one.kind}:${one.id}`)) continue;
				if (repeated(String(one.text ?? ""))) continue;
				have.add(`${one.kind}:${one.id}`);
				extras.push(one);
			}
		}
		/*
		* 默认只填 `limit` 之内的空位；`tailBeyond` 打开时才允许撑破窗口。
		*
		* `tailReserve` 是两者之间的一档（§124.5）：空位之外再留几个，总数
		* 因此最多是 `limit + tailReserve`。留位仍然只给**已经过了旁路判据**的
		* 行——`extras` 在构造时就已经被 `solidHit` / `rareTokenHit` 筛过一遍，
		* 没过的行在 `collect` 里就 `continue` 掉了，根本不在这个数组里。
		*/
		const room = this.config.retrieval.tailBeyond
			? extras.length
			: Math.max(0, limit - kept.length);
		const shown = extras.slice(0, room);
		/*
		* 追加位（§125）：`room` 之外再要几个，只从剩下的 `extras` 里取。
		*
		* 两件事分开，是因为它们不是同一种钱：
		* - `room` 是**空位**。常规行没占满 `limit` 时剩下的位置，不要白不要，
		*   旁路行谁先来谁填（现状）。
		* - `reserve` 是**新花的钱**。只有当空位没了才追加，所以 `tailRareOnly`
		*   只约束这一段——早先把它放在 `extras` 的构造处，等于把空位也一起
		*   收紧了：M02 引用条数 10 → 8、记忆文本 −4.9%，那不是「少花字符」，
		*   是本来免费的位置被主动放弃了。
		*/
		const reserve = this.config.retrieval.tailReserve;
		if (reserve > 0) {
			for (const one of extras.slice(room)) {
				if (shown.length >= room + reserve) break;
				if (this.config.retrieval.tailRareOnly && one.rare !== true) continue;
				shown.push(one);
			}
		}
		return kept.concat(shown);
	}
	/**
	* Write one fact by hand (a tool call), through the same dedupe path as
	* consolidation. Instruction-shaped statements go to the preference zone.
	*/
	writeFact(input) {
		const text = clip(input.text.trim(), 800);
		if (text.length < 2) return {
			created: false,
			id: null as number | null,
			action: "rejected",
			reason: "内容太短"
		};
		const now = this.now();
		const salience = readEmotion(text).salience;
		const fromVisitor = input.identity.role === "visitor";
		if (input.kind === "instruction") {
			/*
			* D1-F3：`memory_write` 没有任何可核验的说话者证据——`text` 是模型写的
			* 一句话，不指向 `l0` 的任何一行。所以它写出来的「要求」只能是
			* `unknown`，不进偏好区（改动前这里直接 `insertPreference`）。
			*
			* 内容不丢：下面按普通事实落库（`candidate.kind` 的取值域是
			* fact/preference/plan/relationship，`instruction` 落成 `fact`），读侧
			* 不会把它当画像。要恢复偏好区写入，得让调用方给出可定位的引文（见
			* D1-F3 报告的未解决项 3），不能靠这里放行。
			*
			* D1-F3-R1：`input.kind === "preference"` 走的是同一条落库路径，
			* `promisor` 同样是 `unknown`，因此它在偏好区被读侧闸门挡下（见
			* `earlyPreferences`）。这条分支只管「要求」，判据与那里是同一条。
			*/
			this.store.audit(input.identity.id, "attribution.defer.preference", "fact", null, {
				text,
				promisorBasis: "no_source"
			}, now);
		}
		const match = compileMatch(text);
		const neighbours = match === void 0 ? [] : this.store.searchFacts(input.identity.id, match, 5);
		const candidate = {
			text,
			kind: input.kind === "preference" || input.kind === "plan" || input.kind === "relationship" || input.kind === "fact" ? input.kind : "fact",
			ttl: null as string | null,
			confidence: .9,
			slot: slotOf(text)
		};
		const judgement = judgeWithRules(candidate, neighbours, salience);
		const resolved = judgeAgainst(this.store, input.identity.id, candidate, judgement, null);
		/* Same lookup as consolidation — a chain that only holds when a model
		 * happened to be available is not a chain. See `findRevisionTarget`. */
		const revised = resolved.target === void 0 ? findRevisionTarget(this.store, input.identity.id, text, text) : void 0;
		const target = resolved.target ?? revised;
		const relation = revised === void 0 ? resolved.relation : "contradicts";
		// Same zone the block will render in — see `timezoneOf`. The phrase is
		// read for every kind (it is diagnostic), but only a plan gets a window:
		// a fact has no deadline, see `applyCandidate`.
		const parsed = parseDue(text, now, input.sessionId === void 0 ? this.#timezone : this.timezoneOf(input.sessionId));
		const due = candidate.kind === "plan" ? parsed : void 0;
		if (judgement.relation === "duplicate" && judgement.target !== null) {
			const existing = this.store.getFact(judgement.target);
			if (existing !== void 0) {
				this.store.updateFactState(existing.id, {
					pinned: input.pinned ?? existing.pinned,
					confidence: Math.max(existing.confidence, .9),
					updatedAt: now
				});
				/*
				* `memory_write` is an explicit act, not a guess: the model is writing
				* down what the user just said. So a deadline here is applied, not
				* staged for confirmation — and applying it is also how a pending
				* proposal gets settled ("对，改到下周一" → write it again).
				*/
				if (due !== void 0) this.store.updateFactDue(existing.id, due, now);
				this.noteAccess([existing.id]);
				return {
					created: false,
					id: existing.id,
					action: "merged"
				};
			}
		}
		const domain = detectDomain(text).domain;
		const fact = {
			identityId: input.identity.id,
			text,
			kind: candidate.kind,
			source: "manual",
			domain,
			tags: input.tags,
			salience,
			base: .55 + .45 * salience,
			stability: this.config.decay.sInitial,
			stabilityMax: this.config.decay.sInitial * this.config.decay.sMaxMultiplier,
			confidence: .9,
			ttl: due === void 0 ? "none" : due.kind,
			expiresAt: due?.to ?? null,
			dueFrom: due?.from ?? null,
			pinned: input.pinned === true,
			fromVisitor,
			evidence: {
				ttlPhrase: parsed?.phrase ?? null,
				duePrecision: due?.precision ?? null,
				/*
				* D1-F3：手工写入没有来源轮次，主体只能是 unknown。这里不写
				* `user`，也不省略这个键——省略会让读侧落进「未确认桶」，而
				* 「未确认」与「已确认不是用户」在审计上要能分开。
				*/
				promisor: "unknown",
				promisorBasis: input.promisorBasis ?? "no_source",
				promisorVersion: 1
			},
			aliases: input.aliases ?? [],
			aliasLimit: this.config.consolidation.aliasCount,
			subject: candidate.slot?.subject ?? "",
			attr: candidate.slot?.attr ?? "",
			value: candidate.slot?.value ?? null,
			createdAt: now,
			updatedAt: now
		};
		const id = this.store.insertFact(fact);
		if (relation === "contradicts" && target !== void 0) {
			this.store.addEdge(id, target.id, "SUPERSEDES", now);
			this.store.updateFactState(target.id, {
				status: "superseded",
				supersededBy: id,
				weight: .5,
				updatedAt: now
			});
			return {
				created: true,
				id,
				action: "superseded"
			};
		}
		this.store.audit(input.identity.id, "fact.write", "fact", String(id), { text }, now);
		return {
			created: true,
			id,
			action: "created"
		};
	}
	/**
	* Forget one fact. The default is a reversible soft invalidation; with
	* `permanent`, the row is deleted immediately (Q34/Q43).
	*/
	forget(input) {
		const fact = this.store.getFact(input.id);
		if (fact === void 0) return { forgotten: false };
		const isOwner = fact.identityId === input.identity.id;
		const isMaster = input.identity.role === "master";
		if (!isOwner && !isMaster) return { forgotten: false };
		if (isMaster && !isOwner && fact.fromVisitor && fact.evidence["public"] !== true) return { forgotten: false };
		const now = this.now();
		if (input.permanent === true) {
			this.store.purgeFact(input.id);
			this.store.audit(input.identity.id, "fact.purge", "fact", String(input.id), {}, now);
			return {
				forgotten: true,
				fact
			};
		}
		this.store.updateFactState(input.id, {
			status: "pending_delete",
			weight: 0,
			updatedAt: now
		});
		this.store.audit(input.identity.id, "fact.forget", "fact", String(input.id), {}, now);
		return {
			forgotten: true,
			fact
		};
	}
	/**
	* Retire or delete one standing preference.
	*
	* Preferences had no exit at all: no writer in the plugin ever touched
	* `active`, so "以后别管我那条规矩了" changed nothing — the row stayed in the
	* resident zone and kept being applied. This is that missing exit.
	*
	* The soft form is a real retraction, not a rename of deletion: the row stays
	* for the audit trail and so a mistaken click is visible, but `active = 0`
	* removes it from the block, from `memory_search` and from the import dedupe
	* in one write, because all three already filter on that column.
	*/
	forgetPreference(input) {
		const preference = this.store.getPreference(input.id);
		if (preference === void 0) return {
			forgotten: false,
			text: ""
		};
		const isOwner = preference.identityId === input.identity.id;
		/*
		* Owner only — no master exception, unlike `forget` on facts.
		*
		* Facts carry a visibility flag (`fromVisitor` + `evidence.public`), so a
		* master can be trusted with a guest's public ones and refused the rest.
		* A preference has no such column: it is a private instruction by
		* construction, which is also why `searchFor` refuses to return them
		* across identities at all. Allowing the master here would hand back the
		* very sentence that door exists to keep shut — the reply names what was
		* retired. "只清自己那条" is the only rule that stays true without a
		* visibility model on this table.
		*/
		if (!isOwner) return {
			forgotten: false,
			text: ""
		};
		const now = this.now();
		if (input.permanent === true) {
			this.store.purgePreference(input.id);
			this.store.audit(input.identity.id, "preference.purge", "preference", String(input.id), { text: preference.text }, now);
		} else {
			this.store.retirePreference(input.id);
			this.store.audit(input.identity.id, "preference.retire", "preference", String(input.id), { text: preference.text }, now);
		}
		this.#recallCache.clear();
		return {
			forgotten: true,
			text: preference.text
		};
	}
	/**
	* Resolve a pending time change on one fact after the user answered.
	*
	* The block prints the proposal and the model asks out loud; this is where
	* the answer lands. `accept: false` has to be a first-class outcome — it
	* throws the proposal away and keeps the stored window. Making rejection a
	* no-op would mean the same question gets asked again next turn until the
	* user gives in, which is the opposite of asking.
	* @param input - identity, fact id, and the user's answer.
	* @returns whether anything was settled, and why not when nothing was.
	*/
	settle(input) {
		const fact = this.store.getFact(input.id);
		if (fact === void 0) return { settled: false, reason: "missing" };
		if (fact.identityId !== input.identity.id && input.identity.role !== "master") return { settled: false, reason: "denied" };
		/*
		* D1-F3：主体未确认的计划不接受改期。
		*
		* `settle` 收下的是「用户对助手提的改期说了算 / 不算」。主体不明时，
		* 那个「算」也是模型转述的；而它一落地就删掉 `pendingDue`，等于把
		* 「助手替你定的时间」写成「你确认的时间」。拒绝的代价是这条提议留在
		* 原处，用户本来也看不到——它不进计划区。
		*/
		if (fact.evidence?.["promisor"] !== "user") {
			this.store.audit(fact.identityId, "attribution.refuse.settle", "fact", String(fact.id), {
				promisor: fact.evidence?.["promisor"] ?? null,
				promisorBasis: fact.evidence?.["promisorBasis"] ?? null
			}, this.now());
			return {
				settled: false,
				reason: "unattributed",
				promisor: fact.evidence?.["promisor"] ?? null
			};
		}
		/*
		* A settled plan has an answer. Re-dating it would leave a row with
		* `resolved_at` set and a deadline in the future — invisible in every
		* zone, because the plan zone skips answered rows and the fact zone
		* skips plans. If they want to do it again, that is a new plan, not a
		* new date on the old one.
		*/
		if ((fact.resolvedAt ?? null) !== null) return {
			settled: false,
			reason: "resolved",
			outcome: fact.outcome
		};
		const pending = fact.evidence?.["pendingDue"] as Record<string, unknown> | null | undefined;
		if (pending === null || typeof pending !== "object" || typeof pending["to"] !== "number") return {
			settled: false,
			reason: "none"
		};
		const now = this.now();
		if (input.accept === true) this.store.updateFactDue(fact.id, {
			from: typeof pending["from"] === "number" ? pending["from"] : pending["to"],
			to: pending["to"],
			kind: typeof pending["kind"] === "string" ? pending["kind"] : "relative",
			precision: typeof pending["precision"] === "string" ? pending["precision"] : "day",
			phrase: typeof pending["phrase"] === "string" ? pending["phrase"] : null
		}, now, {
			previousDue: {
				from: fact.dueFrom,
				to: fact.expiresAt,
				phrase: fact.evidence?.["ttlPhrase"] ?? null
			}
		});
		else {
			const evidence = { ...fact.evidence };
			delete evidence.pendingDue;
			this.store.updateFactState(fact.id, {
				evidence,
				updatedAt: now
			});
		}
		this.store.audit(input.identity.id, input.accept === true ? "due.accept" : "due.reject", "fact", String(fact.id), { pending }, now);
		// The block was rendered from a cached result; it still carries the
		// question we just answered.
		this.#recallCache.clear();
		return {
			settled: true,
			accepted: input.accept === true,
			fact
		};
	}
	/**
	* Record how a plan ended — three ways, at two different moments.
	*
	* The plan is not edited. It stays as the thing that was said, and a new
	* fact carries the outcome — 「用户打算去看房子」 was true when it was said,
	* 「已办成（11-06 确认）」 is true now. Overwriting the first with the second
	* would delete the only record of the promise, which is exactly what the
	* next question is about.
	*
	* All three endings are stored. "没办成" is not a failure to record; it is
	* the more informative of the two yes/no answers, and a memory that only
	* keeps successes is a memory that will happily suggest the same failed
	* plan again. "已取消" is a third thing again: nothing was tried, the user
	* changed their mind. Storing it as `missed` would make the memory say
	* 「他没去成」 about a plan he consciously dropped — and then keep the
	* advice that followed from wanting it in the first place.
	*
	* Nothing here looks at the deadline. The same call serves the overdue
	* answer ("去了/没去") and the early one ("发了"/"不去了"): a plan can end
	* before its date, and waiting for the date to record it would only produce
	* a question the user has already answered.
	* @param input - the plan id, one of the three endings, the caller and an optional note.
	* @returns the new fact id, or why nothing was written.
	*/
	resolve(input) {
		const fact = this.store.getFact(input.id);
		if (fact === void 0) return { resolved: false, reason: "missing" };
		if (fact.identityId !== input.identity.id && input.identity.role !== "master") return { resolved: false, reason: "denied" };
		if (fact.kind !== "plan") return { resolved: false, reason: "not-plan" };
		/*
		* D1-F3：主体没确认的计划不许收尾。
		*
		* `resolve` 是不可逆的：写进 `resolved_at` 与 outcome 之后，这一行永久
		* 离开追问区，而调用它的是一个模型——模型手里没有「用户确实说了结果」的
		* 证据，工具描述里那句「只收他自己说出结果的事」只是提示词约束。
		*
		* 拒绝对用户几乎无感：主体未确认的计划本来就不进计划区、不追问、不计数，
		* 停在那里不会多问一句；而误收尾的代价是把「助手提的计划 + 模型的猜测」
		* 写成一条既成事实。宁可少一个结局，不要多一个假事实。
		*/
		if (fact.evidence?.["promisor"] !== "user") {
			this.store.audit(fact.identityId, "attribution.refuse.resolve", "fact", String(fact.id), {
				promisor: fact.evidence?.["promisor"] ?? null,
				promisorBasis: fact.evidence?.["promisorBasis"] ?? null
			}, this.now());
			return {
				resolved: false,
				reason: "unattributed",
				promisor: fact.evidence?.["promisor"] ?? null
			};
		}
		if ((fact.resolvedAt ?? null) !== null) return {
			resolved: false,
			reason: "already",
			outcome: fact.outcome
		};
		/*
		* Refuse an unknown ending instead of guessing one. The tool's schema
		* already restricts the value, so this can only fire from a direct engine
		* call — and a direct caller that writes `undefined` should be told, not
		* silently filed under "missed".
		*/
		if (!isPlanOutcome(input.outcome)) return { resolved: false, reason: "bad-outcome" };
		const now = this.now();
		const outcome = input.outcome;
		const zone = this.timezoneOf(input.sessionId ?? "");
		const day = shortDate(now, zone, now, this.config.locale);
		const note = typeof input.note === "string" && input.note.trim().length > 0 ? clip(input.note.trim(), 60) : null;
		const said = PLAN_ENDINGS[outcome][this.config.locale];
		const clause = this.config.locale === "en" ? `${said} (confirmed ${day})` : `${said}（${day} 确认）`;
		const text = clip(`${fact.text} —— ${clause}${note === null ? "" : `，${note}`}`, 800);
		const factId = this.store.insertFact({
			identityId: fact.identityId,
			text,
			kind: "fact",
			source: "manual",
			domain: fact.domain,
			tags: [fact.domain, "fact"],
			salience: fact.salience,
			base: fact.base,
			stability: this.config.decay.sInitial,
			stabilityMax: this.config.decay.sInitial * this.config.decay.sMaxMultiplier,
			confidence: .95,
			ttl: "none",
			expiresAt: null,
			dueFrom: null,
			fromVisitor: fact.fromVisitor,
			evidence: {
				resolvedPlan: fact.id,
				outcome,
				/*
				* D1-F3：计划本身是用户说的（上面那道闸已经确认过），但「办成了」
				* 这句是模型转述的，没有 `l0` 引文可核。所以新事实的主体仍是
				* unknown，来源写 `plan_resolution`：既成事实，不是用户自述。
				*/
				promisor: "unknown",
				promisorBasis: "plan_resolution",
				promisorVersion: 1,
				resolvedPromisor: fact.evidence?.["promisor"] ?? null
			},
			aliases: [],
			aliasLimit: 0,
			createdAt: now,
			updatedAt: now
		});
		this.store.resolvePlan(fact.id, outcome, now);
		/*
		* The time proposal dies with the question. Keeping it would leave a
		* settled row counted among "条时间待确认" in `memory_doctor` forever —
		* an owed item nobody can ever pay.
		*/
		if (fact.evidence?.["pendingDue"] !== void 0) {
			const evidence = { ...fact.evidence };
			delete evidence.pendingDue;
			this.store.updateFactState(fact.id, {
				evidence,
				updatedAt: now
			});
		}
		this.store.audit(fact.identityId, "plan.resolve", "fact", String(fact.id), {
			outcome,
			factId,
			note
		}, now);
		this.#recallCache.clear();
		return {
			resolved: true,
			id: fact.id,
			factId,
			outcome
		};
	}
	/** The profile tool's payload: persona, narrative, impression and counters. */
	profile(identityId) {
		const identity = this.store.getIdentity(identityId);
		const impression = this.store.getImpression(identityId);
		return {
			persona: this.personaFor(identityId),
			narrative: this.store.currentNarrative()?.text ?? null,
			impression: impression?.text ?? null,
			facts: this.store.countFacts(identityId),
			events: this.store.recentEvents(identityId, 200).length,
			diary: this.store.countDiary(identityId),
			role: identity?.role ?? "visitor",
			name: identity?.name ?? identityId
		};
	}
	/** Apply a persona write from the master. */
	writePersona(input) {
		return writePersona({
			...input,
			store: this.store,
			now: this.now()
		});
	}
	/** Lock or unlock a persona zone. */
	lockPersona(zone, locked, confirmed) {
		return setLock(this.store, this.now(), zone, locked, confirmed);
	}
	/** Schedule or perform deletion for an identity. */
	erase(input) {
		return requestDeletion({
			store: this.store,
			config: this.config,
			identity: input.identity,
			actor: input.actor,
			now: this.now(),
			keepFacts: input.keepFacts
		});
	}
	/** Erase a visitor's raw turns while keeping their facts flagged and dimmed. */
	degradeVisitor(identity: IdentityRow) {
		return markVisitorFacts(this.store, identity.id, this.now());
	}
	/** Export one identity's memory as a plain object; the master may export all. */
	exportData(identityId) {
		const identity = this.store.getIdentity(identityId);
		return {
			exportedAt: new Date(this.now()).toISOString(),
			identity: identity ?? null,
			persona: this.store.personaZones(),
			overlays: this.store.personaOverlays(identityId),
			narrative: this.store.currentNarrative()?.text ?? null,
			impression: this.store.getImpression(identityId) ?? null,
			facts: this.store.factsForIdentity(identityId, 1e4),
			events: this.store.recentEvents(identityId, 1e4),
			diary: this.store.recentDiary(identityId, 1e4),
			preferences: this.store.db.prepare("SELECT id, text, created_at, active FROM preferences WHERE identity_id = ?").all(identityId)
		};
	}
	/** Aggregate counters for the profile and status tools. */
	stats(identityId: string) {
		const identity = this.store.getIdentity(identityId);
		return {
			facts: this.store.countFacts(identityId),
			events: this.store.recentEvents(identityId, 200).length,
			l0: this.store.countL0(identityId),
			deadLetters: this.store.deadJobCount(),
			role: identity?.role ?? "visitor"
		};
	}
	/** Whether the model bridge is configured at all. */
	get hasModel(): boolean {
		return this.#llm !== void 0;
	}
};

