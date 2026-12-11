/** 打分 item 五族（#055）。字段集与各分支的权威来源是 retrieval.ts 的六个生产字面量
 *  （batch15 预检逐字段对账）：event 独有 valence/arousal（#062 的消费前提）；
 *  impression 的 id 是身份字符串（#056，其余四族是行号 number）；diary 的 meta.mood
 *  恒 undefined（diary 映射无此列，#058）；preference 的 meta.clock 仅钟点规矩项携带
 *  （#059——盘点原文说在 fact 分支，与代码不符，已纠偏）；status 除 fact 外恒 "active"。 */
interface FactItemMeta {
	pinned: boolean;
	kind: string;
	domain: string;
	ttl: string;
	expiresAt: number | null;
	dueFrom: number | null;
	duePrecision: string | null;
	source: string;
	confidence: number;
	unconfirmed: boolean;
	promisor: string | null;
}
interface EventItemMeta {
	domain: string;
	turnFrom: number;
	turnTo: number;
	l0From: number;
	l0To: number;
}
interface ImpressionItemMeta {
	confidence: number;
}
interface DiaryItemMeta {
	mood?: undefined;
	dayKey: string;
}
interface PreferenceItemMeta {
	resident: boolean;
	clock?: true;
	kind?: string;
}
type ScoredItem =
	| { kind: "fact"; id: number; text: string; similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; score: number; createdAt: number; salience: number; status: string; possiblyStale: boolean; meta: FactItemMeta }
	| { kind: "event"; id: number; text: string; similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; score: number; createdAt: number; salience: number; valence: number; arousal: number; status: "active"; possiblyStale: false; meta: EventItemMeta }
	| { kind: "impression"; id: string; text: string; similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; score: number; createdAt: number; salience: number; status: "active"; possiblyStale: false; meta: ImpressionItemMeta }
	| { kind: "diary"; id: number; text: string; similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; score: number; createdAt: number; salience: number; status: "active"; possiblyStale: false; meta: DiaryItemMeta }
	| { kind: "preference"; id: number; text: string; similarity: number; strength: number; emotion: number; layerPenalty: number; expiryFactor: number; conflictFactor: number; score: number; createdAt: number; salience: number; status: "active"; possiblyStale: false; meta: PreferenceItemMeta };
type FactItem = Extract<ScoredItem, { kind: "fact" }>;
type EventItem = Extract<ScoredItem, { kind: "event" }>;
/** `planItem` 的返回形状：渲染层 `planLine` 的入参。`pending` 是待确认的改期，
 *  `nudge` 是「现在该问一句」的开关；两者都不与 `overdue` 同义（见 planItem 注释）。 */
interface PlanItem {
	id: number;
	text: string;
	overdue: boolean;
	dueFrom: number | null;
	dueTo: number | null;
	duePrecision: string | null;
	phrase: string | null;
	pending: {
		from: number | null;
		to: number;
		precision: string | null;
		phrase: string | null;
		relation: "shift" | "refine";
	} | null;
	createdAt: number;
	salience: number;
	nudge: boolean;
}
const NEGATIONS = /(?:不|没|别|勿|未|\bnever\b|\bnot\b|\bno\b)/iu;
/*
* 含否定字、却不表否定的固定搭配。
*
* 这一层是**词形当语义**的补丁，不是什么精巧设计。`NEGATIONS` 按字面找否定字，于是
* 「菜不错」「差不多该交了」「忍不住笑了」「不好意思问」全被读成否定句。后果不是
* 「少报一次冲突」，而是**把一致的记忆标成「可能已过时」**：权重减半、块里印一句
* 「这两条说的不一样」、体检里矛盾数多一条。方向是反的——一条对的记忆被降级，而且
* 没有任何症状说明它被误判了。
*
* 语料测量（2.2 两人物合计 2,255,987 字）：否定字 56,667 处，其中这些搭配占 1,392 处
* （2.5%），最高频的是「不算」679、「差不多」224、「不好意思」117、「不错」100、
* 「忍不住」39、「没多久」25、「差点没」27、「不得了」4。抽样看过上下文，全是弱化
* 语气（「睡得不算晚」「改得差不多了」）或固定说法（「他不好意思推，也就吃了」），
* 没有一处是命题否定。
*
* 剥掉之后剩下的才是命题否定。代价是「我不好意思拒绝」会剥成「我拒绝」，可能漏掉
* 一次真冲突——这个方向可以接受，反向（把一致标成矛盾）不行，因为标错的代价落在
* 一条本来正确的记忆上，而漏标只是回到「两条并排、由模型自己判」的默认状态。
*/
const NEGATION_IDIOMS = /(?:不错|差不多|不得了|忍不住|不得不|不好意思|不由得|不禁|没多久|没过多久|差点没|不一会儿|不赖|甭说|不算|不久)/gu;
const NUMBER = /\d+/gu;
function hasNegation(text) {
	return NEGATIONS.test(text.replace(NEGATION_IDIOMS, ""));
}
function numbersOf(text) {
	return text.match(NUMBER) ?? [];
}
/**
* Lightweight staleness check used as the second half of Q66. A candidate is
* flagged only when it shares enough vocabulary with the current turn and the
* two disagree on a negation or on a number — cheap, deterministic, and
* explainable to the user.
* @param query - the current user turn.
* @param factText - a stored fact.
* @returns true when the fact might contradict what the user just said.
*/
function detectConflict(query, factText) {
	if (containment(factText, query) < .45) return false;
	const shared = tokenSet(factText);
	let common = 0;
	for (const token of tokenSet(query)) if (shared.has(token)) common++;
	if (common < 3) return false;
	if (hasNegation(factText) !== hasNegation(query)) return true;
	const factNumbers = numbersOf(factText);
	const queryNumbers = numbersOf(query);
	if (factNumbers.length > 0 && queryNumbers.length > 0) {
		const left = new Set(factNumbers);
		const right = new Set(queryNumbers);
		if (!(left.size === right.size && [...left].every((value) => right.has(value)))) return true;
	}
	return false;
}
/**
* Whether two statements disagree on a detail despite sharing most of their words.
*
* Only two signals are trusted, and both are mechanical: negation polarity and a
* differing number. A false positive here is cheap — the row gets a "possibly out
* of date" tag and loses a little weight — while a false negative is not: two
* contradicting memories sit in the store as equals and the block renders both.
* @param left - one statement.
* @param right - the other.
* @returns true when they disagree.
*/
function disagrees(left, right) {
	if (hasNegation(left) !== hasNegation(right)) return true;
	const a = numbersOf(left);
	const b = numbersOf(right);
	/* One side having no number at all is not evidence of a conflict. */
	if (a.length === 0 || b.length === 0) return false;
	const leftSet = new Set(a);
	const rightSet = new Set(b);
	if (leftSet.size !== rightSet.size) return true;
	for (const value of leftSet) if (!rightSet.has(value)) return true;
	return false;
}
/**
* Find stored facts that look like the same claim with a detail changed.
*
* Consolidation already asks the model to judge `contradicts`, and that is the
* only path that can catch a rewording. It has one failure mode worth patching:
* when the model does not notice, both rows stay `active`, nothing anywhere
* records that they disagree, and the memory block shows two contradicting
* sentences with equal authority.
*
* This scan is deliberately dumber than the model. It catches only the
* mechanical half — facts sharing most of their vocabulary while differing on a
* number or on negation — and it flags, never resolves. Guessing which of the
* two is true is exactly the judgement that has to stay with the model.
* @param store - the fact store.
* @param identityId - whose facts to scan.
* @param limit - how many pairs to flag in one pass.
* @returns the pairs, older row first.
*/
function scanContradictions(store, identityId, limit = 3) {
	if (limit <= 0) return [];
	const facts = store.recentFacts(identityId, 40).filter((fact) => fact.status === "active" && !fact.pinned);
	const found = [];
	const claimed = /* @__PURE__ */ new Set();
	for (let i = 0; i < facts.length && found.length < limit; i++) {
		if (claimed.has(facts[i].id)) continue;
		for (let j = i + 1; j < facts.length && found.length < limit; j++) {
			const a = facts[i];
			const b = facts[j];
			if (claimed.has(b.id)) continue;
			/* A preference and a fact are allowed to say different things. */
			if (a.kind !== b.kind) continue;
			/*
			* Above 1.0 is impossible, but the upper bound is the point: identical
			* text is a duplicate, and consolidation's merge already owns that.
			*/
			const overlap = jaccard(a.text, b.text);
			if (overlap < .45 || overlap >= 1) continue;
			if (!disagrees(a.text, b.text)) continue;
			const older = a.createdAt <= b.createdAt ? a : b;
			const newer = older === a ? b : a;
			claimed.add(older.id);
			claimed.add(newer.id);
			found.push({
				older,
				newer,
				overlap
			});
			break;
		}
	}
	return found;
}
function normalize(raw, top) {
	if (!(top > 0)) return 0;
	return Math.max(0, Math.min(1, raw / top));
}
function scoreFact(fact, similarity, config, now, possiblyStale): FactItem {
	const decay = strength({
		base: fact.base,
		stability: fact.stability,
		ageDays: ageDays(now, Math.max(fact.updatedAt, fact.lastAccessAt)),
		d: config.decay.d
	});
	const emotion = config.emotion.l1Weight * fact.salience * config.emotion.boost;
	const layerPenalty = -config.retrieval.layerPenalty.fact;
	const expiry = fact.expiredAt === null ? 1 : expiryFactor(ageDays(now, fact.expiredAt), config.decay.expiryHalfLifeDays, config.decay.floor);
	/*
	* A row the store itself flagged as disputed is as suspect as one that looks
	* stale against the current turn. The reason differs, the remedy does not.
	*/
	const conflict = possiblyStale || fact.status === "disputed" ? config.retrieval.conflictPenalty : 1;
	const pinnedBoost = fact.pinned ? 1.1 : 1;
	const score = finalScore({
		similarity,
		strength: decay,
		emotion,
		layerPenalty,
		expiryFactor: expiry,
		conflictFactor: conflict,
		floor: config.decay.floor
	}) * fact.weight * pinnedBoost;
	return {
		kind: "fact",
		id: fact.id,
		text: fact.text,
		similarity,
		strength: decay,
		emotion,
		layerPenalty,
		expiryFactor: expiry,
		conflictFactor: conflict,
		score,
		createdAt: fact.createdAt,
		salience: fact.salience,
		status: fact.status,
		possiblyStale,
		meta: {
			pinned: fact.pinned,
			kind: fact.kind,
			domain: fact.domain,
			ttl: fact.ttl,
			expiresAt: fact.expiresAt,
			dueFrom: fact.dueFrom,
			duePrecision: typeof fact.evidence?.["duePrecision"] === "string" ? fact.evidence["duePrecision"] : null,
			source: fact.source,
			confidence: fact.confidence,
			unconfirmed: fact.source !== "manual" && fact.confidence < config.retrieval.unconfirmedBelow,
			/*
			* D1-F3-R1：把主体带进渲染层。
			*
			* `earlyPreferences` 在几十行之外决定「这条印在偏好区还是事实区」，
			* 而它只能看见 `meta`。判据不在这一层带过来，那一层就只能看 `kind`
			* 猜——而 `kind` 是抽取器填的。
			*/
			promisor: typeof fact.evidence?.["promisor"] === "string" ? fact.evidence["promisor"] : null
		}
	};
}
/**
* One plan as it enters the memory block.
*
* `overdue` is not the same thing as expired. An expired fact is one whose TTL
* ran out and whose content is now suspect; an overdue plan is a promise whose
* date passed while the user never mentioned it again. The useful move is not
* to drop it — it is to say out loud that it was never confirmed either way, so
* the model can ask instead of assuming.
* @param fact - the plan row.
* @param overdue - whether its deadline already passed.
* @returns the plan in block-ready shape.
*/
function planItem(fact: FactRow, overdue: boolean, now: number, nudgeGapMs: number): PlanItem {
	/*
	* Normalise once. `evidence["pendingDue"]` is `undefined` when absent, not
	* `null`, so testing the raw value with `=== null` reads every plan without
	* a proposal as "has one" — which silently turned off every ask.
	*/
	const raw = fact.evidence?.["pendingDue"];
	/* `evidence` 是 `Record<string, unknown>`，`typeof === "object"` 只收窄到 `object`；
	 * 用 `in` 收窄成带该键的对象后再读，语义与原 `typeof raw["to"] === "number"` 一致。 */
	const pending: PlanItem["pending"] = raw !== null && typeof raw === "object" && "to" in raw && typeof raw.to === "number" ? {
		from: "from" in raw && typeof raw.from === "number" ? raw.from : null,
		to: raw.to,
		precision: "precision" in raw && typeof raw.precision === "string" ? raw.precision : null,
		phrase: "phrase" in raw && typeof raw.phrase === "string" ? raw.phrase : null,
		relation: "relation" in raw && raw.relation === "shift" ? "shift" : "refine"
	} : null;
	const nudgedAt = fact.nudgedAt ?? null;
	return {
		id: fact.id,
		text: fact.text,
		overdue,
		dueFrom: fact.dueFrom ?? null,
		dueTo: fact.expiresAt ?? fact.expiredAt ?? null,
		duePrecision: typeof fact.evidence?.["duePrecision"] === "string" ? fact.evidence["duePrecision"] : null,
		phrase: typeof fact.evidence?.["ttlPhrase"] === "string" ? fact.evidence["ttlPhrase"] : null,
		pending,
		createdAt: fact.createdAt,
		salience: fact.salience,
		/*
		* What ends the question is an answer, not an attempt. The plan stays
		* askable for as long as `resolved_at` is null — `overduePlans` already
		* filters the answered ones out — and `nudgedAt` only bounds how often
		* the block asks. A promise nobody answered has not become a smaller
		* promise, so it is asked again once the gap has passed.
		*
		* A pending time change silences it. The user said a new date for this
		* plan a turn ago, so "did it happen?" is the wrong question — and the
		* line would otherwise carry two asks at once: `memory_settle(id)` and
		* `memory_resolve(id)`, about the same plan, with no way to tell which
		* one to answer first.
		*/
		nudge: overdue && pending === null && (nudgedAt === null || (nudgeGapMs > 0 && now - nudgedAt >= nudgeGapMs))
	};
}
/* ── 钟点规矩：「下午三点后就不喝了」 ──────────────────────────────── */

/** 中文数字（含「十二」「二十三」）。不认识就返回 null，宁可不认。 */
const CN_DIGITS: Record<string, number> = {
	"零": 0,
	"一": 1,
	"二": 2,
	"两": 2,
	"三": 3,
	"四": 4,
	"五": 5,
	"六": 6,
	"七": 7,
	"八": 8,
	"九": 9
};
function clockNumber(text) {
	if (/^\d{1,2}$/u.test(text)) return Number(text);
	if (text === "十") return 10;
	const ten = text.indexOf("十");
	if (ten === -1) return CN_DIGITS[text] ?? null;
	const high = ten === 0 ? 1 : CN_DIGITS[text[0]] ?? null;
	const low = ten === text.length - 1 ? 0 : CN_DIGITS[text[ten + 1]] ?? null;
	if (high === null || low === null) return null;
	return high * 10 + low;
}
/** 一天里的第几分钟；「下午三点」= 15:00，「凌晨三点」= 03:00。 */
function clockMinute(modifier, numberText, half) {
	const hour = clockNumber(numberText);
	if (hour === null || hour > 24) return null;
	const shift = modifier === void 0 || /(上午|早上|早晨|清晨|凌晨|半夜|深夜)/u.test(modifier) ? 0 : /(中午)/u.test(modifier) ? hour < 6 ? 12 : 0 : hour < 12 ? 12 : 0;
	const minute = hour * 60 + shift * 60 + (half ? 30 : 0);
	return minute >= 0 && minute <= 24 * 60 ? minute : null;
}
/**
* 一句原话里所有「几点」的位置。
*
* 只认「[时段] + 数字 + 点」这一种形状，且要求数字是中文数或 1–2 位阿拉伯数。
* 「两点多」「差十分三点」这类模糊说法解不出确定时刻，直接不认——把「两点多」
* 当成 02:00 会造出一条假的规矩，比没认出来糟得多。
* @param text - a stored sentence.
* @returns 每处钟点的起止位置与分钟数，按出现顺序。
*/
const CLOCK_POINT = /(上午|早上|早晨|清晨|凌晨|中午|下午|傍晚|晚上|夜里|夜间|半夜|深夜)?([0-9]{1,2}|[零一二三四五六七八九十两]{1,3})点(半)?/gu;
function clockPointsIn(text) {
	const out = [];
	for (const match of String(text).matchAll(CLOCK_POINT)) {
		/*
		* 「不加班到十点后」里的「十点后」不是一条从十点起生效的规矩，它是那句
		* 话的**上限**（尽量别干到那么晚）。判据只看一个字：钟点前面紧跟「到/至」
		* 时，它是区间的末点，不是边界。实测这一条 FP 会占掉唯一的追加名额，把
		* 真正那条「三点后就不喝了」挤掉。
		*/
		const before = match.index > 0 ? String(text)[match.index - 1] : "";
		if (before === "到" || before === "至") continue;
		const minute = clockMinute(match[1], match[2], match[3] === "半");
		if (minute === null) continue;
		out.push({
			start: match.index,
			end: match.index + match[0].length,
			minute
		});
	}
	return out;
}
/**
* 这条规矩现在在不在生效区间里。
*
* 三种形状，都是原话里真的会出现的：
*   · 「下午三点后就不喝了」——过了那条线就开始生效，一直到当天结束；
*   · 「22 点到 6 点叫小夏」——区间里生效，跨零点也算（末点小于起点就是跨夜）；
*   · 「中午十二点以前别敲门」——以前生效。
*
* 只回一条注记，不回布尔：模型要读的是「现在几点、已经过了哪条线」，不是再次
* 拿一个 true 去猜。注记里带原话的那一段，是为了让它能把规矩和时刻对上。
* @param text - a stored sentence.
* @param now - the clock, in epoch ms.
* @param timeZone - the session's time zone.
* @returns 生效时返回一句注记，否则 null。
*/
function clockNoteOf(text, now, timeZone) {
	const parts = localParts(now, timeZone);
	const at = parts.hour * 60 + parts.minute;
	const clock = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
	const points = clockPointsIn(text);
	for (let index = 0; index < points.length; index++) {
		const point = points[index];
		const tail = String(text).slice(point.end, point.end + 4);
		const next = points[index + 1];
		// 「X 点到 Y 点」：两点相邻，中间只有 到/至/—/~ 这类连接词。
		if (next !== void 0 && /^(?:到|至|—|–|-|~|～)/u.test(tail) && next.start - point.end <= 2) {
			const from = point.minute;
			const to = next.minute;
			const inside = from <= to ? at >= from && at < to : at >= from || at < to;
			if (inside) return `现在 ${clock}，正在「${String(text).slice(point.start, next.end)}」里`;
			continue;
		}
		if (/^(?:以后|之后|过后|后)/u.test(tail)) {
			if (at >= point.minute) return `现在 ${clock}，已经过了「${String(text).slice(point.start, point.end)}后」这条线`;
			continue;
		}
		if (/^(?:以前|之前|前)/u.test(tail)) {
			if (at < point.minute) return `现在 ${clock}，还没到「${String(text).slice(point.start, point.end)}」`;
		}
	}
	return null;
}
/**
* 「那件事后来办成了吗」——从**计划那一行**往后找结局。
*
* 话题链的锚点取的是问句的词（`recentTopicTurns`），可这一类问句的动词是抽象的：
* 「搬家」「改口」「办成」。用户当初说的是「我打算七月四号搬，去红谷滩翠苑路
* 那边看一室一厅」，后来那句是「今天搬好了，红谷滩翠苑路一室一厅，通勤短了」。
* 问句与这两句零共享，链条两头都够不着——而**计划行本身**带着话题词（红谷滩、
* 翠苑路、一室一厅），它就是现成的锚点。
*
* 所以这里换锚点：不问「问句在说哪件事」，只问「库里有没有一条过期未收尾的
* 计划，它之后有没有一句像结局的话」。判据用现成的那三条——共享两个实词
* （`SAME_EVENT_OVERLAP`）、完成态（`DONE_MARK`）、不相隔太久（`CHAIN_WINDOW`）。
*
* 只在问句问进度时才调（`PROGRESS_INTENT`），且只往追加档里放（`tailRows`），
* 不占任何已有指针的名额。
* @param store - the fact store.
* @param identityId - whose plans.
* @param now - the clock.
* @returns 最晚的那句结局，找不到时 null。
*/
function planOutcomesOf(store: InstanceType<typeof MemoryStore>, identityId: string, now: number, cap = 2) {
	/*
	* 未收尾的计划都算，不只是过期的。
	*
	* 「后来办成了吗」问的是**结果**，不是**期限**：`P17-CASE-017/d15` 里计划写的是
	* 七月四号搬，用户六月八号就搬好了——先办成、后到期。只看 `overduePlans` 时
	* 这一条永远进不来。两条合起来，过期的排前面。
	*/
	let plans: FactRow[] = [];
	try {
		const seen = /* @__PURE__ */ new Set();
		/*
		* 只取 `user` 桶。主体未确认的行不能进这里：这条链会把计划的词面拿去
		* 扫后续轮次，找到「办成了」就当成结局——对一条判不出归属的记录，
		* 那等于替它认了一个结果，和追问是同一个错误。
		*/
		for (const bucket of [store.overduePlans(identityId, 2, now), store.openPlans(identityId, 3, now), store.recentPlans(identityId, 6)]) {
			for (const plan of bucket.user) {
				if (seen.has(plan.id)) continue;
				seen.add(plan.id);
				plans.push(plan);
			}
		}
	} catch {
		return [];
	}
	const found: { sessionId: string; turn: number; from: number; to: number; at: number; createdAt: number; text: string }[] = [];
	const taken = /* @__PURE__ */ new Set();
	for (const plan of plans) {
		if (found.length >= cap) break;
		const own = new Set(tokensOf(String(plan.text ?? "")).filter(solidToken));
		if (own.size === 0) continue;
		let rows: { sessionId: string; turn: number; from: number; to: number; at: number; createdAt: number; text: string }[] = [];
		try {
			rows = store.turnsAfterAt(identityId, plan.createdAt, CHAIN_SCAN);
		} catch {
			return found;
		}
		let best: { sessionId: string; turn: number; from: number; to: number; at: number; createdAt: number; text: string } | null = null;
		for (const row of rows) {
			if (row.at - plan.createdAt > CHAIN_WINDOW) break;
			const text = String(row.text ?? "");
			if (text.length > SETTLE_MAX_CHARS) continue;
			if (!DONE_MARK.test(text) || UNDONE_MARK.test(text)) continue;
			let shared = 0;
			for (const token of new Set(tokensOf(text))) {
				if (!own.has(token)) continue;
				shared += 1;
				if (shared >= SAME_EVENT_OVERLAP) break;
			}
			if (shared < SAME_EVENT_OVERLAP) continue;
			if (best === null || row.at > best.at) best = row;
		}
		if (best !== null && !taken.has(`${best.sessionId}:${best.turn}`)) {
			taken.add(`${best.sessionId}:${best.turn}`);
			found.push(best);
		}
	}
	return found;
}
/**
* Execute one recall.
* @param input - query, identity, clock, store and the session's time zone.
*   `readOnly` 只关掉读路径上的那一次落盘（`facts.nudged_at`）；筛选、排序与渲染
*   一律照旧，所以只读与常态渲染出来的块逐字相同。
* @returns the fused result, including the cold-start flag.
*/
function recall(input) {
	const { store, config, now, query, identityId, sessionId, timeZone, readOnly } = input;
	let degraded = false;
	const match = compileMatch(query);
	/*
	* The strict pass ANDs every bigram; a sentence usually carries a few bigrams
	* the stored text never had, so it returns nothing even when the memory is
	* obviously on topic. This second expression is only built and only queried
	* when the strict pass comes back thin.
	*/
	const looseExpr = config.retrieval.relaxMatch ? compileLooseMatch(query) : void 0;
	const relaxPenalty = config.retrieval.relaxPenalty;
	const relaxOverlap = config.retrieval.relaxMinOverlap;
	let relaxedFacts = 0;
	let relaxedEvents = 0;
	const factHits: { fact: FactRow; raw: number; viaFts: boolean; relaxed: boolean }[] = [];
	const seenFacts = /* @__PURE__ */ new Set();
	const pushFact = (fact, raw, viaFts, relaxed = false) => {
		if (seenFacts.has(fact.id)) return;
		seenFacts.add(fact.id);
		factHits.push({
			fact,
			raw,
			viaFts,
			relaxed
		});
	};
	let strictFacts = 0;
	try {
		for (const fact of store.pinnedFacts(identityId)) pushFact(fact, 1, false);
		if (match !== void 0) {
			for (const hit of store.searchFacts(identityId, match, 30)) {
				if (!seenFacts.has(hit.id)) strictFacts++;
				pushFact(hit, Math.max(.001, -hit.bm25), true);
			}
			if (looseExpr !== void 0 && strictFacts < config.retrieval.relaxBelow) for (const hit of store.searchFacts(identityId, looseExpr, 12)) {
				if (seenFacts.has(hit.id)) continue;
				/*
				* One shared bigram matches almost any Chinese sentence, so the
				* guard asks for a quarter of the query's bigrams. It counts the
				* aliases as part of the row: 「我没敢告诉爸妈」 shares only 告诉/爸妈
				* with 「用户辞职后一直没跟家里说」, but the whole phrase with the
				* alias the model wrote for it. Without aliases in the guard the
				* strict pass is the only thing aliases can help, and a strict
				* pass needs *every* bigram — which a spoken sentence never has.
				*/
				if (containment(query, rowText(hit)) < relaxOverlap && !aliasHit(query, hit.aliases) && !overlapHit(store, identityId, query, hit)) continue;
				pushFact(hit, Math.max(.001, -hit.bm25), true, true);
				relaxedFacts++;
			}
			for (const hit of store.recentFacts(identityId, 8)) pushFact(hit, .45, false);
		} else for (const fact of store.recentFacts(identityId, 10)) pushFact(fact, .6, false);
	} catch {
		degraded = true;
	}
	/*
	* Third channel: the slot the question names.
	*
	* It runs unconditionally, not as a fallback, because the queries it serves
	* are exactly the ones where FTS is not thin but *wrong*: asked to list a
	* chain, the lexical pass returns the segments that share the question's
	* words — usually the newest one and some unrelated ones — and the older
	* links, whose wording differs precisely because the value changed, stay
	* out. Waiting for an empty strict pass would never reach them.
	*
	* It costs one indexed SELECT and fires only when the query contains both a
	* known subject and a known attribute, so a question that names nothing
	* pays nothing.
	*/
	try {
		if (config.retrieval.slotMax > 0) for (const fact of store.slotFacts(identityId, query, config.retrieval.slotMax)) pushFact(fact, config.retrieval.slotSimilarity, false);
	} catch {
		degraded = true;
	}
	const eventHits: { event: EventRow; raw: number; viaFts: boolean; relaxed: boolean }[] = [];
	const seenEvents = /* @__PURE__ */ new Set();
	let strictEvents = 0;
	const pushEvent = (event, raw, viaFts, relaxed = false) => {
		if (seenEvents.has(event.id)) return;
		seenEvents.add(event.id);
		eventHits.push({
			event,
			raw,
			viaFts,
			relaxed
		});
	};
	try {
		if (match !== void 0) for (const hit of store.searchEvents(identityId, match, 8, config.retrieval.eventBodyWeight)) {
			if (!seenEvents.has(hit.id)) strictEvents++;
			pushEvent(hit, Math.max(.001, -hit.bm25), true);
		}
		/*
		* Events only relax when the strict pass found nothing at all: each one
		* costs a long line in the prompt, and a wrong block is worse than a
		* slightly stale one.
		*/
		if (looseExpr !== void 0 && strictEvents === 0) for (const hit of store.searchEvents(identityId, looseExpr, 6, config.retrieval.eventBodyWeight)) {
			if (seenEvents.has(hit.id)) continue;
			if (containment(query, `${eventText(hit)} ${hit.aliases}`) < relaxOverlap) continue;
			pushEvent(hit, Math.max(.001, -hit.bm25), true, true);
			relaxedEvents++;
		}
		if (eventHits.length === 0) for (const event of store.recentEvents(identityId, 3)) pushEvent(event, .5, false);
	} catch {
		degraded = true;
	}
	const topFactRaw = factHits.filter((hit) => hit.viaFts).reduce((best, hit) => Math.max(best, hit.raw), 0);
	const topEventRaw = eventHits.filter((hit) => hit.viaFts).reduce((best, hit) => Math.max(best, hit.raw), 0);

	const facts: FactItem[] = [];
	for (const { fact, raw, viaFts, relaxed } of factHits) {
		const base = viaFts ? normalize(raw, topFactRaw) * (relaxed ? relaxPenalty : 1) : raw;
		const scored = scoreFact(fact, fact.pinned ? Math.max(base, .45) : base, config, now, match !== void 0 && detectConflict(query, fact.text));
		if (scored.score >= config.retrieval.minScore || fact.pinned) facts.push(scored);
	}
	facts.sort((a, b) => b.score - a.score);
	const events: EventItem[] = [];
	for (const { event, raw, viaFts, relaxed } of eventHits) {
		const similarity = viaFts ? normalize(raw, topEventRaw) * (relaxed ? relaxPenalty : 1) : raw;
		const decay = strength({
			base: baseFromSalience(event.salience),
			stability: config.decay.sInitial * 2,
			ageDays: ageDays(now, event.endedAt),
			d: config.decay.d
		});
		const emotion = config.emotion.subjectiveWeight * event.salience * config.emotion.boost;
		const layerPenalty = -config.retrieval.layerPenalty.event;
		const score = finalScore({
			similarity,
			strength: decay,
			emotion,
			layerPenalty,
			expiryFactor: 1,
			conflictFactor: 1,
			floor: config.decay.floor
		});
		if (score < config.retrieval.minScore) continue;
		events.push({
			kind: "event",
			id: event.id,
			text: eventText(event),
			similarity,
			strength: decay,
			emotion,
			layerPenalty,
			expiryFactor: 1,
			conflictFactor: 1,
			score,
			createdAt: event.endedAt,
			salience: event.salience,
			valence: event.valence,
			arousal: event.arousal,
			status: "active",
			possiblyStale: false,
			meta: {
				domain: event.domain,
				turnFrom: event.turnFrom,
				turnTo: event.turnTo,
				l0From: event.l0From,
				l0To: event.l0To
			}
		});
	}
	events.sort((a, b) => b.score - a.score);
	/*
	* Plans ride their own channel. Putting them through similarity was the
	* mistake: the thing a user said they would do is precisely the thing they
	* will not ask about again, so lexical recall never surfaces it and the plan
	* quietly rots in the database. Overdue first — that is the half with news
	* in it.
	*/
	const plans: PlanItem[] = [];
	/*
	* 主体未确认的行单独一栏。它们带着「记录存在」的信息价值（删了要能看见），
	* 但既不是用户的义务、也不是助手的承诺，所以只能中性陈列：不排进计划区、
	* 不带「已到期」、不给 ask、不写 `nudged_at`。
	*/
	const neutralPlans: NeutralPlanItem[] = [];
	const seenPlans = /* @__PURE__ */ new Set();
	try {
		const maxPlans = config.retrieval.maxPlans;
		if (maxPlans > 0) {
			/*
			* `maxPlans` caps the zone, not each query. Asking for the full count
			* from both sides gave `ceil(n/2) + n` lines — a config value that
			* reads like a limit and was silently double it.
			*/
			const nudgeGapMs = config.retrieval.planNudgeDays * 864e5;
			const overdueZone = store.overduePlans(identityId, Math.max(1, Math.ceil(maxPlans / 2)), now);
			for (const fact of overdueZone.user) {
				if (seenPlans.has(fact.id)) continue;
				seenPlans.add(fact.id);
				const item = planItem(fact, true, now, nudgeGapMs);
				/*
				* Stamp the ask here, not in the renderer: recall is cached per
				* session and query, so a block drawn twice in one turn asks
				* once. The stamp is the start of the next interval, not a
				* one-shot latch — an unanswered plan comes back after the gap.
				* The cost stays the same: an abandoned turn still consumes its
				* turn's ask and the next one waits out the interval.
				*/
				/*
				* 只读评测不落这一笔：`nudged_at` 是长期记忆上的一列，写下去之后
				* `overduePlans` 的排序（`COALESCE(nudged_at, 0) ASC`）和 `planItem`
				* 的 `nudge` 都会变，后面每一轮的起点就不一样了。筛选、排序、渲染
				* 全部照旧——只是不记「这一轮问过了」。
				*/
				if (item.nudge && !readOnly) store.markPlanNudged(fact.id, now);
				plans.push(item);
			}
			const openZone = store.openPlans(identityId, Math.max(0, maxPlans - plans.length), now);
			for (const fact of openZone.user) {
				if (seenPlans.has(fact.id)) continue;
				seenPlans.add(fact.id);
				plans.push(planItem(fact, false, now, nudgeGapMs));
			}
			/*
			* 未确认行只吃计划区剩下的空位，且排在用户计划之后——它不能挤掉一条
			* 真实的用户计划。`room` 用 `maxPlans` 算，所以中性栏不会把整块撑破。
			*/
			let room = maxPlans - plans.length;
			for (const fact of [...overdueZone.unconfirmed, ...openZone.unconfirmed]) {
				if (room <= 0) break;
				if (seenPlans.has(fact.id)) continue;
				seenPlans.add(fact.id);
				neutralPlans.push(planNeutralItem(fact));
				room--;
			}
		}
	} catch {
		degraded = true;
	}
	const subjective: ScoredItem[] = [];
	try {
		const impression$1 = store.getImpression(identityId);
		if (impression$1 !== void 0) subjective.push({
			kind: "impression",
			id: identityId,
			text: impression$1.text,
			similarity: .4,
			strength: .9,
			emotion: 0,
			layerPenalty: -config.retrieval.layerPenalty.subjective,
			expiryFactor: 1,
			conflictFactor: 1,
			score: .4 * .9 - config.retrieval.layerPenalty.subjective,
			createdAt: impression$1.updatedAt,
			salience: .4,
			status: "active",
			possiblyStale: false,
			meta: { confidence: impression$1.confidence }
		});
		for (const entry of store.recentDiary(identityId, 3)) {
			const decay = strength({
				base: .7,
				stability: config.decay.sInitial,
				ageDays: ageDays(now, entry.createdAt),
				d: config.decay.d
			});
			subjective.push({
				kind: "diary",
				id: entry.id,
				text: entry.entry,
				similarity: .35,
				strength: decay,
				emotion: 0,
				layerPenalty: -config.retrieval.layerPenalty.subjective,
				expiryFactor: 1,
				conflictFactor: 1,
				score: Math.max(config.decay.floor, .35 * decay - config.retrieval.layerPenalty.subjective),
				createdAt: entry.createdAt,
				salience: .35,
				status: "active",
				possiblyStale: false,
				meta: {
					mood: entry.mood,
					dayKey: entry.dayKey
				}
			});
		}
		const seenPreference = /* @__PURE__ */ new Set();
		const addPreference = (preference, similarity, resident) => {
			if (seenPreference.has(preference.id)) return;
			seenPreference.add(preference.id);
			const decay = strength({
				base: .85,
				stability: config.decay.sInitial * 2,
				ageDays: 0,
				d: config.decay.d
			});
			subjective.push({
				kind: "preference",
				id: preference.id,
				text: preference.text,
				similarity,
				strength: decay,
				emotion: 0,
				layerPenalty: -config.retrieval.layerPenalty.subjective,
				expiryFactor: 1,
				conflictFactor: 1,
				score: Math.max(config.decay.floor, similarity * decay - config.retrieval.layerPenalty.subjective),
				createdAt: now,
				salience: 0,
				status: "active",
				possiblyStale: false,
				meta: { resident }
			});
		};
		/*
		* Standing preferences are resident: the most recent few are offered on
		* every turn, not only when the current sentence happens to share enough
		* bigrams with them. Without this, "我不吃香菜" disappeared the moment the
		* user talked about anything else.
		*/
		for (const preference of store.recentPreferences(identityId, config.retrieval.residentPreferences)) addPreference(preference, .55, true);
		const loose = compileLooseMatch(query);
		if (loose !== void 0) for (const preference of store.searchPreferences(identityId, loose, 5)) addPreference(preference, .7, false);
		/*
		* 钟点规矩：把「现在这个点正在生效」的规矩追加到偏好区。
		*
		* 这一路与相似度无关，也不进排序——它比的是钟点。问答里有一类规矩本来
		* 就只在某个时段成立：「下午三点后就不喝了」「22 点到 6 点叫小夏」。用户
		* 提问时不会重复那个时段的说法（「这会儿想喝点什么提神，咖啡合适吗」），
		* 所以这一行与问句的二元组交集是空的，放在任何按字面排序的通道里都排到
		* 最后；而它恰恰是这道题唯一的答案。
		*
		* 只追加、不替换：命中才加，一行，且只在偏好区还有位置时加（渲染器自己
		* 的预算照旧管着）。已在区块里的规矩不重复追加。
		*/
		if (config.retrieval.clockRules && config.retrieval.clockMax > 0 && typeof timeZone === "string") {
			const spoken = new Set(subjective.map((item) => item.text));
			let added = 0;
			const consider = (text, id, kind) => {
				if (added >= config.retrieval.clockMax) return;
				const body = String(text ?? "");
				if (body.length === 0) return;
				const note = clockNoteOf(body, now, timeZone);
				if (note === null) return;
				/*
				* 这条规矩已经在块里（常驻偏好）时，把注记**加到那一行上**，不另起一行。
				* 另起一行会印出两条一模一样的规矩，而这一路真正要给模型的是那句
				* 「现在 17:25，已经过了三点这条线」——比重抄一遍原文有用。
				*/
				if (spoken.has(body)) {
					const present = subjective.find((item) => item.text === body && item.kind === "preference");
					if (present !== void 0) {
						present.text = `[${note}] ${body}`;
						spoken.add(present.text);
						added += 1;
					}
					return;
				}
				spoken.add(body);
				subjective.push({
					kind: "preference",
					id,
					text: `[${note}] ${body}`,
					similarity: .5,
					strength: .9,
					emotion: 0,
					layerPenalty: -config.retrieval.layerPenalty.subjective,
					expiryFactor: 1,
					conflictFactor: 1,
					score: Math.max(config.decay.floor, .5 * .9 - config.retrieval.layerPenalty.subjective),
					createdAt: now,
					salience: 0,
					status: "active",
					possiblyStale: false,
					meta: {
						resident: false,
						clock: true,
						kind
					}
				});
				added += 1;
			};
			for (const preference of store.recentPreferences(identityId, 12)) consider(preference.text, preference.id, "preference");
			for (const fact of store.clockRuleRows(identityId, 40)) consider(fact.text, fact.id, fact.kind);
		}
	} catch {
		degraded = true;
	}
	const narrativeRecord = store.currentNarrative();
	const impression = store.getImpression(identityId);
	const coldStart = store.countFacts(identityId) === 0 && events.length === 0 && impression === void 0 && narrativeRecord === void 0;
	const topScore = Math.max(facts[0]?.score ?? 0, events[0]?.score ?? 0);
	const thin = facts.length < 2 || topScore < .3;
	let drill: { eventId: string | number; excerpt: string } | null = null;
	let drilled = false;
	if (thin && events.length > 0) {
		const candidate = events[0];
		try {
			const excerpt = store.l0Range(Number(candidate.meta["l0From"]), Number(candidate.meta["l0To"])).filter((row) => row.role === "user").map((row) => row.text).join("\n");
			if (excerpt.trim().length > 0) {
				drill = {
					eventId: candidate.id,
					excerpt: clip(excerpt, 600)
				};
				drilled = true;
			}
		} catch {
			degraded = true;
		}
	}
	/*
	* Subjective rows stay out of the ranking.
	*
	* They used to be sorted together with facts and then cut to `maxItems`, on
	* the theory that the score already said who mattered. It does not: an
	* impression and a standing preference are not "on topic", they are simply
	* always true, and they sit near 0.45 while a hard-matching fact normalises
	* towards 1.0. So one busy turn — twenty facts above the floor — pushed every
	* preference out of `selected` before `renderMemoryBlock` ever ran, and the
	* preference zone rendered empty while the store held three. The render-order
	* fix alone could not have worked: the rows were already gone.
	*
	* Facts and events are ranked because relevance is the only thing they have.
	* Subjective rows are budgeted instead, downstream, which is where the limit
	* belongs.
	*/
	const selected = [...facts.slice(0, config.retrieval.maxItems), ...events.slice(0, Math.min(4, config.retrieval.maxItems))].sort((a, b) => b.score - a.score).slice(0, config.retrieval.maxItems);
	/*
	* 今天该做的事。**不按词找，按日子找**，而且端原话。
	*
	* 这一条不走 `memory_search` 是正确的选择，不是省事：X4 的问句是「到单位了，
	* 先去泡杯茶」这种情形陈述，字面上总能撞满十条闲聊（「我先去洗漱」「先去把
	* 窗帘拉上」），检索结果的**名额永远是满的**。追加档只填空位，所以那版在
	* 76 题上 0 好 0 坏——不是判据不对，是没有位置。
	*
	* 常驻块没有这个竞争：它回答的本来就是「没人问的时候该想起来什么」。一条
	* 今天到期的承诺，正是这种东西。
	*/
	/* 行形状由 `quotesOnDay` 的生产者推断；空数组声明成同一形状，别让 `never[]` 漏给渲染层。 */
	let dueQuotes: ReturnType<InstanceType<typeof MemoryStore>["quotesOnDay"]> = [];
	try {
		if (config.retrieval.dueToday && config.retrieval.dueTodayMax > 0 && typeof timeZone === "string") dueQuotes = store.quotesOnDay(identityId, now, timeZone, config.retrieval.dueTodayMax, config.retrieval.dueTodayFestive !== false);
	} catch {
		/*
		* 这一路读的是原始行，坏了不该拖垮整块记忆——但也**不能悄悄为空**。
		* 本轮真的踩到过：循环里少写了一个 `id`，`ReferenceError` 被这里吞掉，
		* 到期区从此一条不印，而外面一切正常。所以记进 `degraded`，让
		* `memory_doctor` 看得见。
		*/
		degraded = true;
		dueQuotes = [];
	}
	const keptFacts = selected.filter((item) => item.kind === "fact");
	input.onAccess?.(keptFacts.map((item) => item.id));
	store.trace({
		at: now,
		sessionId,
		operation: "recall",
		channel: "fusion",
		detail: {
			queryTokens: compileMatch(query)?.split(" ").length ?? 0,
			facts: keptFacts.length,
			events: selected.filter((item) => item.kind === "event").length,
			plans: plans.length,
			subjective: subjective.length,
			topScore: Number(topScore.toFixed(4)),
			/* Non-zero means the strict pass came back thin and the OR pass fired. */
			relaxed: {
				facts: relaxedFacts,
				events: relaxedEvents
			},
			ids: [...selected, ...subjective].map((item) => `${item.kind}:${String(item.id)}`),
			scores: [...selected, ...subjective].map((item) => Number(item.score.toFixed(4))),
			stale: keptFacts.filter((item) => item.possiblyStale).map((item) => item.id)
		},
		durationMs: null,
		error: null
	});
	return {
		query,
		identityId,
		sessionId,
		facts: selected.filter((item): item is FactItem => item.kind === "fact"),
		events: selected.filter((item): item is EventItem => item.kind === "event"),
		subjective,
		plans,
		neutralPlans,
		dueQuotes,
		narrative: narrativeRecord?.text ?? null,
		drill,
		coldStart,
		degraded,
		drilled
	};}

