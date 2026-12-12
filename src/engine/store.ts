import type { SQLOutputValue } from "node:sqlite";
/** 六张核心表的行类型：字段与可空性逐列取自下方各 *From 映射函数体（读写边界的权威）。
 *  asString$1 → string；asNumber$1 → number；asNullableNumber → number | null；
 *  asBoolean → boolean；`typeof === "string" ? x : null` → string | null。
 *  role/status/kind/domain/ttl/source 等词汇列声明为 string：CHECK 只在写入时约束，
 *  读取侧不重新校验；types.ts 的字面量联合留给写边界使用。 */
interface IdentityRow {
	id: string;
	name: string;
	role: string;
	platform: string | null;
	platformUserId: string | null;
	status: string;
	mergedInto: string | null;
	createdAt: number;
	lastActiveAt: number;
	purgeAt: number | null;
	metadata: Record<string, unknown>;
}
interface SessionRow {
	sessionId: string;
	identityId: string;
	timezone: string | null;
	startedAt: number;
	lastActiveAt: number;
	lastProvider: string | null;
	lastModel: string | null;
	turnCount: number;
	tokenCount: number;
	consolidatedThrough: number;
}
interface L0Row {
	id: number;
	sessionId: string;
	identityId: string;
	turn: number;
	role: string;
	text: string;
	createdAt: number;
	timezone: string | null;
	eventId: number | null;
	consolidated: boolean;
	purgeAt: number | null;
}
interface FactRow {
	id: number;
	identityId: string;
	text: string;
	aliases: string;
	kind: string;
	source: string;
	domain: string;
	subdomain: string | null;
	tags: string;
	salience: number;
	base: number;
	stability: number;
	stabilityMax: number;
	accessCount: number;
	lastAccessAt: number;
	createdAt: number;
	updatedAt: number;
	confidence: number;
	ttl: string;
	expiresAt: number | null;
	dueFrom: number | null;
	nudgedAt: number | null;
	resolvedAt: number | null;
	outcome: string | null;
	expiredAt: number | null;
	status: string;
	supersededBy: number | null;
	pinned: boolean;
	fromVisitor: boolean;
	isolated: boolean;
	weight: number;
	/** l0 行号区间。写侧唯一非空来源是 consolidate 的 `[segment.l0From, segment.l0To]`。 */
	sourceIds: number[];
	evidence: Record<string, unknown>;
	subject: string;
	attr: string;
	value: string | null;
}
interface EventRow {
	id: number;
	identityId: string;
	sessionId: string;
	title: string;
	summary: string;
	aliases: string;
	domain: string;
	startedAt: number;
	endedAt: number;
	turnFrom: number;
	turnTo: number;
	salience: number;
	valence: number;
	arousal: number;
	l0From: number;
	l0To: number;
	/** 全仓无任何赋值（#016 的死字段），不删除。 */
	factIds: number[];
	status: string;
	createdAt: number;
}
interface NarrativeRow {
	id: number;
	version: number;
	text: string;
	evidenceCount: number;
	createdAt: number;
	archived: boolean;
}
/** insertFact 的写侧输入。expiresAt 必传且可为 null：两个调用方都显式给出（due?.to ?? null / null），
 *  「必传」意味着不给就是编译错误，而不是悄悄落进列默认——这是 #039 的类型级防线。
 *  updatedAt 被本方法接受但不读取：created_at/updated_at/last_access_at 三列都用
 *  `createdAt ?? Date.now()`；现有调用方会传它，按 S8 纪律登记而不删。 */
interface FactInput {
	identityId: string;
	text: string;
	kind: string;
	source: string;
	domain: string;
	salience: number;
	base: number;
	stability: number;
	stabilityMax: number;
	confidence: number;
	ttl: string;
	expiresAt: number | null;
	fromVisitor: boolean;
	isolated?: boolean;
	tags?: string[];
	subdomain?: string | null;
	dueFrom?: number | null;
	pinned?: boolean;
	weight?: number;
	sourceIds?: number[];
	evidence?: Record<string, unknown>;
	aliases?: string[];
	aliasLimit?: number;
	subject?: string;
	attr?: string;
	value?: string | null;
	createdAt?: number;
	updatedAt?: number;
}
/** updateFactState 的增量补丁：省略 = 保留旧值。expiresAt / dueFrom / expiredAt 三个日期
 *  字段刻意用 `=== void 0` 判断——省略 = 保留，显式 null = 清空；这个语义区别编译器
 *  表达不了（strictNullChecks 关闭下更不可见），只能由本注释与调用纪律承载（#040）。 */
interface FactPatch {
	status?: string;
	supersededBy?: number | null;
	weight?: number;
	expiresAt?: number | null;
	dueFrom?: number | null;
	ttl?: string;
	expiredAt?: number | null;
	confidence?: number;
	pinned?: boolean;
	evidence?: Record<string, unknown>;
	updatedAt?: number;
}
/** rememberDue 的输入：appendL0 记录去掉 purgeAt 后的形状（appendL0 会把完整记录
 *  原样转发进来；到期扫描的两个内部调用点 role 恒为 "user"）。非 user 行由体内
 *  `!== "user"` 守卫筛掉——守卫是运行时行为，不因标注消失。
 *  turn 是调用方按记录形状传入的，方法体不读取（同 FactInput.updatedAt，登记不删）。 */
interface L0Recall {
	identityId: string;
	turn: number;
	sessionId: string;
	role: L0Role;
	text: string;
	createdAt: number;
	timezone: string | null;
}
/** appendL0 的写侧输入。role 用写侧词汇联合 L0Role：l0.role 有 CHECK 约束，
 *  写侧只允许这两个值；读取侧（L0Row）仍是 string。purgeAt 是访客过期时间戳，
 *  非访客显式 null（#042；唯一外部调用方引擎侧显式给出）。 */
interface L0Append {
	sessionId: string;
	identityId: string;
	turn: number;
	role: L0Role;
	text: string;
	createdAt: number;
	timezone: string | null;
	purgeAt: number | null;
}
/** `trace()` 的写侧契约：七键必传。可空值写 `| null` 而不是可选键——驱动拒绑 `undefined`，
 *  而本调用在 prompt guard 内，缺列不会报错，只会静默渲染空记忆块。 */
interface TraceEntry {
	at: number;
	sessionId: string;
	operation: string;
	channel: string | null;
	detail: Record<string, unknown>;
	durationMs: number | null;
	error: string | null;
}
function asString$1(value: unknown, fallback: string = ""): string {
	return typeof value === "string" ? value : fallback;
}
function asNumber$1(value: unknown, fallback: number = 0): number {
	return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : fallback;
}
function asNullableNumber(value: unknown): number | null {
	return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;
}
function asBoolean(value: unknown): boolean {
	return asNumber$1(value) !== 0;
}
function parseJson(value: unknown, fallback) {
	if (typeof value !== "string") return fallback;
	try {
		return JSON.parse(value);
	} catch {
		return fallback;
	}
}
function identityFrom(row: Record<string, SQLOutputValue>): IdentityRow {
	return {
		id: asString$1(row["id"]),
		name: asString$1(row["name"]),
		role: asString$1(row["role"], "visitor"),
		platform: typeof row["platform"] === "string" ? row["platform"] : null,
		platformUserId: typeof row["platform_user_id"] === "string" ? row["platform_user_id"] : null,
		status: asString$1(row["status"], "active"),
		mergedInto: typeof row["merged_into"] === "string" ? row["merged_into"] : null,
		createdAt: asNumber$1(row["created_at"]),
		lastActiveAt: asNumber$1(row["last_active_at"]),
		purgeAt: asNullableNumber(row["purge_at"]),
		metadata: parseJson(row["metadata"], {})
	};
}
function sessionFrom(row: Record<string, SQLOutputValue>): SessionRow {
	return {
		sessionId: asString$1(row["session_id"]),
		identityId: asString$1(row["identity_id"]),
		timezone: typeof row["timezone"] === "string" ? row["timezone"] : null,
		startedAt: asNumber$1(row["started_at"]),
		lastActiveAt: asNumber$1(row["last_active_at"]),
		lastProvider: typeof row["last_provider"] === "string" ? row["last_provider"] : null,
		lastModel: typeof row["last_model"] === "string" ? row["last_model"] : null,
		turnCount: asNumber$1(row["turn_count"]),
		tokenCount: asNumber$1(row["token_count"]),
		consolidatedThrough: asNumber$1(row["consolidated_through"])
	};
}
function l0From(row: Record<string, SQLOutputValue>): L0Row {
	return {
		id: asNumber$1(row["id"]),
		sessionId: asString$1(row["session_id"]),
		identityId: asString$1(row["identity_id"]),
		turn: asNumber$1(row["turn"]),
		role: asString$1(row["role"], "user"),
		text: asString$1(row["text"]),
		createdAt: asNumber$1(row["created_at"]),
		timezone: typeof row["timezone"] === "string" ? row["timezone"] : null,
		eventId: asNullableNumber(row["event_id"]),
		consolidated: asBoolean(row["consolidated"]),
		purgeAt: asNullableNumber(row["purge_at"])
	};
}
function factFrom(row: Record<string, SQLOutputValue>): FactRow {
	return {
		id: asNumber$1(row["id"]),
		identityId: asString$1(row["identity_id"]),
		text: asString$1(row["text"]),
		aliases: asString$1(row["aliases"], ""),
		kind: asString$1(row["kind"], "fact"),
		source: asString$1(row["source"], "dialogue"),
		domain: asString$1(row["domain"], "other"),
		subdomain: typeof row["subdomain"] === "string" ? row["subdomain"] : null,
		tags: asString$1(row["tags"]),
		salience: asNumber$1(row["salience"]),
		base: asNumber$1(row["base"], .55),
		stability: asNumber$1(row["stability"], 30),
		stabilityMax: asNumber$1(row["stability_max"], 1500),
		accessCount: asNumber$1(row["access_count"]),
		lastAccessAt: asNumber$1(row["last_access_at"]),
		createdAt: asNumber$1(row["created_at"]),
		updatedAt: asNumber$1(row["updated_at"]),
		confidence: asNumber$1(row["confidence"], .7),
		ttl: asString$1(row["ttl"], "none"),
		expiresAt: asNullableNumber(row["expires_at"]),
		dueFrom: asNullableNumber(row["due_from"]),
		nudgedAt: asNullableNumber(row["nudged_at"]),
		resolvedAt: asNullableNumber(row["resolved_at"]),
		outcome: typeof row["outcome"] === "string" ? row["outcome"] : null,
		expiredAt: asNullableNumber(row["expired_at"]),
		status: asString$1(row["status"], "active"),
		supersededBy: asNullableNumber(row["superseded_by"]),
		pinned: asBoolean(row["pinned"]),
		fromVisitor: asBoolean(row["from_visitor"]),
		isolated: asBoolean(row["isolated"]),
		weight: asNumber$1(row["weight"], 1),
		sourceIds: parseJson(row["source_ids"], []),
		evidence: parseJson(row["evidence"], {}),
		subject: asString$1(row["subject"], ""),
		attr: asString$1(row["attr"], ""),
		value: typeof row["value"] === "string" && row["value"].length > 0 ? row["value"] : null
	};
}
function eventFrom(row: Record<string, SQLOutputValue>): EventRow {
	return {
		id: asNumber$1(row["id"]),
		identityId: asString$1(row["identity_id"]),
		sessionId: asString$1(row["session_id"]),
		title: asString$1(row["title"]),
		summary: asString$1(row["summary"]),
		aliases: asString$1(row["aliases"], ""),
		domain: asString$1(row["domain"], "other"),
		startedAt: asNumber$1(row["started_at"]),
		endedAt: asNumber$1(row["ended_at"]),
		turnFrom: asNumber$1(row["turn_from"]),
		turnTo: asNumber$1(row["turn_to"]),
		salience: asNumber$1(row["salience"]),
		valence: asNumber$1(row["valence"]),
		arousal: asNumber$1(row["arousal"]),
		l0From: asNumber$1(row["l0_from"]),
		l0To: asNumber$1(row["l0_to"]),
		factIds: [],
		status: asString$1(row["status"], "active"),
		createdAt: asNumber$1(row["created_at"])
	};
}
function narrativeFrom(row: Record<string, SQLOutputValue>): NarrativeRow {
	return {
		id: asNumber$1(row["id"]),
		version: asNumber$1(row["version"]),
		text: asString$1(row["text"]),
		evidenceCount: asNumber$1(row["evidence_count"]),
		createdAt: asNumber$1(row["created_at"]),
		archived: asBoolean(row["archived"])
	};
}
/**
* Every name the given ones are also known by, transitively.
*
* A rename is an equality between two strings, and 「舟子 自第 2 章起改名为 周舟」
* says 舟子 = 周舟. Asking about 周舟 has to reach the rows written before the
* rename, or the chain looks like it starts at chapter 2 — and a question that
* asks for the whole chain then gets a fragment that reads as complete.
*
* Union-find over the pairs, in memory, per query. The pairs are already rows
* (`attr = '名称'`), so there is no side table to migrate, back up or purge;
* the cost is one small SELECT against an index that exists anyway.
* @param pairs - `[from, to]` name equalities.
* @param seeds - the names the query already names.
* @returns the seeds plus every name in their group.
*/
function nameClosure(pairs: string[][], seeds: string[]): Set<string> {
	const names = /* @__PURE__ */ new Set(seeds);
	if (pairs.length === 0) return names;
	const parent = /* @__PURE__ */ new Map();
	const find = (name) => {
		let root = name;
		let hops = 0;
		while (parent.has(root) && hops++ < 64) root = parent.get(root);
		return root;
	};
	for (const [from, to] of pairs) {
		const a = find(from);
		const b = find(to);
		if (a !== b) parent.set(a, b);
	}
	const roots = /* @__PURE__ */ new Set();
	for (const seed of seeds) roots.add(find(seed));
	for (const [from, to] of pairs) {
		if (roots.has(find(from))) names.add(from);
		if (roots.has(find(to))) names.add(to);
	}
	return names;
}
/*
* D1-F2：主体归属是**正向**的——只有 `evidence.promisor === 'user'` 才算用户的
* 计划。读侧不再用「不是 assistant 就是用户」或「缺省放行」这两种反推。
*
* 为什么必须改成只放 `user`：缺省放行等于把「没标主体」当成用户。产品里没有
* 任何一处写 `promisor`（写入侧属 D3），所以库里现存的每一行都会落进「缺省」，
* 一旦缺省放行，助手说过的「明天我提醒你」会以「用户计划」的口气出现在计划区，
* 并被追问「后来成了吗」。宁可少提醒，也不要错误归责（用户 2026-11-29 裁决）。
*
* 三个桶，互不相交，合起来是全表：
*
*   - **明确用户责任**（`PLAN_PASS1`）：`promisor` 是字符串且恰好等于 `user`。
*     只有这一桶进逾期列表、进逾期计数、生成 `planAsk`、才可能写 `nudged_at`。
*   - **明确非用户责任**（两段都不收）：`assistant` / `both` / `unknown`。不是
*     用户的义务，连中性展示都不进用户的计划区。
*   - **主体未确认**（`PLAN_PASS2`）：坏 JSON、空串、没有 `promisor` 键、显式
*     `null`、非字符串（`123` / 对象）、值域外字符串（`team` / `USER` / 前导
*     空格）。判不出归属 ⇒ 只做中性展示，**不追问、不计数、不写库**。
*
* 大小写与空格**不做归一**：`USER` 与 `" user"` 都落未确认桶。值域是封闭的
* （D3-b §4.1），读侧模糊匹配等于替写入侧猜一次；写侧真有大小写 bug 时，读侧
* 归一化会把它永久掩盖。
*
* 过滤必须写在 `WHERE` 里、排在 `ORDER BY` 与 `LIMIT` 之前。先取满再在 JS 里
* 剔除，助手承诺会把名额占掉：用户真正逾期的计划一条都进不来，而且从输出上
* 看不出来（少的那几条不会报错）。
*
* **为什么是 `CASE` 而不是 `json_valid(...) AND json_extract(...)`**：SQLite 不
* 承诺 `AND` 的求值顺序，靠短路保护 `json_extract` 等于把「不抛错」建在未定义
* 行为上（3.53.4 上恰好先左后右，但这不是契约）。`CASE` 的 `WHEN` 顺序求值、
* 命中即停，所以 `json_type` / `json_extract` 一定在 `json_valid = 1` 之后求值。
* 抛错的代价不是丢一行：两处调用点外面是 `try/catch`，表现为**整个计划区消失**
* （`planOutcomesOf` 直接 `return []`，块里 `degraded = true`）。
*/
const PLAN_PASS1 = `AND CASE
      WHEN evidence IS NULL THEN 0
      WHEN json_valid(evidence) = 0 THEN 0
      WHEN json_type(evidence, '$.promisor') = 'text'
        AND json_extract(evidence, '$.promisor') = 'user' THEN 1
      ELSE 0
    END = 1`;
const PLAN_PASS2 = `AND CASE
      WHEN json_valid(evidence) = 0 THEN 1
      WHEN json_type(evidence, '$.promisor') = 'text'
        AND json_extract(evidence, '$.promisor') IN ('user', 'assistant', 'both', 'unknown') THEN 0
      ELSE 1
    END = 1`;
/** 只读叠加层的一行：与 `l0_due` 的列一一对应，四个窗口列来自纯计算。 */
interface DueOverlayRow {
	id: number;
	turn: number;
	sessionId: string;
	createdAt: number;
	text: string;
	tz: string;
	dueFrom: number | null;
	dueTo: number | null;
	festFrom: number | null;
	festTo: number | null;
}
/**
* 这一行说的是哪个日子——**纯计算**，`rememberDue` 与只读叠加层共用同一份。
*
* 两条判据原样保留：窗口超过一天且不是节日的不算；离说的那天不足两天的不算。
* 两种模式都算（普通与节日），命中不了的那一模式是 null。
* @param text - 原话。
* @param said - 说的时刻。
* @param tz - 说的时区。
* @returns `{ plain, festive }`，两者都可能为 null。
*/
function dueWindowsOf(text: string, said: number, tz: string) {
	const usable = (due) => {
		if (due === null || due === void 0) return null;
		if (due.to - due.from > 864e5 && due.kind !== "festival") return null;
		if (due.from - startOfLocalDay(said, tz) < 2 * 864e5) return null;
		return due;
	};
	return {
		plain: usable(latestDue(text, said, tz, { festive: false })),
		festive: usable(latestDue(text, said, tz, { festive: true }))
	};
}
/* 到期区三条 SQL。写路径与只读路径共用同一份文本，不允许各写一份。 */
const DUE_FRESH_SQL = `
      SELECT id, turn, session_id, text, created_at, timezone FROM l0
      WHERE identity_id = ? AND role = 'user' AND id > ? AND id <= ?
        AND (text LIKE '%周%' OR text LIKE '%号%' OR text LIKE '%月%'
             OR text LIKE '%明天%' OR text LIKE '%后天%' OR text LIKE '%明晚%'
             OR text LIKE '%明早%' OR text LIKE '%日%'
             /* 节日词：'%月%' 已经覆盖「腊月」「正月」「冬月」，其余得单列，
                否则「春节前三天」「中秋得加班」连候选都进不来。
                （别在这段里写反引号：它会把模板串提前闭合，编译期看不出来，
                 运行时是一个 ReferenceError，还被 catch 吞成「到期区为空」。） */
             OR text LIKE '%春节%' OR text LIKE '%过年%' OR text LIKE '%中秋%'
             OR text LIKE '%端午%' OR text LIKE '%元宵%' OR text LIKE '%除夕%'
             OR text LIKE '%清明%' OR text LIKE '%重阳%' OR text LIKE '%腊八%'
             OR text LIKE '%小年%' OR text LIKE '%元旦%' OR text LIKE '%国庆%'
             OR text LIKE '%农历%' OR text LIKE '%阴历%')
      ORDER BY id
    `;
const DUE_STALE_SQL = `
      SELECT l0_id, turn, session_id, created_at, text FROM l0_due
      WHERE identity_id = ? AND tz <> ?
      ORDER BY created_at, l0_id LIMIT 200
    `;
/*
* 上面那条 SQL 的 `LIMIT 200`：只读路径的时区重算与它共用这一份预算。
*
* `ORDER BY` 是评测一致性的前提，不是排序糖。写路径同一轮里先做 fresh 扫描
* （未回填行按原时区写进 `l0_due`），再执行这条 SQL 取前 200 条重算——不写
* `ORDER BY` 时「前 200 条」由执行计划决定，而只读路径先把库里的 stale 行
* 用光、叠加层只补剩余，两批候选取的就不是同一批行：未回填行的时间戳早于
* 缓存行时，写路径会先重算它们并把额度挤掉，只读路径却把它们留在原时区。
* 写成 `created_at, l0_id`（即 `l0_due_created` 索引的扫描顺序）后，两边都
* 按同一份钥匙排队，与 SQLite 的选路无关。
*/
const DUE_STALE_BUDGET = 200;
const DUE_WINDOW_SQL = (festive) => festive === true ? `
      SELECT l0_id AS id, turn, session_id, text, created_at, fest_from AS due_from, fest_to AS due_to
      FROM l0_due
      WHERE identity_id = ? AND created_at >= ? AND fest_from IS NOT NULL
        AND fest_from <= ? AND fest_to >= ?
    ` : `
      SELECT l0_id AS id, turn, session_id, text, created_at, due_from, due_to
      FROM l0_due
      WHERE identity_id = ? AND created_at >= ? AND due_from IS NOT NULL
        AND due_from <= ? AND due_to >= ?
    `;
/** The store: one connection, typed statements, no policy. */
var MemoryStore = class {
	db: DatabaseSync;
	/*
	* 文档频率与行数的缓存（v9，§106）。
	*
	* 一次 `memory_search` 要问「这个词出现过几行」三十多次（`rareTokenHit` 每个
	* 候选问一到两次、`overlapHit` 一次、`topicAnchor` 最多二十四次），而每一次
	* 现在都是 `searchL0(term, cap+1).length` —— 一次完整的排序检索，取回六行
	* 正文，只为了知道「有没有超过五行」。5,458 行的库上一次检索 71ms，其中 77%
	* 花在这三十几次上；43,664 行时 460ms，同样的比例。
	*
	* 两个缓存都按 `dfGen` 失效，而 `dfGen` 只在 `l0` 被写入或删除时前进：
	* 一次检索内部不会有写入，所以检索过程中命中的条目一定是当轮的。
	*
	* 频率用 `l0_vocab`（`fts5vocab` 的 row 模式）读，那是 FTS 索引自带的词表，
	* 按 term 查是 O(log n)，**与库大小无关**。它给的是整张表的口径，所以只有
	* 库里只有一个身份时才等价于按身份计数；多身份时退回 `COUNT(*)`（仍然比排
	* 序检索便宜三倍，且带缓存）。这条边界写在 `termDf` 上。
	*/
	dfGen = 0;
	dfCache = /* @__PURE__ */ new Map();
	countCache = /* @__PURE__ */ new Map();
	identitySpread: number | null = null;
	seenIdentities: Set<string> | null = null;
	vocabOk: boolean | null = null;
	/** 到期区只读：不落 `l0_due`，也不推 `due-scan:*`；候选在内存里算。 */
	#dueReadOnly = false;
	/*
	* 只读叠加层，按身份一份。键里的三个量缺一不可：`scanned` 是库里持久化的
	* 游标（它变了说明库被换过），`tz` 变了要按新时区重算，`head` 记的是已经算
	* 到哪一行——只补新增区间，不重复冷扫（升级前的库冷扫一次是 4 秒级）。
	* 实例级、不落盘：rewind 会 dispose 重建实例，缓存自然归零。
	*/
	#dueOverlay: Map<string, { scanned: number; head: number; tz: string; rows: Map<number, DueOverlayRow> }> = /* @__PURE__ */ new Map();
	constructor(db, options?: { dueReadOnly?: boolean }) {
		this.db = db;
		this.#dueReadOnly = options?.dueReadOnly === true;
	}
	/** `l0` 变了：让所有按行数/频率算出来的东西一起失效。 */
	bumpL0(identityId?: string) {
		this.dfGen += 1;
		this.countCache.clear();
		/*
		* 频率缓存整批丢掉，不按代际保留：它只在「一次检索内部」有用（同一批
		* 问句的词被反复问），跨轮留着只会长成一个没有上界的 Map。丢整批的代价
		* 是下一轮的头几次查询各多一次 O(log n) 的词表查找。
		*/
		this.dfCache.clear();
		/*
		* 「库里几个身份」只在**出现新身份**时才变，所以不能跟着每次 append 一起
		* 失效：那样每一轮会多一次 DISTINCT 扫描，正是这一版在拆的那种「按行数
		* 付费」的查询。一边拆一边加，读数会看不出净变化。
		*/
		if (this.identitySpread === null) return;
		if (typeof identityId === "string" && this.seenIdentities !== null && this.seenIdentities.has(identityId)) return;
		this.identitySpread = null;
	}
	/** Read one meta value. */
	getMeta(key) {
		const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
		return row === void 0 ? void 0 : asString$1(row["value"]);
	}
	/** Write one meta value. */
	setMeta(key, value) {
		this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
	}
	/** Close the connection; idempotent. */
	close() {
		try {
			this.db.close();
		} catch {}
	}
	/** Create the master identity if it does not exist yet. */
	ensureMaster(id: string, name$1: string, now: number): IdentityRow | undefined {
		const existing = this.getIdentity(id);
		if (existing !== void 0) return existing;
		this.db.prepare(`
      INSERT INTO identities (id, name, role, status, created_at, last_active_at, metadata)
      VALUES (?, ?, 'master', 'active', ?, ?, '{}')
    `).run(id, name$1, now, now);
		return this.getIdentity(id);
	}
	/** Fetch one identity. */
	getIdentity(id: string): IdentityRow | undefined {
		const row = this.db.prepare("SELECT * FROM identities WHERE id = ?").get(id);
		return row === void 0 ? void 0 : identityFrom(row);
	}
	/** All identities, oldest first. */
	listIdentities() {
		return this.db.prepare("SELECT * FROM identities ORDER BY created_at ASC").all().map(identityFrom);
	}
	/** Insert or update an identity row. */
	upsertIdentity(identity: IdentityRow): void {
		this.db.prepare(`
      INSERT INTO identities (id, name, role, platform, platform_user_id, status, merged_into, created_at, last_active_at, purge_at, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, role = excluded.role, platform = excluded.platform,
        platform_user_id = excluded.platform_user_id, status = excluded.status,
        merged_into = excluded.merged_into, last_active_at = excluded.last_active_at,
        purge_at = excluded.purge_at, metadata = excluded.metadata
    `).run(identity.id, identity.name, identity.role, identity.platform, identity.platformUserId, identity.status, identity.mergedInto, identity.createdAt, identity.lastActiveAt, identity.purgeAt, JSON.stringify(identity.metadata));
	}
	/** Update only the mutable identity fields. */
	touchIdentity(id: string, now: number, purgeAt: number | null) {
		this.db.prepare("UPDATE identities SET last_active_at = ?, purge_at = ? WHERE id = ?").run(now, purgeAt, id);
	}
	/** Change role/status and purge deadline together. */
	setIdentityRole(id: string, role, status, purgeAt: number | null) {
		this.db.prepare("UPDATE identities SET role = ?, status = ?, purge_at = ? WHERE id = ?").run(role, status, purgeAt, id);
	}
	/** Fetch a session row. */
	getSession(sessionId: string) {
		const row = this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
		return row === void 0 ? void 0 : sessionFrom(row);
	}
	/** Create a session row bound to an identity, or rebind an existing one. */
	upsertSession(sessionId: string, identityId: string, now: number, timezone: string | null) {
		const existing = this.getSession(sessionId);
		if (existing === void 0) this.db.prepare(`
        INSERT INTO sessions (session_id, identity_id, timezone, started_at, last_active_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(sessionId, identityId, timezone, now, now);
		else if (existing.identityId !== identityId || timezone !== null && existing.timezone !== timezone) this.db.prepare("UPDATE sessions SET identity_id = ?, timezone = ? WHERE session_id = ?").run(identityId, timezone ?? existing.timezone, sessionId);
		return this.getSession(sessionId);
	}
	/** Update activity, counters and the pending-consolidation trigger. */
	touchSession(sessionId: string, now: number, tokens: number, turnCompleted) {
		this.db.prepare(`
      UPDATE sessions SET last_active_at = ?, token_count = token_count + ?,
        turn_count = turn_count + ? WHERE session_id = ?
    `).run(now, Math.max(0, Math.round(tokens)), turnCompleted ? 1 : 0, sessionId);
	}
	/** Record the route used by the session's last model request. */
	noteRoute(sessionId: string, provider, model) {
		this.db.prepare("UPDATE sessions SET last_provider = ?, last_model = ? WHERE session_id = ?").run(provider, model, sessionId);
	}
	/**
	* Reset the accumulated trigger after a successful consolidation.
	*
	* `keepTokens` is for a run that hit `maxRunSeconds`: the rows that never got
	* extracted are still pending, and clearing the counter would make them wait
	* for the idle sweep. Keeping it means the next turn folds them immediately.
	*/
	resetSessionCounters(sessionId: string, consolidatedThrough: number, keepTokens = false) {
		this.db.prepare("UPDATE sessions SET token_count = CASE WHEN ? THEN token_count ELSE 0 END, consolidated_through = ? WHERE session_id = ?").run(keepTokens ? 1 : 0, consolidatedThrough, sessionId);
	}
	/** Sessions with unconsolidated turns that are due. */
	sessionsDue(now: number, triggerTokens: number, idleMinutes: number) {
		const idleMs = idleMinutes * 6e4;
		return this.db.prepare(`
      SELECT s.* FROM sessions s
      WHERE EXISTS (SELECT 1 FROM l0 WHERE l0.session_id = s.session_id AND l0.consolidated = 0)
        AND (s.token_count >= ? OR s.last_active_at <= ?)
      ORDER BY s.last_active_at ASC
      LIMIT 20
    `).all(triggerTokens, now - idleMs).map(sessionFrom);
	}
	/** All sessions, for export and maintenance. */
	listSessions() {
		return this.db.prepare("SELECT * FROM sessions ORDER BY last_active_at DESC").all().map(sessionFrom);
	}
	/** Append one raw message. */
	appendL0(input: L0Append): number {
		const id = asNumber$1(this.db.prepare(`
      INSERT INTO l0 (session_id, identity_id, turn, role, text, tokens, created_at, timezone, purge_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		RETURNING id
    `).get(input.sessionId, input.identityId, input.turn, input.role, input.text, l0TokensOf(input.text), input.createdAt, input.timezone, input.purgeAt)["id"]);
		this.rememberDue(id, input);
		this.bumpL0(input.identityId);
		return id;
	}
	/**
	* 这一行说的是哪个日子，随行算好（v8）。
	*
	* 为什么在**写侧**算，而不是等到渲染常驻块时再算：块是每一轮都要重建的，
	* 而到期区要翻的是整库的原话。放在读侧就只能缓存，缓存一丢（评测每题
	* `rewind`、产品每次重启）就得从第一行重扫——M02 的 5000 行库上是 4 秒，
	* 而块本身只有几百字。写侧算的代价是每轮一次 `latestDue`（含 `Intl` 取
	* 时区分量），实测 1 毫秒级；收益是**快照里带着解析结果**，回退之后不用
	* 重算——`rewind` 只替换库，不会替换已经写进去的行。
	*
	* 两种模式都算：`resolveDue`（普通）与 `festive`（认节日、农历、节气）。
	* 后者只有到期区这一路用，但同一个句子在两种模式下窗口可以不同（「明天
	* 就是中秋」普通模式解明天、节日模式解中秋），所以两套都存。判据 ②③
	* （只要单个日子、至少提前两天）在写入时就应用掉，命中不了的模式存 NULL。
	*
	* 时区跟着行存：`quotesOnDay` 的时区来自配置，可能和这一轮说的时区不同。
	* 不一致时读侧会重算这一行并覆盖，宁可多算一次也不让窗口错位。
	*
	* 粗筛（那句 `LIKE '%周%'` 的长清单）这里不做：清单维护两份必然走形，
	* 而 `latestDue` 对不含日子的句子只是几次正则，一轮一次不值得省。
	* @param id - the row just written.
	* @param input - the same record `appendL0` took.
	*/
	rememberDue(id: number, input: L0Recall): void {
		/*
		* 只读评测一笔都不落：`l0_due` 与 `due-scan:*` 都是长期记忆上的派生状态，
		* 写下去会改掉后面每一轮的起点。候选由 `quotesOnDay` 的只读叠加层在内存
		* 里算出来（同一份 `dueWindowsOf`），所以到期区一个字都不少。
		*/
		if (this.#dueReadOnly) return;
		if (input.role !== "user") return;
		const text = input.text;
		const said = input.createdAt;
		if (typeof text !== "string" || !Number.isFinite(said)) return;
		const tz = typeof input.timezone === "string" && input.timezone.length > 0 ? input.timezone : "UTC";
		const { plain, festive } = dueWindowsOf(text, said, tz);
		if (plain === null && festive === null) return;
		this.db.prepare(`
      INSERT INTO l0_due (l0_id, identity_id, turn, session_id, created_at, tz, due_from, due_to, fest_from, fest_to, text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(l0_id) DO UPDATE SET
        tz = excluded.tz,
        due_from = excluded.due_from, due_to = excluded.due_to,
        fest_from = excluded.fest_from, fest_to = excluded.fest_to
    `).run(
			id,
			input.identityId,
			asNumber$1(input.turn),
			input.sessionId,
			said,
			tz,
			plain === null ? null : plain.from,
			plain === null ? null : plain.to,
			festive === null ? null : festive.from,
			festive === null ? null : festive.to,
			text
		);
		/*
		* 游标一起推过去。`due-scan` 的含义是「这一行之前的都判过了」，写侧既然
		* 判过就没有回填的必要——少了这一步，新库第一次渲染块会把整库再解析一遍，
		* 白花那份时间。只对大行号写，回填后游标不会倒退。
		*/
		const key = `due-scan:${input.identityId}`;
		if (Number(this.getMeta(key) ?? 0) < id) this.setMeta(key, String(id));
	}
	/** Unconsolidated rows for one session, oldest first. */
	pendingL0(sessionId: string, limit = 400) {
		return this.db.prepare(`
      SELECT * FROM l0 WHERE session_id = ? AND consolidated = 0 ORDER BY id ASC LIMIT ?
    `).all(sessionId, limit).map(l0From);
	}
	/** Unconsolidated rows for one identity across sessions (used by the idle sweeper). */
	pendingL0ForIdentity(identityId: string, limit = 400) {
		return this.db.prepare(`
      SELECT * FROM l0 WHERE identity_id = ? AND consolidated = 0 ORDER BY id ASC LIMIT ?
    `).all(identityId, limit).map(l0From);
	}
	/** Mark rows as folded into an event. */
	markL0Consolidated(ids) {
		if (ids.length === 0) return;
		const statement = this.db.prepare("UPDATE l0 SET consolidated = 1 WHERE id = ?");
		for (const id of ids) statement.run(id);
	}
	/** Attach rows to an event. */
	assignL0Event(ids, eventId: number) {
		if (ids.length === 0) return;
		const statement = this.db.prepare("UPDATE l0 SET event_id = ? WHERE id = ?");
		for (const id of ids) statement.run(eventId, id);
	}
	/** Rows by id, preserving the given order. */
	/**
	* 事件覆盖的那段原话，按 `maxChars` 截断（§126）。
	*
	* 只给 `events_fts` 的第 4 列用：索引期看得见，渲染期看不见。截断是为了
	* 不让一个两小时的事件把整段 4,000 字都塞进倒排——词频饱和之后多出来的
	* 部分不提高召回，只提高存储。
	* @param from - first `l0` id (inclusive).
	* @param to - last `l0` id (inclusive).
	* @param maxChars - 0 表示不取（默认路径，行为与三列版索引相同）.
	* @returns 拼好的**原文**；分词由调用方用 `indexText` 做，两处口径必须一致。
	*/
	l0TextRange(from, to, maxChars: number) {
		if (!(maxChars > 0)) return "";
		const rows = this.db.prepare("SELECT text FROM l0 WHERE id >= ? AND id <= ? ORDER BY id ASC").all(from, to);
		let out = "";
		for (const row of rows) {
			if (out.length >= maxChars) break;
			const text = asString$1(row["text"]);
			out = out.length === 0 ? text : `${out}\n${text}`;
		}
		return out.length > maxChars ? out.slice(0, maxChars) : out;
	}
	/**
	* 给历史事件补 `body`（§126.4）。
	*
	* 这一列只影响「能不能被字面找到」，所以升级之后必须补一遍，否则老库打开
	* 就带着一列空字符串——功能等于没开，而且没有任何报错。判据与写侧同一套
	* （`l0TextRange` + `indexText` + 最低增量），参数进 meta 标记，改配置才重跑。
	*
	* 一次全表重写：M02 那种 5,410 个事件约 40 万字的库上是个位数秒，而它只在
	* 升级或改配置时发生一次。写入路径不碰这里。
	* @param settings - `retrieval` 分区里的三个 `eventBody*` 值.
	* @returns how many rows were filled.
	*/
	backfillEventBody(settings) {
		const limit = asNumber$1(settings.eventBody ?? 0);
		if (!(limit > 0)) return 0;
		const minGain = asNumber$1(settings.eventBodyMinGain ?? 0);
		const maxCover = Number(settings.eventBodyMaxCover ?? 1);
		const stamp = `event_body:${limit}:${minGain}:${maxCover}`;
		if (this.getMeta(stamp) === "1") return 0;
		const rows = this.db.prepare("SELECT id, summary, l0_from, l0_to, length(body) AS body_len FROM events").all();
		const update = this.db.prepare("UPDATE events SET body = ? WHERE id = ?");
		let filled = 0;
		for (const row of rows) {
			const raw = this.l0TextRange(asNumber$1(row["l0_from"]), asNumber$1(row["l0_to"]), limit);
			if (raw.length === 0) continue;
			const summary = asString$1(row["summary"]);
			const worth = containment(summary, raw) <= maxCover && raw.length - summary.length >= minGain;
			const body = worth ? indexText(raw) : "";
			if (body.length === 0 && asNumber$1(row["body_len"]) === 0) continue;
			update.run(body, asNumber$1(row["id"]));
			if (body.length > 0) filled++;
		}
		this.setMeta(stamp, "1");
		return filled;
	}
	l0ByIds(ids: number[]) {
		if (ids.length === 0) return [];
		const placeholders = ids.map(() => "?").join(",");
		const rows = this.db.prepare(`SELECT * FROM l0 WHERE id IN (${placeholders})`).all(...ids);
		const byId = new Map(rows.map((row) => [asNumber$1(row["id"]), l0From(row)]));
		return ids.map((id) => byId.get(id)).filter((record) => record !== void 0);
	}
	/** Raw rows between two ids, inclusive, oldest first. */
	l0Range(fromId: number, toId: number) {
		return this.db.prepare("SELECT * FROM l0 WHERE id >= ? AND id <= ? ORDER BY id ASC").all(fromId, toId).map(l0From);
	}
	/** Recent raw turns of one identity, newest first. */
	recentL0(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT * FROM l0 WHERE identity_id = ? ORDER BY id DESC LIMIT ?
    `).all(identityId, limit).map(l0From);
	}
	/** Count remaining raw turns of an identity. */
	countL0(identityId: string) {
		/*
		* 缓存，因为它每次检索要被问十几遍，而它是一条 O(行数) 的计数
		* （`identity_id` 索引上逐项数过去）。43,664 行的库上单次 2.48ms ×
		* 16.5 次 = 每次检索 41ms，占 9%。这个数字在一轮之内不会变。
		*/
		const hit = this.countCache.get(identityId);
		if (hit !== void 0 && hit.gen === this.dfGen) return hit.n;
		const n = asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM l0 WHERE identity_id = ?").get(identityId)["n"]);
		this.countCache.set(identityId, { n, gen: this.dfGen });
		return n;
	}
	/**
	* Which timezones the stored turns carry, and how many rows each.
	*
	* 只给体检用，不在热路径上（每次检索不查它），所以可以整表分组。历史行按写入
	* 当时的时区解析过日期，搬机器之后这批行的「今天」与现在的「今天」就不是同一天
	* ——体检要能看到这件事，而不是去猜用户人在哪个时区。
	*
	* @returns rows of `{ zone, n }`, biggest first; 空串与 NULL 不算（老库会有）。
	*/
	l0Timezones() {
		return this.db.prepare(`
      SELECT timezone AS zone, COUNT(*) AS n
      FROM l0
      WHERE timezone IS NOT NULL AND timezone <> ''
      GROUP BY timezone
      ORDER BY n DESC
    `).all().map((row) => ({
			zone: asString$1(row["zone"]),
			n: asNumber$1(row["n"])
		}));
	}
	/**
	* 库里 `l0` 覆盖几个身份（v9）。
	*
	* `l0_vocab` 是整张 FTS 表的词表，不认身份；只有在只有一个身份时，它的
	* `doc` 才等于「这个身份里这个词出现过几行」。多身份时要退回逐身份计数，
	* 否则别人的话会把一个词显得不稀有，闸门就会误杀（§65.5 的那类回退）。
	* @returns the number of distinct identities that own raw turns.
	*/
	l0IdentitySpread() {
		if (this.identitySpread !== null) return this.identitySpread;
		let ids: string[] | null;
		try {
			ids = this.db.prepare("SELECT DISTINCT identity_id FROM l0").all().map((row) => asString$1(row["identity_id"]));
		} catch {
			/* 查不动就按「多身份」处理：退回逐身份计数那条更慢但一定对的路。 */
			ids = null;
		}
		if (ids === null) {
			this.seenIdentities = null;
			this.identitySpread = 2;
			return 2;
		}
		this.seenIdentities = new Set(ids);
		this.identitySpread = Math.max(1, ids.length);
		return this.identitySpread;
	}
	/**
	* 一个词在这个身份的 `l0` 里出现过几行（v9）。
	*
	* 这是 `rareTokenHit` / `overlapHit` / `topicAnchor` 唯一真正需要的东西，
	* 它们要判的是「这个词稀不稀有」，不是「哪几行最匹配」。原来那条路用
	* `searchL0(term, cap + 1).length` 来当频率：一次完整的排序检索，取回正文，
	* 只为数个数——而且数到 `cap + 1` 就截断。两件事在这里一起修好：
	*
	* 1. **不再排序**：词表查找 O(log n)，与库大小无关；
	* 2. **数值是真的**：截断过的长度只在「≤ cap」这个布尔判断里成立，而这里
	*    改用真值后判据不变（调用方问的都是 `df > 0 && df <= cap`）。
	*
	* @param identityId - whose turns the frequency is counted over.
	* @param term - one token, exactly as it appears in the FTS index.
	* @returns how many of that identity's turns contain the term.
	*/
	termDf(identityId: string, term: string) {
		const key = `${identityId}\u0000${term}`;
		const hit = this.dfCache.get(key);
		if (hit !== void 0 && hit.gen === this.dfGen) return hit.n;
		let n: number | null = null;
		if (this.l0IdentitySpread() <= 1) {
			/*
			* `INSERT ... VALUES('optimize')` 之后词表可能没有这一项——那就真是 0
			* 行，不是「查不到」。`doc` 缺失与 `doc = 0` 在这里是同一件事，但
			* 「词表用不了」不是：那种情况必须走下面的计数，否则每个词都会被
			* 当成最稀有（§90.2 的 DF=0 守卫说的是同一件事）。
			*/
			try {
				const row = this.db.prepare("SELECT doc FROM l0_vocab WHERE term = ?").get(term);
				if (this.vocabOk === null) this.vocabOk = true;
				n = row === void 0 ? 0 : asNumber$1(row["doc"]);
			} catch {
				this.vocabOk = false;
			}
		}
		if (n === null) {
			n = asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM l0_fts JOIN l0 l ON l.id = l0_fts.rowid WHERE l0_fts MATCH ? AND l.identity_id = ?").get(`"${term.replaceAll("\"", "\"\"")}"`, identityId)["n"]);
		}
		this.dfCache.set(key, { n, gen: this.dfGen });
		return n;
	}
	/**
	* Delete the archived events of one identity, then any tool row left with
	* no session behind it.
	*
	* `arc_tool` has no `identity_id` on purpose: a tool row is only meaningful
	* as a derivative of events in the same session, and two timestamps for the
	* same deletion would eventually disagree. Orphans are therefore collected
	* by session after the events are gone.
	*
	* That orphan pass alone is not enough. A session that was rebound to
	* another identity (`upsertSession`) keeps events of both owners, so
	* `session_id NOT IN (SELECT ... FROM arc_event)` never fires for it and the
	* erased identity's `args`/`result` stay behind. The tool rows therefore go
	* first, collected from the sessions this call is about to empty.
	* @param identityId - identity to erase.
	* @returns deleted event count.
	*/
	purgeArchiveForIdentity(identityId: string) {
		/*
		* 工具行最先删，而且必须在 `arc_event` 还在时求值：B0a 期间 `arc_tool`
		* 没有 `identity_id`（那是 B0b/B3 的列），只能按「本次要删的这批事件
		* 落在哪些 session」来清。子查询的条件必须与下面删事件的条件逐字一致
		* ——先删事件会让集合变空，工具行就漏删了。
		*
		* 代价：同一 session 里其他身份的工具配对会一起丢。这是有意的隐私
		* 优先取舍——工具行只是配对的衍生物，正文仍在 `arc_event`；漏删则是
		* 「已清除」的人的原话还留在库里，不可接受。
		*
		* 顺序因此是 工具 → 引用 → 事件。中途失败可能留下事件和引用但没有
		* 工具配对：那是 `arc02` 配对闸拒绝压缩、正文仍可读的降级，不是
		* 「清理成功」，别把它写成完整清理。
		*/
		this.db.prepare("DELETE FROM arc_tool WHERE session_id IN (SELECT DISTINCT session_id FROM arc_event WHERE identity_id = ?)").run(identityId);
		/*
		* 引用先于事件删：它是「这段能取回」的承诺，事件没了还留着就是一条指向
		* 空洞的指针。反过来（先删事件再删引用）中间崩一次，doctor 会看到一条
		* active 但取不回的引用——比删干净更糟。
		*/
		this.db.prepare("DELETE FROM arc_ref WHERE identity_id = ?").run(identityId);
		const events = Number(this.db.prepare("DELETE FROM arc_event WHERE identity_id = ?").run(identityId).changes);
		if (events > 0) this.db.prepare("DELETE FROM arc_tool WHERE session_id NOT IN (SELECT DISTINCT session_id FROM arc_event)").run();
		return events;
	}
	/** Hard-delete every raw turn of one identity (a friend's deletion request, Q62). */
	deleteL0ForIdentity(identityId: string) {
		const n = this.db.prepare("DELETE FROM l0 WHERE identity_id = ? RETURNING id").all(identityId).length;
		// 归档必须同时清：否则「忘掉我」只清了 L0，原始事件仍可读
		this.purgeArchiveForIdentity(identityId);
		if (n > 0) this.bumpL0();
		return n;
	}
	/** Hard-delete one identity's raw turns whose purge deadline has passed. */
	purgeExpiredL0ForIdentity(identityId: string, now: number) {
		const n = this.db.prepare("DELETE FROM l0 WHERE identity_id = ? AND purge_at IS NOT NULL AND purge_at <= ? RETURNING id").all(identityId, now).length;
		/*
		* 工具行先于事件删，条件与下一句逐字相同。**不能**简化成只按
		* `identity_id` 清：那会把「同一 session 里尚未到期、本该保留的事件」
		* 的工具行一起删掉，损失面被无声放大。
		*/
		this.db.prepare("DELETE FROM arc_tool WHERE session_id IN (SELECT DISTINCT session_id FROM arc_event WHERE identity_id = ? AND purge_at IS NOT NULL AND purge_at <= ?)").run(identityId, now);
		const archive = Number(this.db.prepare("DELETE FROM arc_event WHERE identity_id = ? AND purge_at IS NOT NULL AND purge_at <= ?").run(identityId, now).changes);
		if (archive > 0) this.db.prepare("DELETE FROM arc_tool WHERE session_id NOT IN (SELECT DISTINCT session_id FROM arc_event)").run();
		if (archive > 0) arc02InvalidateStaleRefs(this.db);
		if (n > 0) this.bumpL0();
		return n;
	}
	/** Hard-delete raw turns whose visitor deadline has passed (Q20). */
	purgeExpiredL0(now: number) {
		const n = this.db.prepare("DELETE FROM l0 WHERE purge_at IS NOT NULL AND purge_at <= ? RETURNING id").all(now).length;
		/*
		* 全局路径：session 集合可能横跨多个身份，删的是这些 session 的全部
		* 工具行——这是已接受的 B0a 隐私优先取舍中损失面最大的一处。条件仍与
		* 下一句逐字一致：没有本次到期事件的 session 一根都不动。
		*/
		this.db.prepare("DELETE FROM arc_tool WHERE session_id IN (SELECT DISTINCT session_id FROM arc_event WHERE purge_at IS NOT NULL AND purge_at <= ?)").run(now);
		const archive = Number(this.db.prepare("DELETE FROM arc_event WHERE purge_at IS NOT NULL AND purge_at <= ?").run(now).changes);
		if (archive > 0) this.db.prepare("DELETE FROM arc_tool WHERE session_id NOT IN (SELECT DISTINCT session_id FROM arc_event)").run();
		if (archive > 0) arc02InvalidateStaleRefs(this.db);
		if (n > 0) this.bumpL0();
		return n;
	}
	/** Insert one fact and return its id. */
	insertFact(fact: FactInput): number {
		const now = fact.createdAt ?? Date.now();
		/*
		* 别名走自己那一列（v7）。
		*
		* 原来它和正文一起进 `tokens`，而那一列的 bm25 权重是 5.0，于是「我妈」
		* 命中一次等于正文命中五次——「我妈托我周一送的合影，后来送到了吗」的
		* 第一条因此是「她61了，当广场舞领队」，两条真正的原话退到第二、三条。
		* BM25F 的做法就是给它一列、一个更低的权重（见 `searchFacts`）。
		*/
		const aliases = aliasColumn(fact.aliases ?? [], fact.aliasLimit ?? 4);
		return asNumber$1(this.db.prepare(`
      INSERT INTO facts (
        identity_id, text, tokens, tags, kind, source, domain, subdomain, salience, base,
        stability, stability_max, access_count, last_access_at, created_at, updated_at,
        confidence, ttl, expires_at, due_from, expired_at, status, pinned, from_visitor, isolated,
        weight, source_ids, evidence, aliases, subject, attr, value, alias_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id
    `).get(fact.identityId, fact.text, indexText(`${fact.text} ${(fact.tags ?? []).join(" ")}`), normalizeTags(fact.tags ?? []), fact.kind, fact.source, fact.domain, fact.subdomain ?? null, fact.salience, fact.base, fact.stability, fact.stabilityMax, now, now, now, fact.confidence, fact.ttl, fact.expiresAt, fact.dueFrom ?? null, fact.pinned === true ? 1 : 0, fact.fromVisitor === true ? 1 : 0, fact.isolated === true ? 1 : 0, fact.weight ?? 1, JSON.stringify(fact.sourceIds ?? []), JSON.stringify(fact.evidence ?? {}), aliases, fact.subject ?? "", fact.attr ?? "", fact.value ?? null, indexText(aliases))["id"]);
	}
	/**
	* D1-F3：取一段 `l0` 的行，用来把引文定位到说话者。
	*
	* 只读、只取判归属需要的三列。区间是闭区间，与 `segment.l0From..l0To` 对齐。
	* 行被 purge 掉正文时 `text` 仍在（清空的是 tokens 与索引），引文对不上就
	* 自然落 `unlocated`——安全侧，不需要特判。
	*/
	l0RowsBetween(from, to) {
		if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
		return this.db.prepare("SELECT id, role, text FROM l0 WHERE id BETWEEN ? AND ? ORDER BY id").all(from, to);
	}
	/**
	* D1-F3：主体归属的只读统计。
	*
	* 每个数都来自库里真实写入的行与 `audit` 里真实发生的动作，不接收外部传入的
	* 数字。判据用 `CASE` 而不是 `json_valid(...) AND json_extract(...)`，理由与
	* `PLAN_PASS1` 相同：SQLite 不承诺 `AND` 的求值顺序，靠短路保护 `json_extract`
	* 是未定义行为。
	*
	* `unknown`、`missing`、`unparsed` 三个桶分开列：前两个是「没写主体」与「写了
	* 但主体是空的 / 判不出」，第三个是 evidence 本身坏了。合成一个数会让「写入
	* 侧还没接上」和「库里有坏数据」看起来一样。
	*/
	attributionReport(identityId: string) {
		const rows = this.db.prepare(`
      SELECT kind,
        CASE
          WHEN evidence IS NULL THEN 'missing'
          WHEN json_valid(evidence) = 0 THEN 'unparsed'
          WHEN json_type(evidence, '$.promisor') = 'text' THEN json_extract(evidence, '$.promisor')
          ELSE 'missing'
        END AS promisor,
        CASE
          WHEN evidence IS NULL THEN 'none'
          WHEN json_valid(evidence) = 0 THEN 'unparsed'
          WHEN json_type(evidence, '$.promisorBasis') = 'text' THEN json_extract(evidence, '$.promisorBasis')
          ELSE 'none'
        END AS basis,
        COUNT(*) AS n
      FROM facts
      WHERE identity_id = ? AND status IN ('active', 'superseded')
      GROUP BY kind, promisor, basis
    `).all(identityId);
		const byPromisor: Record<string, number> = {};
		const byKind: Record<string, { total: number; user: number; assistant: number; unknown: number }> = {};
		const byBasis: Record<string, { total: number; user: number; unknown: number }> = {};
		let total = 0;
		for (const row of rows) {
			const n = asNumber$1(row["n"]);
			total += n;
			const promisor = String(row["promisor"] ?? "missing");
			const kind = String(row["kind"] ?? "?");
			const basis = String(row["basis"] ?? "none");
			byPromisor[promisor] = (byPromisor[promisor] ?? 0) + n;
			byKind[kind] = byKind[kind] ?? {
				total: 0,
				user: 0,
				assistant: 0,
				unknown: 0
			};
			byKind[kind].total += n;
			if (promisor === "user") byKind[kind].user += n;
			else if (promisor === "assistant") byKind[kind].assistant += n;
			else byKind[kind].unknown += n;
			byBasis[basis] = byBasis[basis] ?? {
				total: 0,
				user: 0,
				unknown: 0
			};
			byBasis[basis].total += n;
			if (promisor === "user") byBasis[basis].user += n;
			else byBasis[basis].unknown += n;
		}
		const attributed = byPromisor["user"] ?? 0;
		const prefs = this.db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN source_l0 IS NULL THEN 1 ELSE 0 END) AS without_source FROM preferences WHERE identity_id = ? AND active = 1").get(identityId);
		const audit = this.db.prepare("SELECT action, COUNT(*) AS n FROM audit WHERE actor = ? AND action IN ('plan.resolve', 'due.accept', 'due.reject', 'attribution.refuse.resolve', 'attribution.refuse.settle', 'attribution.defer.preference') GROUP BY action").all(identityId);
		const stateChanges: Record<string, number> = {};
		for (const row of audit) stateChanges[String(row["action"])] = asNumber$1(row["n"]);
		return {
			identityId,
			total,
			byPromisor,
			byKind,
			byBasis,
			unknownRatio: total === 0 ? null : Math.round((total - attributed) / total * 1e4) / 1e4,
			preferences: {
				total: asNumber$1(prefs?.["n"]),
				withoutSource: asNumber$1(prefs?.["without_source"])
			},
			stateChanges
		};
	}
	/** Fetch one fact. */
	getFact(id: number) {
		const row = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id);
		return row === void 0 ? void 0 : factFrom(row);
	}
	/** Update the text-bearing columns of a fact after a merge, re-indexing FTS. */
	updateFactText(id: number, text: string, tags, salience: number, base: number, now: number, slot) {
		// A merged fact keeps its aliases: the new wording usually refines the
		// old one, so the words the user would search by do not go stale.
		const row = this.db.prepare("SELECT aliases, subject, attr, value FROM facts WHERE id = ?").get(id);
		const aliases = typeof row?.["aliases"] === "string" ? row["aliases"] : "";
		/*
		* A slot follows the text it was read from. When the update carries one
		* it wins; when it does not, the old triple is kept rather than cleared —
		* a re-worded fact is the same fact, and dropping its coordinates would
		* take it out of the chain it belongs to for no reason.
		*/
		const subject = slot?.subject ?? asString$1(row?.["subject"], "");
		const attr = slot?.attr ?? asString$1(row?.["attr"], "");
		const value = slot === void 0 || slot === null ? (typeof row?.["value"] === "string" ? row["value"] : null) : slot.value ?? null;
		this.db.prepare(`
      UPDATE facts SET text = ?, tokens = ?, tags = ?, salience = ?, base = ?, updated_at = ?, subject = ?, attr = ?, value = ?, alias_tokens = ? WHERE id = ?
    `).run(text, indexText(`${text} ${tags.join(" ")}`), normalizeTags(tags), salience, base, now, subject, attr, value, indexText(aliases), id);
	}
	/**
	* Replace one fact's aliases and re-index it.
	*
	* Also the backfill path: a store that predates aliases keeps every fact,
	* and `memory_doctor` points here rather than leaving the gap silent.
	* @param id - fact id.
	* @param aliases - raw alias list; cleaned before storage.
	* @param now - write clock.
	* @param limit - how many to keep.
	* @returns whether the fact exists.
	*/
	updateFactAliases(id: number, aliases, now: number, limit = 4) {
		const row = this.db.prepare("SELECT text, tags FROM facts WHERE id = ?").get(id);
		if (row === void 0) return false;
		const stored = aliasColumn(aliases, limit);
		this.db.prepare("UPDATE facts SET aliases = ?, tokens = ?, alias_tokens = ?, updated_at = ? WHERE id = ?").run(stored, indexText(`${asString$1(row["text"])} ${asString$1(row["tags"])}`), indexText(stored), now, id);
		return true;
	}
	/**
	* Add aliases to a fact that already carries some.
	*
	* A merge keeps the old row, so the aliases collected on both sides stay
	* reachable: the first wording and the refined one rarely share vocabulary,
	* which is the whole reason the aliases exist.
	* @param id - fact id.
	* @param aliases - aliases to add.
	* @param now - write clock.
	* @param limit - how many to keep in total.
	* @returns whether the fact exists.
	*/
	addFactAliases(id: number, aliases, now: number, limit = 4) {
		const row = this.db.prepare("SELECT aliases FROM facts WHERE id = ?").get(id);
		if (row === void 0) return false;
		const before = asString$1(row["aliases"]).split(" ").filter((part) => part.length > 0);
		return this.updateFactAliases(id, [...before, ...(Array.isArray(aliases) ? aliases : [])], now, limit);
	}
	/**
	* Facts that carry no retrieval alias, most valuable first.
	*
	* Ordered by salience rather than id because the backlog is drained in
	* batches under a daily model budget: whatever the budget allows should be
	* spent on the rows someone is most likely to ask about.
	* @param identityId - whose facts.
	* @param limit - how many to fetch.
	* @returns id and text, nothing else — the caller only writes aliases back.
	*/
	factsMissingAliases(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT id, text FROM facts
      WHERE identity_id = ? AND status IN ('active','disputed') AND aliases = ''
      ORDER BY salience DESC, updated_at DESC LIMIT ?
    `).all(identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			text: asString$1(row["text"])
		}));
	}
	/** Update lifecycle columns. */
	updateFactState(id: number, patch: FactPatch): void {
		const current = this.getFact(id);
		if (current === void 0) return;
		this.db.prepare(`
      UPDATE facts SET status = ?, superseded_by = ?, weight = ?, expires_at = ?, due_from = ?, ttl = ?, expired_at = ?,
        confidence = ?, pinned = ?, evidence = ?, updated_at = ? WHERE id = ?
    `).run(patch.status ?? current.status, patch.supersededBy ?? current.supersededBy, patch.weight ?? current.weight, patch.expiresAt === void 0 ? current.expiresAt : patch.expiresAt, patch.dueFrom === void 0 ? current.dueFrom : patch.dueFrom, patch.ttl ?? current.ttl, patch.expiredAt === void 0 ? current.expiredAt : patch.expiredAt, patch.confidence ?? current.confidence, patch.pinned ?? current.pinned ? 1 : 0, JSON.stringify(patch.evidence ?? current.evidence), patch.updatedAt ?? Date.now(), id);
	}
	/**
	* Re-date one fact.
	*
	* Kept separate from `updateFactState` because a new date is not a lifecycle
	* tweak: it revives an overdue plan (`expired_at` back to NULL), and it has to
	* move `due_from`, `expires_at` and `ttl` together or the window and the
	* window's start disagree and nothing says so.
	* @param id - fact id.
	* @param due - the resolved window.
	* @param now - write clock.
	* @param extraEvidence - fields to merge into `evidence`, e.g. clearing a pending proposal.
	*/
	updateFactDue(id: number, due, now: number, extraEvidence = {}) {
		const current = this.getFact(id);
		if (current === void 0) return;
		const evidence: Record<string, unknown> = {
			...current.evidence,
			...extraEvidence,
			ttlPhrase: due.phrase
		};
		// `pendingDue` is a proposal, not a fact: once a window is settled it
		// must not survive as a stale second date.
		delete evidence.pendingDue;
		this.db.prepare(`
      UPDATE facts SET due_from = ?, expires_at = ?, ttl = ?, expired_at = NULL, evidence = ?, updated_at = ? WHERE id = ?
    `).run(due.from, due.to, due.kind, JSON.stringify(evidence), now, id);
	}
	/** FTS search over one identity's facts. */
	searchFacts(identityId: string, match: string, limit: number, options: { includeClosed?: boolean; includeIsolated?: boolean } = {}) {
		const closed = options.includeClosed === true ? "" : "AND f.status IN ('active','disputed')";
		const isolated = options.includeIsolated === true ? "" : "AND f.isolated = 0";
		/*
		* 四列四个权重，第四列是别名（v7）。
		*
		* 别名原来和正文一起在 `tokens`，共用一条长度归一化。分列之后它有自己的
		* 分母，这才是 BM25F 相对「把词频加权后混成一列」多出来的那一半——也正
		* 是这一版唯一量到正的改动（62 题定位 93.5 → 95.2）。
		*
		* 权重本身试过 2.0 / 3.0 / 5.0。降权把「我姐那口味」这类只靠别名的画像
		* 压下去了，第三方事实掉 3.4–5.2，所以取等权。详见 `ALIAS_FIELD_WEIGHT`。
		*/
		return this.db.prepare(`
      SELECT f.*, bm25(facts_fts, 5.0, 1.0, 2.0, ${ALIAS_FIELD_WEIGHT}) AS bm25
      FROM facts_fts CROSS JOIN facts f
      WHERE facts_fts MATCH ? AND f.id = facts_fts.rowid AND f.identity_id = ? ${closed} ${isolated}
      ORDER BY bm25 LIMIT ?
    `).all(match, identityId, limit).map((row) => ({
			...factFrom(row),
			bm25: asNumber$1(row["bm25"])
		}));
	}
	/**
	* Facts whose (subject, attr) pair the query itself names.
	*
	* This is the third channel, and it is deliberately not a ranking pass: it
	* only fires when the query contains both a subject and an attribute that
	* already exist as a pair in this store. That guard is what keeps it from
	* becoming a second full-text search — 「最近怎么样」 names nothing and gets
	* nothing, while 「周舟 的立场是什么」 names 周舟·立场 and gets the chain.
	*
	* The chain is returned newest first. Most questions about a slot want the
	* current value, and a cap that cuts the oldest entries still leaves a
	* readable answer; the reverse would drop the only value anyone asks for.
	* @param identityId - whose facts.
	* @param query - the text being asked with.
	* @param limit - how many to return.
	* @returns matching facts, newest first.
	*/
	slotFacts(identityId: string, query: string, limit: number) {
		if (limit <= 0 || query.length < 2) return [];
		const pairs = this.db.prepare(`
      SELECT DISTINCT subject, attr FROM facts
      WHERE identity_id = ? AND subject <> '' AND attr <> ''
        AND status IN ('active','disputed','superseded') AND isolated = 0
    `).all(identityId);
		if (pairs.length === 0) return [];
		const subjects = /* @__PURE__ */ new Set();
		const attrs = /* @__PURE__ */ new Set();
		for (const row of pairs) {
			subjects.add(asString$1(row["subject"]));
			attrs.add(asString$1(row["attr"]));
		}
		const named = (values) => {
			const hits = [...values].filter((name) => name.length >= 2 && query.includes(name)).sort((a, b) => b.length - a.length);
			const kept: string[] = [];
			for (const name of hits) if (!kept.some((longer) => longer.includes(name))) kept.push(name);
			return kept;
		};
		/*
		* The names a query may use are the subjects plus every *new* name from a
		* rename, because that is the name someone who only heard the later story
		* would use: 「周舟 在哪」 has to reach rows written when she was 满儿.
		*/
		const renames = this.db.prepare(`
      SELECT subject, value FROM facts
      WHERE identity_id = ? AND attr = '名称' AND value IS NOT NULL AND value <> ''
    `).all(identityId).map((row) => [asString$1(row["subject"]), asString$1(row["value"])]);
		const known = new Set(subjects);
		for (const [from, to] of renames) {
			known.add(from);
			known.add(to);
		}
		/*
		* 第一人称问句（§57）。
		*
		* `named()` 要求名字**字面出现在问句里**，而「我住哪个城市」里没有「用户」
		* 两个字，也没有「哈尔滨」。所以这一路不走名字匹配：问句是第一人称、且问
		* 到了某个属性，就直接把 (用户, 那个属性) 加进要查的坐标里。查不到就什么
		* 都不发生——这条通道的代价只有一个索引查询。
		*
		* 属性名这一侧也要绕开 `named()`：记的人写「住哈尔滨」，问的人说「哪个
		* 城市」，属性名本来就是两套词（§52.5），`SELF_ASK` 是那座桥。
		*/
		const selfAttrs = selfSlotAttrs(query);
		const wantedSubjects = named(known);
		const wantedAttrs = [...new Set([...named(attrs), ...selfAttrs])];
		if (selfAttrs.length > 0) wantedSubjects.push(SELF_SUBJECT);
		/*
		* 第三个来源：问句点了某个称谓（§59）。
		*
		* 这一路绕开 `named()` 是**必须**的，不是偷懒：`named()` 要求名字字面出现，
		* 而问句说的是「爸妈」，库里那两行的主语是「父亲」「母亲」——两个词一个
		* 二元组都不共享。称谓等价类在这里只做一件事：把「爸妈」翻成两个主语名。
		*
		* 它进的是坐标系，不是召回表达式：`named()` 那一路改的是 bm25 的匹配式，
		* 这一路改的是 SQL 的 WHERE。这就是 §58 那五次全负与这一次的区别——
		* 池子里的候选没有变多，只是「问的是谁」这件事终于被读出来了。
		*/
		const kinAttrs = kinSlotAttrs(query);
		if (kinAttrs.length > 0) {
			for (const subject of kinSubjectsOf(query)) if (!wantedSubjects.includes(subject)) wantedSubjects.push(subject);
			for (const attr of kinAttrs) if (!wantedAttrs.includes(attr)) wantedAttrs.push(attr);
		}
		if (wantedSubjects.length === 0 || wantedAttrs.length === 0) return [];
		const closures = nameClosure(renames, wantedSubjects);
		/*
		* Exact names only — no 「猎户项目」 also means 「猎户项目·缓存模块」.
		*
		* That expansion is tempting (it is one `LIKE` and it would surface more
		* rows) and it is wrong: the parent's attribute and the module's
		* attribute usually hold *different* values, so a question about the
		* project would be answered with the module's number as if it were the
		* project's. Isolation between nested subjects is the point of writing
		* the subject down at all, and a rename is the only place two names may
		* stand for one subject.
		*
		* The longest-match filter above is the other half of the same rule: when
		* the question names 「猎户项目·缓存模块」, the bare 「猎户项目」 it contains
		* is a prefix, not a second subject being asked about.
		*/
		const inSubjects = [...closures].filter((name) => subjects.has(name));
		if (inSubjects.length === 0) return [];
		const inAttrs = [...new Set(wantedAttrs)];
		const placeholders = (count) => new Array(count).fill("?").join(", ");
		return this.db.prepare(`
      SELECT * FROM facts
      WHERE identity_id = ? AND status IN ('active','disputed','superseded') AND isolated = 0
        AND subject IN (${placeholders(inSubjects.length)})
        AND attr IN (${placeholders(inAttrs.length)})
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(identityId, ...inSubjects, ...inAttrs, limit).map(factFrom);
	}
	/**
	* The value currently standing for one slot.
	*
	* `superseded` rows are excluded on purpose: they are the chain, not the
	* head of it, so a new value has to supersede the newest live one and not
	* the row that was already replaced.
	* @param identityId - whose facts.
	* @param subject - the slot's subject.
	* @param attr - the slot's attribute.
	* @returns the newest live fact for that pair, or undefined.
	*/
	slotHead(identityId: string, subject: string, attr: string) {
		if (subject.length === 0 || attr.length === 0) return;
		const row = this.db.prepare(`
      SELECT * FROM facts
      WHERE identity_id = ? AND subject = ? AND attr = ?
        AND status IN ('active','disputed') AND isolated = 0
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(identityId, subject, attr);
		return row === void 0 ? void 0 : factFrom(row);
	}
	/** All visible facts of an identity (active, disputed and pending deletion). */
	factsForIdentity(identityId: string, limit = 200) {
		return this.db.prepare(`
      SELECT * FROM facts WHERE identity_id = ? AND status IN ('active','disputed','pending_delete')
      ORDER BY updated_at DESC LIMIT ?
    `).all(identityId, limit).map(factFrom);
	}
	/** Pinned facts are always rendered, budget permitting. */
	pinnedFacts(identityId: string) {
		return this.db.prepare(`
      SELECT * FROM facts WHERE identity_id = ? AND pinned = 1 AND status = 'active' ORDER BY updated_at DESC
    `).all(identityId).map(factFrom);
	}
	/** Recently updated facts, for cold-start recall. */
	recentFacts(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT * FROM facts WHERE identity_id = ? AND status IN ('active','disputed')
      ORDER BY updated_at DESC LIMIT ?
    `).all(identityId, limit).map(factFrom);
	}
	/**
	* Plans still ahead of us, soonest deadline first.
	*
	* A plan with no deadline sinks to the bottom. It cannot be late, so it has
	* no claim on the plan zone over one that can — but it is still a plan, and
	* dropping it would lose "我打算换工作" the moment the user stops mentioning it.
	*/
	/**
	* 最近的未收尾计划，新的在前。
	*
	* 「那件事后来办成了吗」问的多半是最近提的事，而 `openPlans` 按到期日排——
	* 一个月前立的、期限还早的计划会排到几十条之后（`P17-CASE-017/d45` 的计划排到
	* 第 15 位，前 8 条全是「明天早起」这种），够不着。这里只换排序，不加筛选。
	* @param identityId - whose plans.
	* @param limit - how many.
	*/
	recentPlans(identityId: string, limit: number) {
		if (limit <= 0) return {
			user: [],
			unconfirmed: []
		};
		return this.planRows(
			(filter) => `SELECT * FROM facts WHERE identity_id = ? AND kind = 'plan' AND status = 'active'
      AND resolved_at IS NULL
      ${filter}
      ORDER BY created_at DESC, id DESC LIMIT ?`,
			[identityId],
			limit
		);
	}
	/**
	* D1-F2：两段式取计划行，**返回两个桶，不拼接**。
	*
	* `user` 是唯一能进「用户逾期」语义的桶：只有 `promisor` 明确为 `user` 的行
	* 才在里面。`unconfirmed` 是主体判不出来的行（坏 JSON、缺字段、非法值），
	* 只能中性展示。
	*
	* 上一版把两段拼成一个数组返回，调用方拿不到来源标记，只能一律当用户计划
	* 渲染——补位行于是被画成「已到期，还没有下文」并被追问。桶是那条路径的修复：
	* 追问与写库的入口只认 `user`。
	*
	* 两段用同一条 SQL，只有过滤片段不同，所以排序、时间窗、身份隔离没变。
	* @param sqlWithFilter - 接收过滤片段、返回 SQL 的函数。
	* @param params - 绑定参数（`LIMIT` 之前的部分）。
	* @param limit - 名额（只约束 `user`；`unconfirmed` 只吃剩下的空位）。
	* @returns `{ user, unconfirmed }`，两桶不相交。
	*/
	planRows(sqlWithFilter: (filter: string) => string, params: SQLOutputValue[], limit: number) {
		if (limit <= 0) return {
			user: [],
			unconfirmed: []
		};
		const user = this.db.prepare(sqlWithFilter(PLAN_PASS1)).all(...params, limit).map(factFrom);
		const unconfirmed = user.length >= limit ? [] : this.db.prepare(sqlWithFilter(PLAN_PASS2)).all(...params, limit - user.length).map(factFrom);
		return {
			user,
			unconfirmed
		};
	}
	openPlans(identityId: string, limit: number, now: number) {
		if (limit <= 0) return {
			user: [],
			unconfirmed: []
		};
		return this.planRows(
			(filter) => `SELECT * FROM facts WHERE identity_id = ? AND kind = 'plan' AND status = 'active'
      AND resolved_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
      ${filter}
      ORDER BY expires_at IS NULL, expires_at ASC, created_at DESC LIMIT ?`,
			[identityId, now],
			limit
		);
	}
	/**
	* Plans whose deadline passed without being superseded.
	*
	* `expired_at` is set by maintenance for any TTL'd fact, plan or not, so the
	* second arm catches a plan that was stamped before the deadline check ran.
	* Resolved plans are excluded: they already have an answer, and re-asking a
	* question the user has answered is worse than not asking at all.
	*/
	overduePlans(identityId: string, limit: number, now: number) {
		if (limit <= 0) return {
			user: [],
			unconfirmed: []
		};
		return this.planRows(
			(filter) => `SELECT * FROM facts WHERE identity_id = ? AND kind = 'plan' AND status = 'active'
      AND resolved_at IS NULL
      AND (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))
      ${filter}
      -- Least recently asked first: never-asked rows sort at 0 and lead, then
      -- the ones whose turn has waited longest. Ordering by
      -- deadline put the newest first and starved everything past the cut.
      ORDER BY COALESCE(nudged_at, 0) ASC, expires_at ASC LIMIT ?`,
			[identityId, now],
			limit
		);
	}
	/**
	* Stamp the moment the block asked whether an overdue plan happened.
	*
	* Unconditional: this is the anchor of the re-ask interval, not a latch that
	* records "we have asked at some point". `AND nudged_at IS NULL` made the
	* second ask impossible — the first stamp froze the clock forever.
	*/
	markPlanNudged(id: number, now: number) {
		this.db.prepare("UPDATE facts SET nudged_at = ? WHERE id = ?").run(now, id);
	}
	/** Record the answer to that question; the plan stops being a live plan. */
	resolvePlan(id: number, outcome, now: number) {
		this.db.prepare("UPDATE facts SET resolved_at = ?, outcome = ?, updated_at = ? WHERE id = ?").run(now, outcome, now, id);
	}
	/**
	* Facts whose deadline went by and that maintenance should stamp as expired.
	*
	* Resolved plans are excluded, and that is not a micro-optimisation. A plan
	* that already has an outcome is a closed record, not a stale claim: the
	* date on it is when it was due, not a promise still waiting. Stamping it
	* would hand it to `expiryFactor` in `scoreFact` and start halving it in
	* search every `expiryHalfLifeDays` — the verbatim line "他说要去看房" would
	* fade out of reach precisely because the thing was dealt with. Sooner or
	* later `factsDueForPurge` would then delete the only copy of the promise,
	* which is the one thing `resolve()` deliberately does not overwrite.
	*
	* Cancelled plans land here too: they are usually resolved days before the
	* date they were given, so without this predicate every cancelled plan gets
	* stamped expired on its original date and quietly starts rotting.
	*/
	expireDueFacts(now: number) {
		return this.db.prepare(`
      SELECT * FROM facts WHERE expires_at IS NOT NULL AND expires_at <= ? AND expired_at IS NULL
      AND resolved_at IS NULL
      AND status IN ('active','disputed')
    `).all(now).map(factFrom);
	}
	/** Record one access: raise stability instead of resetting the clock (Q23). */
	markAccessed(id: number, now: number, stability: number, accessCount: number) {
		this.db.prepare("UPDATE facts SET stability = ?, access_count = ?, last_access_at = ? WHERE id = ?").run(stability, accessCount, now, id);
	}
	/** Delete one fact row (only after its grace period). */
	purgeFact(id: number) {
		const before = this.getFact(id);
		this.db.prepare("DELETE FROM facts WHERE id = ?").run(id);
		this.db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(id, id);
		this.db.prepare("DELETE FROM event_facts WHERE fact_id = ?").run(id);
		return before !== void 0;
	}
	/** Hard-delete every fact of an identity (friend deletion, Q62). */
	deleteFactsForIdentity(identityId: string) {
		/*
		* One row at a time through `purgeFact`, not a bare `DELETE FROM facts`:
		* that form leaves `memory_edges` and `event_facts` pointing at ids that no
		* longer exist, and the next contradiction scan reads those ids back.
		*/
		const ids = this.db.prepare("SELECT id FROM facts WHERE identity_id = ?").all(identityId).map((row) => asNumber$1(row["id"]));
		for (const id of ids) this.purgeFact(id);
		return ids.length;
	}
	/**
	* Delete the per-identity layers that do not live in `facts`.
	*
	* Erasing an identity used to stop at L0 and facts. The event summaries — the
	* closest thing in the store to the original wording — plus preferences,
	* diary, impression and persona overlay stayed, and `memory_expand` could
	* still read them back. The store promised "erase" and kept half of it.
	* `event_facts` follows the events through `ON DELETE CASCADE`.
	* @returns row counts per layer.
	*/
	purgeIdentityLayers(identityId: string) {
		/*
		* `changes`, not `RETURNING id`: `impressions` is keyed by identity_id and
		* has no `id` column, so a shared RETURNING clause cannot cover all five.
		*/
		const wipe = (sql: string): number => Number(this.db.prepare(sql).run(identityId).changes);
		return {
			events: wipe("DELETE FROM events WHERE identity_id = ?"),
			preferences: wipe("DELETE FROM preferences WHERE identity_id = ?"),
			diary: wipe("DELETE FROM diary WHERE identity_id = ?"),
			impressions: wipe("DELETE FROM impressions WHERE identity_id = ?"),
			overlays: wipe("DELETE FROM persona_overlays WHERE identity_id = ?"),
			// v11：归档原文也必须走这条路，否则 memory_expand 读不到，
			// 但一份完整对话仍躺在 arc_event 里
			archive: this.purgeArchiveForIdentity(identityId)
		};
	}
	/** Facts past their deletion grace period. */
	factsDueForPurge(now: number) {
		return this.db.prepare(`
      SELECT id FROM facts WHERE status = 'pending_delete' AND updated_at <= ?
    `).all(now).map((row) => asNumber$1(row["id"]));
	}
	/** Count active facts of an identity. */
	countFacts(identityId: string) {
		return asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM facts WHERE identity_id = ? AND status IN ('active','disputed')").get(identityId)["n"]);
	}
	/** Insert one episode and its links. */
	insertEvent(event, factIds) {
		const createdAt = event.createdAt ?? Date.now();
		const aliases = aliasColumn(event.aliases ?? [], event.aliasLimit ?? 3);
		/*
		* `indexText`，不是原文（§126.1）。这一列和 `tokens` 用同一个分词口径：
		* `unicode61` 把一整串汉字当一个 token，原文进去之后「灯箱」这样的词根本
		* 匹配不到它——列是有了，索引里却只有整句。第一版就是这么写的，权重从
		* 0 扫到 2.0 排序一位都不动。
		*/
		const raw = this.l0TextRange(event.l0From, event.l0To, event.bodyLimit ?? 0);
		/*
		* 摘要自己已经带着原话的字面时，再补一遍只是把行拉长（§126.2）。
		* 判据用 `containment(摘要, 原话)`——同一把尺子，读写两侧口径一致。
		*/
		const lim = event.bodyLimit ?? 0;
		const cover = lim > 0 && raw.length > 0 ? containment(event.summary, raw) : 1;
		const gain = raw.length - String(event.summary ?? "").length;
		const worth = lim > 0 && raw.length > 0 && cover <= (event.bodyMaxCover ?? 1) && gain >= (event.bodyMinGain ?? 0);
		const body = worth ? indexText(raw) : "";
		const id = asNumber$1(this.db.prepare(`
      INSERT INTO events (
        identity_id, session_id, title, summary, tokens, domain, started_at, ended_at,
        turn_from, turn_to, salience, valence, arousal, l0_from, l0_to, created_at, aliases, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id
    `).get(event.identityId, event.sessionId, event.title, event.summary, indexText(`${event.title} ${event.summary} ${aliases}`), event.domain, event.startedAt, event.endedAt, event.turnFrom, event.turnTo, event.salience, event.valence, event.arousal, event.l0From, event.l0To, createdAt, aliases, body)["id"]);
		const link = this.db.prepare("INSERT OR IGNORE INTO event_facts (event_id, fact_id) VALUES (?, ?)");
		for (const factId of factIds) link.run(id, factId);
		return id;
	}
	/**
	* FTS search over episodes.
	*
	* `CROSS JOIN` 不是装饰：SQLite 会按统计信息自己挑驱动表，而 `events` 上有一条
	* `events_identity` 索引。库长到几千条事件之后，优化器就改成「先按 identity 扫
	* 全表、每行再跑一次 FTS 匹配」，也就是把虚拟表当内表嵌套了 N 次——1.3 万行的库上
	* 单条查询 1209 ms。写成 CROSS JOIN 把 FTS 钉成驱动表，同一条查询 3 ms。
	*
	* 结果集不变（同样的行、同样的 bm25、同样的顺序），变的只是求值顺序。
	* 这条路径在 2.2 的 M02 上是每轮取面都要走的，不修的话整卷重放要多花一小时。
	*/
	searchEvents(identityId: string, match: string, limit: number, bodyWeight = 0) {
		/*
		* 第 4 列是事件覆盖的原话（§126）。权重默认 0 时一切照旧：列是空的，
		* 空列贡献 0 个 token，`|D|` 与 `avgdl` 不变，分数与三列版逐位相同。
		* 这是 §123.5 那条坑的反面——那里靠「权重 0」当基线，行变长了却仍在算
		* 长度；这里长度真的没变。
		*
		* 但只加权会让**只有原话命中**的行挤进正式席位，把摘要命中的边缘行顶掉
		* （714 上 2 题、`P20-CASE-020` 的两个 fact 从「前 10 全覆盖」掉到 55%）。
		* 所以加权的同时把候选集切成两段：`{tokens title summary}` 命中的是
		* 原来的集合，只靠 body 进来的标 `bodyOnly`，由调用方压到后面。
		*/
		const scoped = bodyWeight > 0 ? `{tokens title summary} : (${match})` : match;
		const sql = `
      SELECT e.*, bm25(events_fts, 5.0, 1.0, 1.0, ?) AS bm25
      FROM events_fts CROSS JOIN events e
      WHERE events_fts MATCH ? AND e.id = events_fts.rowid AND e.identity_id = ? AND e.status = 'active'
      ORDER BY bm25 LIMIT ?
    `;
		let rows: Record<string, SQLOutputValue>[];
		try {
			rows = this.db.prepare(sql).all(bodyWeight, scoped, identityId, limit);
		} catch {
			rows = this.db.prepare(sql).all(bodyWeight, match, identityId, limit);
		}
		let core: Set<number> | null = null;
		if (scoped !== match) {
			try {
				core = new Set(this.db.prepare("SELECT rowid AS id FROM events_fts WHERE events_fts MATCH ?").all(scoped).map((row) => asNumber$1(row["id"])));
			} catch {
				core = null;
			}
		}
		return rows.map((row) => {
			const id = asNumber$1(row["id"]);
			return {
				...eventFrom(row),
				bm25: asNumber$1(row["bm25"]),
				bodyOnly: core !== null && !core.has(id)
			};
		});
	}
	/**
	* Raw turns matching a query, best first.
	*
	* This is the only read path that returns what was actually said rather than
	* what the extractor made of it. `bm25` weights the pre-tokenized bigrams and
	* the raw text equally, because they encode the same sentence at two
	* granularities — the bigrams are what a paraphrase matches, the text is
	* what a name or a number matches.
	*
	* Purged rows leave the index through the delete trigger, so a turn the user
	* asked to forget stops matching instead of coming back as a pointer to
	* nothing.
	*/
	searchL0(identityId: string, match: string, limit: number) {
		return this.db.prepare(`
      SELECT l.id, l.session_id, l.turn, l.role, l.text, l.created_at, bm25(l0_fts, 1.0, 1.0) AS bm25
      FROM l0_fts JOIN l0 l ON l.id = l0_fts.rowid
      WHERE l0_fts MATCH ? AND l.identity_id = ?
      ORDER BY bm25 LIMIT ?
    `).all(match, identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			sessionId: asString$1(row["session_id"]),
			turn: asNumber$1(row["turn"]),
			role: asString$1(row["role"]),
			text: asString$1(row["text"]),
			createdAt: asNumber$1(row["created_at"]),
			bm25: asNumber$1(row["bm25"])
		}));
	}
	/**
	* 问句里最**专指**的那个二元组，连同它命中的原话行（§63）。
	*
	* 「专指」用文档频率本身来量，不另建词表：同一个问句里，「灯箱」全卷出现 1 行、
	* 「上次」出现几十行，前者才是这个话题的名字。bm25 办不到这件事——它算的是
	* 一行和整个问句的匹配，不问某个词有多稀有。
	*
	* 只往回带 `cap` 行以内的词：超过就是常见词，拿它当话题锚点等于把整段历史
	* 拖进候选池；一行都没有就更不能用（问句用的说法库里不存在）。
	* @param identityId - whose turns to search.
	* @param query - the question.
	* @param cap - the largest document frequency still counted as a topic.
	* @returns `{term, rows}` for the rarest usable bigram, or `null`.
	*/
	topicAnchor(identityId: string, query: string, cap) {
		const terms = [...new Set(tokensOf(query))].filter((token) => !isThinToken(token) && !QUOTE_FRAME.test(token));
		const cue = topicPhrase(query);
		let best: { term: string; df: number; rank: number } | null = null;
		const consider = (term: string, rank: number) => {
			let df;
			try {
				/*
				* 「截到 cap + 1」这一步保留着，尽管现在拿到的是真频率：调用方比的
				* 是 `rows.length`（截断后的长度），两个都超过 cap 的词原来会**并列**
				* 而由 rank 决定胜负。改成真值就会变成「谁更常见谁输」——那是另一个
				* 判据，也会改掉锚点。这里只换读法，不换判据。
				*/
				df = Math.min(this.termDf(identityId, term), cap + 1);
			} catch {
				return;
			}
			if (df === 0 || df > cap) return;
			const one = { term, df, rank };
			if (best === null || df < best.df || df === best.df && rank > best.rank) best = one;
		};
		/*
		* 句法线索优先。「上次聊灯箱时」里 DF 最小的是「上次」和「灯箱」并列，两个都
		* 只出现一次——可只有后者是话题的名字。「聊/说/讲/编」后面那一段才是被谈的
		* 东西，这不是统计能分出来的，是这句话的句法。
		*/
		if (cue !== null) {
			const pieces = [...new Set(tokensOf(cue))].filter((token) => !isThinToken(token));
			for (let i = 0; i < pieces.length; i++) consider(pieces[i], pieces.length - i);
		}
		for (let i = 0; i < Math.min(24, terms.length); i++) consider(terms[i], -i);
		if (best === null) return null;
		/*
		* 只为赢家取一次行（v9）。原来是每个候选都取一遍——二十四个候选就是
		* 二十四次排序检索，而只有一个是结果。这一处和 `termDf` 是同一件事的两半：
		* 判据只要频率，正文只要那一条。
		*/
		try {
			return { term: best.term, rows: this.searchL0(identityId, `"${best.term}"`, cap + 1) };
		} catch {
			return null;
		}
	}
	/**
	* 最近几轮里，**真的在谈这件事**的原话（§77）。
	*
	* 这是 `topicAnchor` 的替代，不是补充。它解决的是同一件事的另一半：上面那条
	* 按「词有多稀有」挑锚点，可最稀有的二元组经常根本不是词——问句「我之前那个
	* 灯箱」里 DF 最小的是「我之」（「我之前」跨词切出来的碎片），它只出现 1 次，
	* 于是赢下比赛，带回来的那一轮与话题无关。实测 M01 上 39 道话题链题里，产品
	* 挑出的锚点是这样一串：「我之」「爸问」「式有」「底多」「有跟」「我老」「你帮」
	* —— 29 个锚点里 22 个是这种碎片。
	*
	* 判据换成一个不需要词表的问题：**这一轮和整句问句共享几个内容词**。真正在谈
	* 这件事的句子不会只碰上一个二元组，它会把问句里好几个内容词一起碰上；碎片则
	* 顶多撞上一个。门槛沿用事件合并那条 `SAME_EVENT_OVERLAP`（共享两个实词）。
	*
	* 返回**最新在先**：问「后来/进行到哪了」时，同一话题上最新的说法才是答案，
	* 最早那句只是这件事的开头——而开头恰恰是种子已经拿到手的那一句。
	* @param identityId - whose turns to search.
	* @param query - the question.
	* @param cap - 最多回几条。
	* @returns 原话行数组，最新在前。
	*/
	recentTopicTurns(identityId: string, query: string, cap) {
		const expr = compileLooseMatch(query, 24, true);
		if (expr === void 0) return [];
		const own = new Set(tokensOf(query).filter((token) => !isThinToken(token) && !QUOTE_FRAME.test(token)));
		if (own.size === 0) return [];
		let rows: Record<string, SQLOutputValue>[];
		try {
			rows = this.db.prepare(`
        SELECT l.id, l.session_id, l.turn, l.text, l.created_at
        FROM l0_fts JOIN l0 l ON l.id = l0_fts.rowid
        WHERE l0_fts MATCH ? AND l.identity_id = ? AND l.role = 'user'
        ORDER BY l.created_at DESC, l.id DESC LIMIT ?
      `).all(expr, identityId, TOPIC_RECENT_SCAN);
		} catch {
			return [];
		}
		const out = [];
		for (const row of rows) {
			if (out.length >= cap) break;
			const text = asString$1(row["text"]);
			if (sharedContent(own, new Set(tokensOf(text))) < SAME_EVENT_OVERLAP) continue;
			out.push({
				id: asNumber$1(row["id"]),
				sessionId: asString$1(row["session_id"]),
				turn: asNumber$1(row["turn"]),
				text,
				createdAt: asNumber$1(row["created_at"])
			});
		}
		return out;
	}
	/**
	* The `l0` id range covering one turn, so a hit can be pointed at with a ref
	* instead of an id that changes meaning every time the table is compacted.
	* @returns `null` when the turn has no rows left (purged mid-flight).
	*/
	turnSpan(identityId: string, sessionId: string, turn: number) {
		const row = this.db.prepare("SELECT MIN(id) AS \"from\", MAX(id) AS \"to\" FROM l0 WHERE identity_id = ? AND session_id = ? AND turn = ?").get(identityId, sessionId, turn);
		const from = asNullableNumber(row?.["from"]);
		const to = asNullableNumber(row?.["to"]);
		return from === null || to === null ? null : { from, to };
	}
	/**
	* 一轮对话的起止行、时间和字数，用来把命中扩成一小段。
	*
	* 一句话常常不是一件事的全部：用户说「想起来我爸」，下一轮才说「腰不好，
	* 久坐得垫个小枕头」，再下一轮说「不吃芹菜」。命中第一句时，后两句是同一个
	* 人在同一个话题上继续说，而它们与第一句的**词面交集是零**——任何按词重排
	* 的检索都够不着它们。能连着读到，靠的是对话本身的时间结构，不是词。
	* @param from - 起始轮号（含）。
	* @param to - 结束轮号（含）。
	* @returns 每轮的 `{ turn, from, to, at, chars }`，按轮号升序。
	*/
	turnMeta(identityId: string, sessionId: string, from, to) {
		return this.db.prepare(`
      SELECT turn, MIN(id) AS "from", MAX(id) AS "to", MIN(created_at) AS at, SUM(LENGTH(text)) AS chars
      FROM l0
      WHERE identity_id = ? AND session_id = ? AND turn BETWEEN ? AND ?
      GROUP BY turn ORDER BY turn
    `).all(identityId, sessionId, from, to).map((row) => ({
			turn: asNumber$1(row["turn"]),
			from: asNumber$1(row["from"]),
			to: asNumber$1(row["to"]),
			at: asNumber$1(row["at"]),
			chars: asNumber$1(row["chars"])
		}));
	}
	/**
	* 同一段对话里，某一轮之后还有哪些轮。
	*
	* 承诺的兑现不在提问的那个时刻，而在它之后——「我先还一件」是随口一句，
	* 与当初那句承诺零词面交集，bm25 永远排不上来。要接上它，只能按对话自身的
	* 顺序往后走，不经过检索。
	*
	* 只回用户说的轮：结果是他讲的，助手只是应了一声，而助手那句常把承诺原文
	* 复述一遍，占了名额却不多一个事实。
	* @param afterTurn - 只取轮号大于它的。
	* @param limit - 最多走多少行；一段长对话里翻到底没有意义。
	* @returns 每轮一行，按 `id` 升序。
	*/
	turnsAfter(identityId: string, sessionId: string, afterTurn: number, limit: number) {
		return this.db.prepare(`
      SELECT t.turn, t."from", t."to", t.at, l.text
      FROM (
        SELECT turn, MIN(id) AS "from", MAX(id) AS "to", MIN(created_at) AS at
        FROM l0
        WHERE identity_id = ? AND session_id = ? AND turn > ? AND role = 'user'
        GROUP BY turn ORDER BY turn LIMIT ?
      ) t JOIN l0 l ON l.id = t."from"
      ORDER BY t.turn
		`).all(identityId, sessionId, afterTurn, limit).map((row) => ({
			sessionId,
			turn: asNumber$1(row["turn"]),
			from: asNumber$1(row["from"]),
			to: asNumber$1(row["to"]),
			at: asNumber$1(row["at"]),
			createdAt: asNumber$1(row["at"]),
			text: asString$1(row["text"])
		}));
	}
	/**
	* 某一时刻之后，这个人在**任何**一段对话里说过的轮。
	*
	* `turnsAfter` 按 `session_id` 走，因为轮号只在会话内部有意义；可承诺经常
	* 跨会话兑现：今晚说「我欠你三件事」，下周换了一段对话才说「先还一件」。
	* 两段对话的轮号各自从 1 开始，接不上，而同一条时间轴上它们是连续的。
	*
	* 这里按 `created_at` 走。取 `MIN(id)` 作为这一轮的代表行，与 `turnsAfter`
	* 同一套（用户话在前，助手话在后）。
	* @param afterAt - 只取这个时刻之后的轮。
	* @param limit - 最多走多少轮。
	* @returns 每轮一行，按时间升序。
	*/
	turnsAfterAt(identityId: string, afterAt: number, limit: number) {
		return this.db.prepare(`
      SELECT t.session_id, t.turn, t."from", t."to", t.at, l.text
      FROM (
        SELECT session_id, turn, MIN(id) AS "from", MAX(id) AS "to", MIN(created_at) AS at
        FROM l0
        WHERE identity_id = ? AND created_at > ? AND role = 'user'
        GROUP BY session_id, turn ORDER BY at LIMIT ?
      ) t JOIN l0 l ON l.id = t."from"
      ORDER BY t.at
		`).all(identityId, afterAt, limit).map((row) => ({
			sessionId: asString$1(row["session_id"]),
			turn: asNumber$1(row["turn"]),
			from: asNumber$1(row["from"]),
			to: asNumber$1(row["to"]),
			at: asNumber$1(row["at"]),
			createdAt: asNumber$1(row["at"]),
			text: asString$1(row["text"])
		}));
	}
	/**
	* 同一段对话里，某一轮之前用户说过的那几轮。
	*
	* 抽取是一段一段做的，而「这一段在说谁」几乎总在上一段里定下来：先
	* 「我姐今天下午打电话了」，下一轮才「她30了，美式加双份奶」。片段切开之后
	* 前一句不在了，只按段内找锚，永远找不到。
	* @param beforeTurn - 只取轮号小于它的。
	* @param limit - 最多看多少轮，从最近往前。
	* @returns 每轮一行，最近的在前。
	*/
	userTurnsBefore(identityId: string, sessionId: string, beforeTurn: number, limit: number) {
		return this.db.prepare(`
      SELECT t.turn, t."from", t."to", t.at, l.text
      FROM (
        SELECT turn, MIN(id) AS "from", MAX(id) AS "to", MIN(created_at) AS at
        FROM l0
        WHERE identity_id = ? AND session_id = ? AND turn < ? AND role = 'user'
        GROUP BY turn ORDER BY turn DESC LIMIT ?
      ) t JOIN l0 l ON l.id = t."from"
      ORDER BY t.turn DESC
		`).all(identityId, sessionId, beforeTurn, limit).map((row) => ({
			turn: asNumber$1(row["turn"]),
			at: asNumber$1(row["at"]),
			text: asString$1(row["text"])
		}));
	}
	/** Recent episodes. */
	recentEvents(identityId, limit) {		return this.db.prepare(`
      SELECT * FROM events WHERE identity_id = ? AND status = 'active' ORDER BY ended_at DESC LIMIT ?
    `).all(identityId, limit).map(eventFrom);
	}
	/** Fact ids attached to one episode. */
	eventFactIds(eventId: number) {
		return this.db.prepare("SELECT fact_id FROM event_facts WHERE event_id = ?").all(eventId).map((row) => asNumber$1(row["fact_id"]));
	}
	/** Lengths of the most recent episodes, oldest first, for the dynamic bound. */
	recentEventLengths(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT (turn_to - turn_from + 1) AS turns FROM events WHERE identity_id = ?
      ORDER BY ended_at DESC LIMIT ?
    `).all(identityId, limit).reverse().map((row) => asNumber$1(row["turns"], 1));
	}
	/** The current self-narrative, if any. */
	currentNarrative() {
		const row = this.db.prepare("SELECT * FROM narrative WHERE archived = 0 ORDER BY version DESC LIMIT 1").get();
		return row === void 0 ? void 0 : narrativeFrom(row);
	}
	/** Store a new narrative version and keep only the latest `keep` archived snapshots. */
	insertNarrative(text: string, evidenceCount: number, now: number, keep = 3) {
		const version = asNumber$1(this.db.prepare("SELECT MAX(version) AS v FROM narrative").get()["v"]) + 1;
		this.db.prepare("UPDATE narrative SET archived = 1 WHERE archived = 0").run();
		this.db.prepare("INSERT INTO narrative (version, text, evidence_count, created_at, archived) VALUES (?, ?, ?, ?, 0)").run(version, text, evidenceCount, now);
		const stale = this.db.prepare("SELECT id FROM narrative WHERE archived = 1 ORDER BY version DESC LIMIT -1 OFFSET ?").all(keep);
		for (const row of stale) this.db.prepare("DELETE FROM narrative WHERE id = ?").run(asNumber$1(row["id"]));
		return this.currentNarrative();
	}
	/** The assistant's current impression of one partner. */
	getImpression(identityId: string) {
		const row = this.db.prepare("SELECT * FROM impressions WHERE identity_id = ?").get(identityId);
		if (row === void 0) return void 0;
		return {
			identityId,
			text: asString$1(row["text"]),
			confidence: asNumber$1(row["confidence"], .5),
			observations: asNumber$1(row["observations"], 1),
			updatedAt: asNumber$1(row["updated_at"])
		};
	}
	/** Insert or replace the impression of one partner. */
	upsertImpression(identityId: string, text: string, confidence: number, observations: number, now: number) {
		this.db.prepare(`
      INSERT INTO impressions (identity_id, text, confidence, observations, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(identity_id) DO UPDATE SET text = excluded.text, confidence = excluded.confidence,
        observations = excluded.observations, updated_at = excluded.updated_at
    `).run(identityId, text, confidence, observations, now);
	}
	/** Diary entries written on a given local day. */
	countDiaryOn(identityId: string, dayKey$1: string) {
		return asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM diary WHERE identity_id = ? AND day_key = ?").get(identityId, dayKey$1)["n"]);
	}
	/** Every diary entry this identity has, for the profile counter. */
	countDiary(identityId: string) {
		return asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM diary WHERE identity_id = ?").get(identityId)["n"]);
	}
	/** Add one diary entry. */
	addDiary(identityId: string, entry, dayKey$1: string, now: number) {
		return asNumber$1(this.db.prepare(`
      INSERT INTO diary (identity_id, entry, day_key, created_at) VALUES (?, ?, ?, ?) RETURNING id
    `).get(identityId, entry, dayKey$1, now)["id"]);
	}
	/** Recent diary entries for one identity. */
	recentDiary(identityId: string, limit: number) {
		return this.db.prepare("SELECT * FROM diary WHERE identity_id = ? ORDER BY created_at DESC LIMIT ?").all(identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			identityId,
			entry: asString$1(row["entry"]),
			dayKey: asString$1(row["day_key"]),
			createdAt: asNumber$1(row["created_at"])
		}));
	}
	/** One day's entries across identities, oldest first, with the name to print. */
	diaryOnDay(dayKey$1: string) {
		return this.db.prepare(`
      SELECT d.id, d.entry, d.created_at, COALESCE(i.name, d.identity_id) AS name
      FROM diary d LEFT JOIN identities i ON i.id = d.identity_id
      WHERE d.day_key = ? ORDER BY d.created_at ASC
    `).all(dayKey$1).map((row) => ({
			id: asNumber$1(row["id"]),
			entry: asString$1(row["entry"]),
			createdAt: asNumber$1(row["created_at"]),
			name: asString$1(row["name"])
		}));
	}
	/** The most recent days that actually have entries, newest first. */
	recentDiaryDays(limit: number) {
		return this.db.prepare("SELECT day_key FROM diary GROUP BY day_key ORDER BY day_key DESC LIMIT ?").all(limit).map((row) => asString$1(row["day_key"])).filter((key) => key.length > 0);
	}
	/** Statements stored in the isolated preference zone (Q44). */
	insertPreference(identityId: string, text: string, sourceL0, now: number) {
		return asNumber$1(this.db.prepare(`
      INSERT INTO preferences (identity_id, text, tokens, source_l0, created_at, active) VALUES (?, ?, ?, ?, ?, 1) RETURNING id
    `).get(identityId, text, indexText(text), sourceL0, now)["id"]);
	}
	/**
	* Search the preference zone for the current query.
	*
	* `created_at` is selected because `memory_search` prints a date in front of
	* every line, and a preference with a placeholder date would be the one row
	* class whose line lies. The recall path ignores the extra field.
	*/
	searchPreferences(identityId: string, match: string, limit: number) {
		return this.db.prepare(`
      SELECT p.id, p.text, p.created_at, bm25(preferences_fts, 5.0, 1.0) AS bm25
      FROM preferences_fts CROSS JOIN preferences p
      WHERE preferences_fts MATCH ? AND p.id = preferences_fts.rowid AND p.identity_id = ? AND p.active = 1
      ORDER BY bm25 LIMIT ?
    `).all(match, identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			text: asString$1(row["text"]),
			createdAt: asNumber$1(row["created_at"]),
			bm25: asNumber$1(row["bm25"])
		}));
	}
	/** One standing preference, including retired rows (callers decide what a retired row means). */
	getPreference(id: number) {
		const row = this.db.prepare("SELECT id, identity_id, text, active, created_at FROM preferences WHERE id = ?").get(id);
		if (row === void 0) return void 0;
		return {
			id: asNumber$1(row["id"]),
			identityId: asString$1(row["identity_id"]),
			text: asString$1(row["text"]),
			active: asBoolean(row["active"]),
			createdAt: asNumber$1(row["created_at"])
		};
	}
	/**
	* Retire a standing preference.
	*
	* Soft by default: the row stays (the user may change their mind, and the
	* audit trail is how we can say when a rule stopped applying), but `active = 0`
	* takes it out of the resident zone and out of every FTS read. Nothing wrote
	* this column before, which is why "以后别管我那条规矩了" had no effect at all.
	*/
	retirePreference(id: number) {
		this.db.prepare("UPDATE preferences SET active = 0 WHERE id = ?").run(id);
	}
	/** Delete a preference row outright; the FTS triggers keep the index in step. */
	purgePreference(id: number) {
		this.db.prepare("DELETE FROM preferences WHERE id = ?").run(id);
	}
	/**
	* The most recent standing preferences of an identity.
	*
	* Preferences had no resident path: they were only reachable through a
	* `preferences_fts MATCH` that ANDs every CJK bigram of the user's sentence,
	* so a long sentence almost never recalled one. "我不吃香菜" therefore
	* vanished whenever the current message did not share most of its bigrams.
	* Recent entries are now always offered to recall, the way pinned facts are.
	*/
	recentPreferences(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT id, text FROM preferences WHERE identity_id = ? AND active = 1
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			text: asString$1(row["text"])
		}));
	}
	/**
	* 带钟点的规矩行，给「现在这个点在生效哪条规矩」那一路用。
	*
	* 不能只翻最近的几行：这类规矩往往写在一开始（「我下午三点后就不喝了」是
	* 第 21 轮说的），而库里已经有几百行事实，`recentFacts(24)` 永远够不着它。
	* 所以按内容筛一次——`text LIKE '%点%'` 在这个规模上就是一次很小的扫描，
	* 而且只在 `retrieval.clockRules` 打开时才执行。
	* @param identityId - whose rules.
	* @param limit - how many rows to consider, newest first.
	*/
	clockRuleRows(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT id, text, kind FROM facts
      WHERE identity_id = ? AND status = 'active' AND kind IN ('preference','instruction')
        AND text LIKE '%点%'
      ORDER BY id DESC LIMIT ?
    `).all(identityId, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			text: asString$1(row["text"]),
			kind: asString$1(row["kind"])
		}));
	}
	/**
	* 今天该做的那件事：按日子找，且返回**原话**。
	*
	* 上一版（§99）扫的是 `facts`，量出来 76 题 **0 好 0 坏**。原因不在判据，在
	* 取数的那一侧：X4 的证据几乎都是原话（「科目二下周二考」「打算周一也就是月
	* 底那天下班去」），而派生层对这类句子有损——闲聊反倒被写成了待办。于是通道
	* 每次都能捞到「日期对、内容不是答案」的行。
	*
	* 三年前那句话在 `l0` 里躺着，一个字都没丢，缺的只是有人按日子去翻它。
	*
	* 判据（每一条都是被读数逼出来的，不是设计时想到的）：
	*
	*   ① **分句取最晚**。`resolveDue` 只取句子里第一个时间词，而第一个常常是
	*      陪衬：「周日营业厅没人，打算周一也就是月底那天下班去」整句解出周日
	*      （那天恰恰**不**去），「房东今天发消息说月底前得预存电费」解出今天。
	*   ② **只要单个日子**。窗口宽于一整天的一律不要：「月底前得交」解出来是
	*      「本月 1 号到月底」，`now` 落在里面只说明这个月没过完；「这周实在抽不
	*      出时间」同理会把每个带「这周」的闲话都在当天翻出来（§99.2 的假阳性）。
	*   ③ **说的那天必须早于它指的那天**。同一句话在说的当天不算到期——否则
	*      「今天去买了菜」会在当天冒出来。
	*
	* 三条合起来就是「这一行在讲一个将来的日子，而那个日子就是今天」。
	*
	* 先用 LIKE 粗筛再逐行解析：不带 周/号/月/明天 的句子 `resolveDue` 也解不出
	* 东西，粗筛不丢命中，但能把逐行正则压到几百行以内。
	*
	* @param identityId - whose rows.
	* @param at - 现在的时刻。
	* @param timeZone - the conversation's zone.
	* @param limit - 最多几条。
	* @returns 命中的原话行 `{ id, turn, sessionId, text, createdAt }`，越快说的越前。
	*/
	quotesOnDay(identityId: string, at: number, timeZone, limit: number, festive) {
		if (!Number.isFinite(at)) return [];
		const out = this.#dueReadOnly
			? this.#dueCandidatesReadOnly(identityId, at, timeZone, festive)
			: this.#dueCandidatesPersisted(identityId, at, timeZone, festive);
		out.sort((a, b) => {
			const leadA = a.dueFrom - startOfLocalDay(a.createdAt, timeZone);
			const leadB = b.dueFrom - startOfLocalDay(b.createdAt, timeZone);
			if (leadA !== leadB) return leadB - leadA;
			/*
			* 商量的句子沉到陈述句之后。这一层必须在 `DUE_INTENT` **前面**：
			* 「要不要」里含「要」、「是不是该」里含「该」，放到后面就是让商量句
			* 用 `DUE_INTENT` 给自己投票（§110）。
			*/
			const askA = DUE_ASK.test(a.text) ? 1 : 0;
			const askB = DUE_ASK.test(b.text) ? 1 : 0;
			if (askA !== askB) return askA - askB;
			const markA = DUE_INTENT.test(a.text) ? 0 : 1;
			const markB = DUE_INTENT.test(b.text) ? 0 : 1;
			if (markA !== markB) return markA - markB;
			return b.createdAt - a.createdAt;
		});
		return out.slice(0, limit);
	}
	/** 写路径：回填、推进游标、时区重算，然后查表。SQL 与语义一个字都没改。 */
	#dueCandidatesPersisted(identityId: string, at: number, timeZone, festive) {
		/*
		* 只看最近 120 天。再早的句子即使解出今天，也多半是「去年那个周二」——
		* 而 120 天足够覆盖「下个月15号前」这种最长的一次性承诺。
		*/
		const floor = at - 120 * 864e5;
		/*
		* 解析结果在**写侧**就算好了（见 `rememberDue`），这里只查表。剩下两种
		* 情况要回填，走同一条路：
		*
		*   ① 升级前写进库的行——`l0_due` 里没有它们；
		*   ② 时区变了——行里存的是当时那个时区，窗口可能整体错开。
		*
		* 回填按「扫到哪一行」推进，不按「匹配到哪一行」：LIKE 过滤掉的行永远
		* 不进结果，拿结果的最大 id 当游标就变成每轮重扫，越积越多。实测 M01 的
		* 第 30 题从 193 秒涨到 301 秒。游标记在 `meta` 里，跟库一起进快照，回退
		* 时自然回到那一刻；写侧每写一行也把游标推过去，所以新库从不走这一条。
		*/
		const scanKey = `due-scan:${identityId}`;
		const head = asNumber$1(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM l0 WHERE identity_id = ? AND role = 'user'").get(identityId)["id"]);
		const scanned = Number(this.getMeta(scanKey) ?? 0);
		if (head > scanned) {
			const fresh = this.db.prepare(DUE_FRESH_SQL).all(identityId, scanned, head);
			for (const row of fresh) {
				this.rememberDue(asNumber$1(row["id"]), {
					identityId,
					turn: asNumber$1(row["turn"]),
					sessionId: asString$1(row["session_id"]),
					role: "user",
					text: asString$1(row["text"]),
					createdAt: asNumber$1(row["created_at"]),
					timezone: asString$1(row["timezone"]) || timeZone
				});
			}
			this.setMeta(scanKey, String(head));
		}
		/*
		* 时区对不上的行重算一遍。条数上限 200 是为了别在异常数据上卡住：正常
		* 情况下这里是空集（写侧用的就是同一个时区），一次索引查询的成本。
		*/
		const stale = this.db.prepare(DUE_STALE_SQL).all(identityId, timeZone);
		for (const row of stale) {
			this.rememberDue(asNumber$1(row["l0_id"]), {
				identityId,
				turn: asNumber$1(row["turn"]),
				sessionId: asString$1(row["session_id"]),
				role: "user",
				text: asString$1(row["text"]),
				createdAt: asNumber$1(row["created_at"]),
				timezone: timeZone
			});
		}
		/*
		* 取窗口内的行。两种模式各读自己那一列：普通模式看 `due_from/due_to`，
		* 节日模式看 `fest_from/fest_to`。命中不了的那一列存的是 NULL，比较
		* 自然是假，所以不需要额外的开关列。
		*/
		const out = this.db.prepare(DUE_WINDOW_SQL(festive)).all(identityId, floor, at, at).map((row) => ({
			identityId,
			id: asNumber$1(row["id"]),
			turn: asNumber$1(row["turn"]),
			sessionId: asString$1(row["session_id"]),
			text: asString$1(row["text"]),
			createdAt: asNumber$1(row["created_at"]),
			dueFrom: asNumber$1(row["due_from"]),
			dueTo: asNumber$1(row["due_to"])
		}));
		return out;
	}
	/**
	* 只读路径：候选在内存里算出来，`l0_due` 与 `due-scan:*` 一个字节都不落。
	*
	* 三条 SQL 与写路径是同一份常量：`fresh` 找升级前没回填的行，`stale` 找
	* 时区对不上的缓存行，窗口查询照旧只读表。区别只有两处——算出来的行放进
	* 叠加层而不是写进库，游标只留在内存里。
	*
	* 合并规则与 `rememberDue` 的 upsert 一一对应：算不出窗口（两套都是 null）
	* 的行**不动旧缓存**，算得出来的行覆盖四个窗口列，`turn` / `session_id` /
	* `created_at` / `text` 仍取原行——`l0` 行只增不改，两边的值本来就相同。
	*
	* 预排序按 `l0_id ASC`：原排序器四个键全相等时才退到预排顺序，而无论
	* SQLite 走 `l0_due_created` 索引还是按 rowid 扫，同一 `created_at` 的行
	* 之间都是 `l0_id` 升序——所以只读与写路径的最终顺序一致，不依赖执行计划。
	*/
	#dueCandidatesReadOnly(identityId: string, at: number, timeZone, festive) {
		const floor = at - 120 * 864e5;
		const scanKey = `due-scan:${identityId}`;
		const head = asNumber$1(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM l0 WHERE identity_id = ? AND role = 'user'").get(identityId)["id"]);
		const scanned = Number(this.getMeta(scanKey) ?? 0);
		const entry = this.#dueOverlayFor(identityId, scanned, head, timeZone);
		/*
		* 时区重算只有**一份 200 条的预算**——写路径的 stale SQL 一次最多取 200 条，
		* 只读路径不能库里 200 条、叠加层再 200 条（异常数据下评测会比常态多重算
		* 一倍，两种模式的候选就分叉了）。
		*
		* 分配规则与写路径逐行对齐：写路径在同一轮里先把未回填行按原时区写进
		* `l0_due`（fresh 扫描），再按 `created_at, l0_id` 的顺序从整张表取前 200
		* 条 stale。所以只读路径不能「库里的先用、叠加层补剩余」——未回填行的时间
		* 戳比缓存行早时，它们本该排在预算内，写路径会重算它们并挤掉队尾的缓存
		* 行，只读路径却把它们留在原时区。这里把两批合成一份候选，按同一份钥匙
		* 排队再切 200：库里已有的按 SQL 顺序取出，叠加层里时区不符的行按 `l0_id`
		* 覆盖同名项（游标回退后的重扫区间，与 upsert 同义）。预算用完没轮到的行
		* 不动，照旧保留原缓存窗口——这与 `rememberDue` 对算不出窗口的行「不动
		* 旧缓存」是同一个语义。
		*/
		const overrides = new Map<number, DueOverlayRow>();
		const candidates = new Map<number, { id: number; createdAt: number; turn: number; sessionId: string; text: string }>();
		for (const row of this.db.prepare(DUE_STALE_SQL).all(identityId, timeZone)) {
			const id = asNumber$1(row["l0_id"]);
			candidates.set(id, {
				id,
				createdAt: asNumber$1(row["created_at"]),
				turn: asNumber$1(row["turn"]),
				sessionId: asString$1(row["session_id"]),
				text: asString$1(row["text"])
			});
		}
		for (const row of entry.rows.values()) {
			if (row.tz === timeZone) continue;
			candidates.set(row.id, { id: row.id, createdAt: row.createdAt, turn: row.turn, sessionId: row.sessionId, text: row.text });
		}
		const budget = [...candidates.values()].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id).slice(0, DUE_STALE_BUDGET);
		for (const row of budget) {
			const computed = this.#dueRowOf(row.id, row.turn, row.sessionId, row.createdAt, row.text, timeZone);
			if (computed !== null) overrides.set(computed.id, computed);
		}
		/* 表里已在窗口内的行，被叠加层覆盖的那些要按新窗口重判。 */
		const superseded = new Set<number>([...entry.rows.keys(), ...overrides.keys()]);
		const merged = new Map<number, { identityId: string; id: number; turn: number; sessionId: string; text: string; createdAt: number; dueFrom: number; dueTo: number }>();
		for (const row of this.db.prepare(DUE_WINDOW_SQL(festive)).all(identityId, floor, at, at).map((row) => ({
			identityId,
			id: asNumber$1(row["id"]),
			turn: asNumber$1(row["turn"]),
			sessionId: asString$1(row["session_id"]),
			text: asString$1(row["text"]),
			createdAt: asNumber$1(row["created_at"]),
			dueFrom: asNumber$1(row["due_from"]),
			dueTo: asNumber$1(row["due_to"])
		}))) if (!superseded.has(row.id)) merged.set(row.id, row);
		/* 叠加层这一侧：窗口判据与 SQL 的 WHERE 一条一条对应。 */
		const hits: DueOverlayRow[] = [];
		for (const row of [...overrides.values(), ...[...entry.rows.values()].filter((one) => !overrides.has(one.id))]) {
			const from = festive === true ? row.festFrom : row.dueFrom;
			const to = festive === true ? row.festTo : row.dueTo;
			if (from === null || to === null) continue;
			if (row.createdAt < floor || from > at || to < at) continue;
			hits.push(row);
		}
		/*
		* 原话被删掉的行不许再从叠加层里出来。库里的缓存行有触发器跟着删，这里
		* 只需要管内存里那一份；顺手把已经不存在的行从缓存里清掉。
		*/
		if (hits.length > 0) {
			const ids = hits.map((row) => row.id);
			const alive = new Set<number>(this.db.prepare(`SELECT id FROM l0 WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids).map((row) => asNumber$1(row["id"])));
			for (const row of hits) {
				if (!alive.has(row.id)) {
					entry.rows.delete(row.id);
					continue;
				}
				merged.set(row.id, {
					identityId,
					id: row.id,
					turn: row.turn,
					sessionId: row.sessionId,
					text: row.text,
					createdAt: row.createdAt,
					dueFrom: festive === true ? row.festFrom : row.dueFrom,
					dueTo: festive === true ? row.festTo : row.dueTo
				});
			}
		}
		return [...merged.values()].sort((a, b) => a.id - b.id);
	}
	/** 一行的两套窗口；算不出来返回 null（镜像 `rememberDue` 的提前 return）。 */
	#dueRowOf(id: number, turn: number, sessionId: string, said: number, text: string, tz: string): DueOverlayRow | null {
		if (typeof text !== "string" || !Number.isFinite(said)) return null;
		const { plain, festive } = dueWindowsOf(text, said, tz);
		if (plain === null && festive === null) return null;
		return {
			id,
			turn,
			sessionId,
			createdAt: said,
			text,
			tz,
			dueFrom: plain === null ? null : plain.from,
			dueTo: plain === null ? null : plain.to,
			festFrom: festive === null ? null : festive.from,
			festTo: festive === null ? null : festive.to
		};
	}
	/**
	* 取（并按需补算）某个身份的只读叠加层。
	*
	* `scanned` 变了、`tz` 变了、或者 `head` 倒退（行被删了）都重建；否则只对
	* `(entry.head, head]` 这段新增区间补算——同一 head 重复调用不会重扫。
	*/
	#dueOverlayFor(identityId: string, scanned: number, head: number, timeZone: string) {
		let entry = this.#dueOverlay.get(identityId);
		if (entry === void 0 || entry.scanned !== scanned || entry.tz !== timeZone || head < entry.head) {
			entry = { scanned, head: scanned, tz: timeZone, rows: new Map() };
			this.#dueOverlay.set(identityId, entry);
		}
		if (head > entry.head) {
			for (const row of this.db.prepare(DUE_FRESH_SQL).all(identityId, entry.head, head)) {
				const computed = this.#dueRowOf(asNumber$1(row["id"]), asNumber$1(row["turn"]), asString$1(row["session_id"]), asNumber$1(row["created_at"]), asString$1(row["text"]), asString$1(row["timezone"]) || timeZone);
				if (computed !== null) entry.rows.set(computed.id, computed);
			}
			entry.head = head;
		}
		return entry;
	}
	/**
	* Every standing instruction's text, for duplicate detection.
	*
	* Instructions live in their own table, so a duplicate check that only looks
	* at `facts` will re-add them on every import — the one row class that would
	* grow a copy per run.
	*
	* Retired rows are included on purpose. A source file cannot know that the
	* user later said「这条不用管了」, so filtering them out here would let any
	* import put a cancelled rule back into the resident zone — the same
	* resurrection `intakeRowRetired` blocks from the other side. Bringing a
	* retired rule back is `memory_write`'s job (the user saying it again), not
	* a side effect of importing a file.
	* @param identityId - whose instructions.
	* @returns the stored texts, retired ones included.
	*/
	preferenceTexts(identityId: string) {
		return this.db.prepare("SELECT text FROM preferences WHERE identity_id = ?").all(identityId).map((row) => asString$1(row["text"]));
	}
	/**
	* 界线台账：这个人划下的「别提这件事」，新的在前。
	*
	* 只要带 `source_l0` 的那些——界线必须能回到原话。这不是为了「留证据」，
	* 是因为一句话的边界常常在两句话里：「区级体育教师编制，冲刺期压力大得很。
	* 你莫主动问她成绩」。只留后一句，库里有的是禁令，没有**为什么**，模型就
	* 只能机械地不说话；而回原话时两半都在。
	*
	* 判据在 JS 里过一遍 `looksBoundary`，SQL 里没法规则匹配。先按时间取一批
	* 再筛：一个人的界线是十几条量级，取 40 条足够覆盖。
	* @param identityId - whose instructions.
	* @param limit - 返回条数上限。
	* @returns 命中的界线，新的在前。
	*/
	boundaryPreferences(identityId: string, limit: number) {
		return this.db.prepare(`
      SELECT id, text, source_l0, created_at FROM preferences
      WHERE identity_id = ? AND active = 1 AND source_l0 IS NOT NULL
      ORDER BY created_at DESC, id DESC LIMIT 40
    `).all(identityId).map((row) => ({
			id: asNumber$1(row["id"]),
			text: asString$1(row["text"]),
			sourceL0: asNumber$1(row["source_l0"]),
			createdAt: asNumber$1(row["created_at"])
		})).filter((row) => looksBoundary(row.text)).slice(0, limit);
	}
	/** Every persona zone, ordered by a stable presentation order. */
	personaZones() {
		return this.db.prepare("SELECT * FROM persona_zones ORDER BY zone ASC").all().map((row) => ({
			zone: asString$1(row["zone"]),
			text: asString$1(row["text"]),
			editableBy: asString$1(row["editable_by"], "both"),
			locked: asBoolean(row["locked"]),
			updatedAt: asNumber$1(row["updated_at"]),
			source: asString$1(row["source"])
		}));
	}
	/** One persona zone. */
	personaZone(zone) {
		return this.personaZones().find((candidate) => candidate.zone === zone);
	}
	/** Insert or replace a persona zone. */
	upsertPersonaZone(zone) {
		this.db.prepare(`
      INSERT INTO persona_zones (zone, text, editable_by, locked, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(zone) DO UPDATE SET text = excluded.text, editable_by = excluded.editable_by,
        locked = excluded.locked, updated_at = excluded.updated_at, source = excluded.source
    `).run(zone.zone, zone.text, zone.editableBy, zone.locked ? 1 : 0, zone.updatedAt, zone.source);
	}
	/** Set the lock flag of a zone. */
	setPersonaLock(zone, locked, now: number) {
		this.db.prepare("UPDATE persona_zones SET locked = ?, updated_at = ? WHERE zone = ?").run(locked ? 1 : 0, now, zone);
	}
	/** Overlays of one identity. */
	personaOverlays(identityId: string) {
		return this.db.prepare("SELECT * FROM persona_overlays WHERE identity_id = ?").all(identityId).map((row) => ({
			identityId,
			zone: asString$1(row["zone"]),
			text: asString$1(row["text"]),
			updatedAt: asNumber$1(row["updated_at"])
		}));
	}
	/** Insert or replace an overlay. */
	upsertPersonaOverlay(identityId: string, zone, text: string, now: number) {
		this.db.prepare(`
      INSERT INTO persona_overlays (identity_id, zone, text, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(identity_id, zone) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
    `).run(identityId, zone, text, now);
	}
	/** Record a persona change for auditability (Q13/Q16). */
	addPersonaHistory(zone, oldText, newText, source, actor, now: number) {
		this.db.prepare("INSERT INTO persona_history (zone, old_text, new_text, source, actor, at) VALUES (?, ?, ?, ?, ?, ?)").run(zone, oldText, newText, source, actor, now);
	}
	/** Persona change history, newest first. */
	personaHistory(limit = 50) {
		return this.db.prepare("SELECT * FROM persona_history ORDER BY at DESC LIMIT ?").all(limit).map((row) => ({
			id: asNumber$1(row["id"]),
			zone: asString$1(row["zone"]),
			oldText: asString$1(row["old_text"]),
			newText: asString$1(row["new_text"]),
			source: asString$1(row["source"]),
			actor: asString$1(row["actor"]),
			at: asNumber$1(row["at"])
		}));
	}
	/** Enqueue a self-claimed identity (Q61). */
	insertClaim(input) {
		return asNumber$1(this.db.prepare(`
      INSERT INTO identity_claims (claimant_session, claimant_identity, claimed_identity, display_name, platform, platform_user_id, evidence, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING id
    `).get(input.claimantSession, input.claimantIdentity, input.claimedIdentity, input.displayName, input.platform, input.platformUserId, input.evidence, input.now)["id"]);
	}
	/** Claims, newest first, optionally filtered by status. */
	claims(status?: string) {
		return (status === void 0 ? this.db.prepare("SELECT * FROM identity_claims ORDER BY created_at DESC").all() : this.db.prepare("SELECT * FROM identity_claims WHERE status = ? ORDER BY created_at DESC").all(status)).map((row) => ({
			id: asNumber$1(row["id"]),
			claimantSession: asString$1(row["claimant_session"]),
			claimantIdentity: asString$1(row["claimant_identity"]),
			claimedIdentity: typeof row["claimed_identity"] === "string" ? row["claimed_identity"] : null,
			displayName: asString$1(row["display_name"]),
			platform: typeof row["platform"] === "string" ? row["platform"] : null,
			platformUserId: typeof row["platform_user_id"] === "string" ? row["platform_user_id"] : null,
			evidence: asString$1(row["evidence"]),
			status: asString$1(row["status"], "pending"),
			createdAt: asNumber$1(row["created_at"]),
			reviewedAt: asNullableNumber(row["reviewed_at"]),
			reviewNote: typeof row["review_note"] === "string" ? row["review_note"] : null
		}));
	}
	/** The pending claim of one session, if any. */
	pendingClaimForSession(sessionId: string) {
		return this.claims("pending").find((claim) => claim.claimantSession === sessionId);
	}
	/** Apply the master's verdict to one claim. */
	reviewClaim(id: number, approved, note, now: number) {
		this.db.prepare("UPDATE identity_claims SET status = ?, reviewed_at = ?, review_note = ? WHERE id = ?").run(approved ? "approved" : "rejected", now, note, id);
	}
	/** Add a typed edge between two facts. */
	addEdge(fromId: number, toId: number, edgeType, now: number) {
		this.db.prepare("INSERT OR IGNORE INTO memory_edges (from_id, to_id, edge_type, created_at) VALUES (?, ?, ?, ?)").run(fromId, toId, edgeType, now);
	}
	/** Edges around one fact. */
	edgesFor(factId: number) {
		return this.db.prepare("SELECT * FROM memory_edges WHERE from_id = ? OR to_id = ?").all(factId, factId).map((row) => ({
			fromId: asNumber$1(row["from_id"]),
			toId: asNumber$1(row["to_id"]),
			edgeType: asString$1(row["edge_type"])
		}));
	}
	/** Enqueue a job; a duplicate dedupe key keeps the existing row. */
	enqueueJob(kind, payload, dedupeKey, now: number, nextAt = now) {
		try {
			return asNumber$1(this.db.prepare(`
        INSERT INTO jobs (kind, payload, status, attempts, next_at, created_at, updated_at, dedupe_key)
        VALUES (?, ?, 'pending', 0, ?, ?, ?, ?) RETURNING id
      `).get(kind, JSON.stringify(payload), nextAt, now, now, dedupeKey)["id"]);
		} catch {
			return;
		}
	}
	/** Jobs that are due. */
	dueJobs(now: number, limit = 20) {
		return this.db.prepare("SELECT * FROM jobs WHERE status = 'pending' AND next_at <= ? ORDER BY next_at ASC LIMIT ?").all(now, limit).map((row) => ({
			id: asNumber$1(row["id"]),
			kind: asString$1(row["kind"]),
			payload: parseJson(row["payload"], {}),
			status: asString$1(row["status"], "pending"),
			attempts: asNumber$1(row["attempts"]),
			lastError: typeof row["last_error"] === "string" ? row["last_error"] : null,
			nextAt: asNumber$1(row["next_at"]),
			createdAt: asNumber$1(row["created_at"]),
			updatedAt: asNumber$1(row["updated_at"]),
			dedupeKey: typeof row["dedupe_key"] === "string" ? row["dedupe_key"] : null
		}));
	}
	/** Update a job's status and schedule. */
	updateJob(id: number, patch, now: number) {
		const current = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
		if (current === void 0) return;
		this.db.prepare("UPDATE jobs SET status = ?, attempts = ?, last_error = ?, next_at = ?, updated_at = ? WHERE id = ?").run(patch.status ?? asString$1(current["status"], "pending"), patch.attempts ?? asNumber$1(current["attempts"]), patch.lastError === void 0 ? typeof current["last_error"] === "string" ? current["last_error"] : null : patch.lastError, patch.nextAt ?? asNumber$1(current["next_at"]), now, id);
	}
	/** Record a failure that will not be retried automatically; it stays visible in the dead-letter list. */
	deadLetter(kind, payload, error, now: number, dedupeKey: string | null = null) {
		try {
			this.db.prepare(`
        INSERT INTO jobs (kind, payload, status, attempts, last_error, next_at, created_at, updated_at, dedupe_key)
        VALUES (?, ?, 'dead', 0, ?, ?, ?, ?, ?)
      `).run(kind, JSON.stringify(payload), error, now, now, now, dedupeKey);
		} catch {}
	}
	/** Count dead-lettered jobs. */
	deadJobCount() {
		return asNumber$1(this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'dead'").get()["n"]);
	}
	/** Oldest dead job timestamp. */
	oldestDeadJobAt() {
		return asNullableNumber(this.db.prepare("SELECT MIN(created_at) AS t FROM jobs WHERE status = 'dead'").get()["t"]);
	}
	/** Append one audit record. */
	audit(actor, action, entity, entityId, detail, now: number) {
		this.db.prepare("INSERT INTO audit (at, actor, action, entity, entity_id, detail) VALUES (?, ?, ?, ?, ?, ?)").run(now, actor, action, entity, entityId, JSON.stringify(detail));
	}
	/** Recent audit records. */
	auditRecords(limit = 50) {
		return this.db.prepare("SELECT * FROM audit ORDER BY at DESC LIMIT ?").all(limit).map((row) => ({
			id: asNumber$1(row["id"]),
			at: asNumber$1(row["at"]),
			actor: asString$1(row["actor"]),
			action: asString$1(row["action"]),
			entity: asString$1(row["entity"]),
			entityId: typeof row["entity_id"] === "string" ? row["entity_id"] : null,
			detail: parseJson(row["detail"], {})
		}));
	}
	/** Count model calls made for an identity on a local day. */
	dailyCalls(identityId: string, day: string) {
		const row = this.db.prepare("SELECT calls FROM usage_daily WHERE identity_id = ? AND day = ?").get(identityId, day);
		return row === void 0 ? 0 : asNumber$1(row["calls"]);
	}
	/** Add one model call to the daily counter. */
	addUsage(identityId: string, day: string, calls: number, inputTokens: number, outputTokens: number) {
		this.db.prepare(`
      INSERT INTO usage_daily (identity_id, day, calls, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(identity_id, day) DO UPDATE SET calls = calls + excluded.calls,
        input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens
    `).run(identityId, day, calls, inputTokens, outputTokens);
	}
	/** Append a redacted trace: ids, scores and channels only, never memory text (Q51). */
	trace(entry: TraceEntry): void {
		this.db.prepare("INSERT INTO traces (at, session_id, operation, channel, detail, duration_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?)").run(entry.at, entry.sessionId, entry.operation, entry.channel, JSON.stringify(entry.detail), entry.durationMs, entry.error);
	}
	/** Delete traces older than the retention window (Q51: 14 days). */
	pruneTraces(before: number) {
		return this.db.prepare("DELETE FROM traces WHERE at < ? RETURNING id").all(before).length;
	}
	/** Recent traces for diagnostics. */
	traces(limit = 50) {
		return this.db.prepare("SELECT * FROM traces ORDER BY at DESC LIMIT ?").all(limit).map((row) => ({
			id: asNumber$1(row["id"]),
			at: asNumber$1(row["at"]),
			operation: asString$1(row["operation"]),
			channel: typeof row["channel"] === "string" ? row["channel"] : null,
			detail: parseJson(row["detail"], {}),
			durationMs: asNullableNumber(row["duration_ms"]),
			error: typeof row["error"] === "string" ? row["error"] : null
		}));
	}
};

