/**
* 整合路径的依赖包：唯一生产者是 index.ts 里 `consolidate(sessionId)` 传给
* `consolidateSession` 的那个对象字面量，字段类型逐个取自该字面量：
* store/config 来自 MemoryEngine 的已声明字段，now 来自 `now(): number`，
* llm 来自 `#llm: LlmFn | undefined`，timezone 来自 `timezoneOf(): string | null`，
* 两个回调的形参由本接口上下文定型。
* `signal` 只有读取方、当前没有生产者（`withTimeout` 的第三参因此恒为 undefined）。
*/
interface ConsolidateDeps {
	store: InstanceType<typeof MemoryStore>;
	config: EngineConfig;
	now: number;
	llm: LlmFn | undefined;
	route: { provider?: string; model?: string };
	timezone: string | null;
	canUseLlm: (identityId: string) => boolean;
	recordUsage: (identityId: string, calls: number, inputTokens: number, outputTokens: number) => void;
	signal?: AbortSignal;
}
/** Run `task` with a timeout and an optional external abort signal. */
async function withTimeout(task, ms, outer) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(/* @__PURE__ */ new Error("timeout")), ms);
	const onAbort = () => controller.abort(outer?.reason);
	outer?.addEventListener("abort", onAbort, { once: true });
	try {
		return await task(controller.signal);
	} finally {
		clearTimeout(timer);
		outer?.removeEventListener("abort", onAbort);
	}
}
/** Extract the first JSON object from a model reply, tolerating fences and prose. */
function parseJsonReply(text) {
	const body = /```(?:json)?\s*([\s\S]*?)```/u.exec(text)?.[1] ?? text;
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start < 0 || end <= start) return void 0;
	try {
		const value = JSON.parse(body.slice(start, end + 1));
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
	} catch {
		return;
	}
}
function asNumber(value, fallback?: number) {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
/**
* Parse one JSON object, or nothing.
* @param text - a candidate string.
* @returns the object, or `undefined` when it is not one.
*/
function parseOneObject(text) {
	try {
		const value = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
	} catch {
		return;
	}
}
/**
* Every balanced `{…}` in a string, in order.
*
* Written by hand rather than with a regular expression because a brace inside
* a string value closes the regex match early: a fact that quotes 「{」 or a
* quote containing a closing bracket would silently truncate the object and the
* parse would fail for a reason no one could see in the logs.
* @param text - any string.
* @returns the top-level object substrings.
*/
function jsonObjectsIn(text) {
	const out: string[] = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	let escaped = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") {
			inString = true;
			continue;
		}
		if (char === "{") {
			if (depth === 0) start = index;
			depth++;
			continue;
		}
		if (char === "}" && depth > 0) {
			depth--;
			if (depth === 0 && start >= 0) {
				out.push(text.slice(start, index + 1));
				start = -1;
			}
		}
	}
	return out;
}
/**
* Parse a JSON Lines reply: one episode per line, one object per line.
*
* JSONL rather than one big array, for one property that is the whole reason
* this function exists: a truncated JSONL reply loses only the tail. An array
* loses everything, because nothing in it is valid until the closing bracket
* arrives — and the failure that matters here is a reply cut off by
* `maxTokens`, which is precisely the case where the first N-1 episodes were
* fine.
*
* A line that will not parse is not a line to give up on: it may carry two
* objects on one line (a model ignoring 「one per line」), or prose around a
* object. Those are recovered by scanning for balanced braces inside that line.
* The recovery is per-line on purpose — scanning the whole reply would let one
* unparseable line swallow the boundaries of the lines after it.
* @param text - the raw reply.
* @returns the parsed objects, in the order they appeared.
*/
function parseJsonLines(text) {
	const rows = [];
	for (const raw of String(text ?? "").split(/\r?\n/u)) {
		const line = raw.trim().replace(/^```[a-z]*$/iu, "").replace(/,$/u, "").trim();
		if (line.length === 0 || line.startsWith("```")) continue;
		const one = parseOneObject(line);
		if (one !== void 0) {
			rows.push(one);
			continue;
		}
		for (const chunk of jsonObjectsIn(line)) {
			const inner = parseOneObject(chunk);
			if (inner !== void 0) rows.push(inner);
		}
	}
	return rows;
}
function asString(value) {
	return typeof value === "string" ? value : "";
}
const KIND_SET = new Set([
	"fact",
	"preference",
	"instruction",
	"plan",
	"relationship"
]);
function parseKind(value, text) {
	if (typeof value === "string" && KIND_SET.has(value)) return value;
	if (looksInstructional(text)) return "instruction";
	if (looksPreference(text)) return "preference";
	if (/明天|下周|计划|打算|准备|要去|will |plan to|going to/iu.test(text)) return "plan";
	return "fact";
}
/** Group raw rows into turns, keeping only turns that carry user text. */
function toTurnUnits(rows: L0Row[]) {
	const byTurn = /* @__PURE__ */ new Map();
	for (const row of rows) {
		if (row.text.trim().length === 0) continue;
		let bucket = byTurn.get(row.turn);
		if (bucket === void 0) {
			bucket = {
				id: row.id,
				lastId: row.id,
				turn: row.turn,
				user: [],
				assistant: [],
				createdAt: row.createdAt
			};
			byTurn.set(row.turn, bucket);
		}
		bucket.lastId = Math.max(bucket.lastId, row.id);
		bucket.id = Math.min(bucket.id, row.id);
		bucket.createdAt = Math.min(bucket.createdAt, row.createdAt);
		if (row.role === "user") bucket.user.push(row.text);
		else bucket.assistant.push(row.text);
	}
	const units = [];
	for (const bucket of [...byTurn.values()].sort((a, b) => a.turn - b.turn)) {
		if (bucket.user.length === 0) continue;
		const text = [`用户：${bucket.user.join("\n")}`, bucket.assistant.length > 0 ? `助手：${bucket.assistant.join("\n")}` : ""].filter(Boolean).join("\n");
		const reading = readEmotion(bucket.user.join("\n"));
		const domain = detectDomain(text).domain;
		units.push({
			id: bucket.id,
			lastId: bucket.lastId,
			turn: bucket.turn,
			text,
			createdAt: bucket.createdAt,
			salience: reading.salience,
			valence: reading.valence,
			arousal: reading.arousal,
			domain
		});
	}
	return units;
}
const EXTRACT_SYSTEM = "你是一个严谨的记忆整理器。你只输出 JSON，不输出任何解释。";
/**
* The rule block, shared by the per-episode prompt and the batch prompt.
*
* Two copies of these 2,000-odd characters would drift, and the drift would be
* silent: both prompts would still "work", and the batch path would quietly be
* scored against rules the single path no longer uses.
*
* `plural` switches only the pronouns — 「这一段」 versus 「每一段」 — never the
* substance. Two of those switches carry real weight rather than grammar:
*
* - 「最多 8 条」 has to become 「每段最多 8 条」. Read as a batch-wide ceiling,
*   a model asked for eight episodes would hand back eight facts in total and
*   the whole saving would be spent producing less.
* - The alias rule names one episode; in a batch it has to name each one, or
*   every fact inherits the aliases of whichever episode the model liked best.
*
* The alias reasoning lives here rather than at the call site: the strict pass
* ANDs every bigram of the user's sentence, so a fact written as
* 「用户辞职后一直没跟家里说」 is unreachable by 「我没告诉爸妈」 no matter how
* relevant it is — the words simply are not in the row. Asking the model for
* the words the user *would* use, at the moment it already has the conversation
* in front of it, puts them there, and keeps the query side (and its latency)
* untouched.
*
* These ask for 问法, not 同义说法, and the difference is measured rather than
* theoretical: over 11 aliases in a real store, zero contained an interrogative.
* The model had been writing another *name* for the thing (「健康检查」 for
* 「体检」), which is exactly what a user does not type — he types
* 「身体怎么样」. A synonym only helps if the user reaches for the formal word,
* and the user who reaches for the formal word never needed the alias.
* @param names - how to address the user.
* @param aliasCount - aliases per fact; 0 leaves the alias rules out entirely.
* @param plural - true when the prompt describes several episodes.
* @returns the prompt lines between the header and the output shape.
*/
function extractRules(names, aliasCount, plural) {
	const aliasRules = aliasCount <= 0 ? [] : [
		`- 每条事实再给 aliases：2–3 个「${names.user}下次会用什么话问起这件事」。要写成他真会打出来的问法，不是这件事的另一个名字：「下周三体检」的别名是「身体怎么样」「什么时候去查」；写「健康检查」等于没写，因为他不会那样问。口语、带具体对象名，每个 ≤6 字。`,
		"- aliases 不要写「工作」「心情」「事情」这类泛词，也不要只写「怎么样」「什么时候」这种离开对象就没有意义的问句壳，也不要照抄原句或标题——它们的唯一作用是让一条写死在某处的记忆，能被另一种说法找到。",
		"- 事实里提到人（家人、同事、朋友、客户）时，把用户对这个人的其他叫法都写进 aliases：「我妈」「母亲」「李慧」是同一个人，缺了哪一个，用那个说法就再也找不回来。",
		plural ? "- 同时给每一段各自一个 aliases：2–3 个关于那件事的问法（「那个项目怎么样」「方案交了没」），用于以后认出同一个话题。不要几段共用同一组。" : "- 同时给这一段一个 aliases：2–3 个关于这件事的问法（「那个项目怎么样」「方案交了没」），用于以后认出同一个话题。"
	];
	return [
		"- 每条事实必须自包含：脱离上下文也能读懂，一句话，主语用「用户」或「我（助手）」。",
		"- 说话者只按行首标签认：`用户：` 开头的行是「${names.user}」说的，`助手：` 开头的是你自己说的。不要按语气、称呼或内容猜。",
		"- quote 必须和主语同一边：主语写「用户」的，quote 抄 `用户：` 那一行；主语写「我（助手）」的，quote 抄 `助手：` 那一行。抄不到同一边的原句，就不要写这条事实——跨两边的引文会被判成「主体不明」，那条事实进不了计划区，也进不了偏好区。",
		plural ? "- 抽两类，都要：① 关于他这个人——偏好、身份背景、关系、明确的长期要求；② 每一段里他自己说的具体事——做了什么、遇到什么、卡在哪、做到哪一步、和谁、结论是什么。" : "- 抽两类，都要：① 关于他这个人——偏好、身份背景、关系、明确的长期要求；② 这段对话里他自己说的具体事——做了什么、遇到什么、卡在哪、做到哪一步、和谁、结论是什么。",
		"- ②不是流水账，是「上次那件事」的落点。只抽①的代价很具体：他问「上次那个迁移怎么样了」，答案不在①里，而他想不起来把经过再讲一遍。",
		"- ②的反例：「用户在讨论代码」「助手建议先备份」是概括，没有对象也没有结论，不要写；要写「用户把同步任务的报错定位到 WAL 锁冲突」这种一句就能独立读懂的话。",
		"- 不要抽取：寒暄、纯工具输出、助手自己的推理、任何密钥或密码；也不要为了凑数把一句话拆成三条。",
		"- 用户明确要求的行为规则（如“以后都…”）kind 标为 instruction。",
		"- 用户说要做、但还没发生的事（打算 / 准备 / 下周要去 / 约好）kind 标为 plan。它和事实分开，是因为计划会到期而事实不会：留 null 就等于把它放进一个永远不提醒的抽屉。",
		"- 句子里有时间短语就把它原样抄进 ttl（「下周三」「过几天」「11月9日」「两周后」都算），一个字都不要改，也不要自己换算成日期——换算由代码做，你换算会错。只是泛泛而谈（过段时间、以后、改天）就写 null。计划尤其如此，但不要替用户编一个期限。",
		plural ? "- 每段最多 8 条（不是整批共 8 条）。宁可少抽，不要编造——「少抽」是不把一个意思拆成三条，不是只抽①不抽②。某一段只有寒暄、只有让助手干活时，那一段的 facts 给空数组：交白卷比编一条强。" : "- 最多 8 条。宁可少抽，不要编造——「少抽」是不把一个意思拆成三条，不是只抽①不抽②。整段只有寒暄、只有让助手干活时，facts 给空数组：交白卷比编一条强。",
		plural ? "- 每条事实再给 quote：从它所属的那一段里逐字复制的一小段（≤30 字），就是支撑这条事实的那几个字。不要改写主语——原文说「我」就写「我」，别换成「用户」；不要补全省略的部分；不要改标点。不连续的两段用「……」隔开。找不到能支撑的原句，就把这条事实删掉：写不出 quote 的事实，多半是你自己补出来的。" : "- 每条事实再给 quote：从上面这段对话里逐字复制的一小段（≤30 字），就是支撑这条事实的那几个字。不要改写主语——原文说「我」就写「我」，别换成「用户」；不要补全省略的部分；不要改标点。不连续的两段用「……」隔开。找不到能支撑的原句，就把这条事实删掉：写不出 quote 的事实，多半是你自己补出来的。",
		/*
		* The slot triple. Asked for at extraction time because it cannot be
		* recovered later: by the time someone asks 「满儿 的立场是什么」, nothing
		* in that query shares a word with 「满儿 的立场转为 沉默」 beyond the two
		* names, and a rename means even those two are gone. It is also the only
		* thing that lets a chain of values be read as a chain.
		*
		* Deliberately narrow: only statements of the form 「某对象的某属性等于某值」.
		* A model asked for "the entities involved" writes a slot for every
		* sentence, and a slot on every sentence is the same as no slot at all.
		*/
		"- 如果这条事实在说「某个对象的某个属性等于某个值」（依赖名是 lmdb / 立场转为 沉默 / 位置挪到了 后山），再给三个字段：subject 写对象名，照抄原文里的名字（人名、项目名、模块名），不要写成「用户」或「他」；attr 写属性名，≤8 字（「依赖名」「立场」「位置」「兼容性」）；value 写那个值，照抄原文，不要改写。",
		"- 如果一句话是在说同一个对象换了名字（「舟子 改名为 周舟」），subject 写旧名，attr 写「名称」，value 写新名——这条单独抽成一条事实，它本身就是要记的事。",
		"- 不是这种句式的（经历、情绪、计划、要求），subject 和 attr 给空字符串，value 给 null。宁可空，不要猜：猜出来的 attr 会把一条不相干的记忆挂到一个槽位上，以后每次问到这个属性都会把它端出来。",
		...aliasRules,
		"- 同时给出：标题（≤16 字）、摘要（≤120 字）、整体情绪（valence -1..1，arousal 0..1，salience 0..1）。",
		plural ? "- 标题要能当那一段的索引：写清在做什么、涉及哪个具体对象（项目名 / 工具名 / 作品名 / 人名 / 地点）。不要只写「工作」「技术」这类领域词，也不要照抄第一句话——以后要靠标题把同一件事的几段认出来。" : "- 标题要能当这一段的索引：写清在做什么、涉及哪个具体对象（项目名 / 工具名 / 作品名 / 人名 / 地点）。" + "不要只写「工作」「技术」这类领域词，也不要照抄第一句话——以后要靠标题把同一件事的几段认出来。",
		/*
		* 印象必须带得出原话（D1-F3-R2）。
		*
		* 没有 quote 的 impression 是一句自证：模型刚说过「建议你每周五备份」，
		* 转头写成「用户希望每周五备份」，一句话就把助手的建议变成用户的意愿。
		* 所以这里要的不是「一句印象」，是「一句 + 它出自用户哪几个字」，判据由
		* 代码核对（`impressionGrounding`），模型说什么不算数。
		*
		* 措辞刻意与事实那条一致（「逐字复制」「不要改写主语」）：两处用同一种
		* 说法，模型才不会把 quote 当成另一套格式随手填。
		*/
		plural ? "- 如果这些对话让你对用户形成了新印象，写 {\"text\":\"…\",\"quote\":\"…\"}：text 是那句印象（≤60 字），quote 是从**该段用户的行**里逐字复制的支撑句（≤30 字），照抄原文，不要改写主语、不要补全省略；没有用户原话能支撑的印象不要写，整个 impression 给 null。" : "- 如果这段对话让你对用户形成了新印象，写 {\"text\":\"…\",\"quote\":\"…\"}：text 是那句印象（≤60 字），quote 是从**用户的行**里逐字复制的支撑句（≤30 字），照抄原文，不要改写主语、不要补全省略；没有用户原话能支撑的印象不要写，整个 impression 给 null。",
		"- 如果你作为助手想写一句日记（只写自己的感受与想法，不复述隐私细节），写 diary（≤80 字），否则 null。"
	];
}
function aliasShape(aliasCount) {
	return aliasCount <= 0 ? {
		top: "",
		fact: ""
	} : {
		top: "\"aliases\":[],",
		fact: ",\"aliases\":[]"
	};
}
function extractShape(aliasFields) {
	return `{"title":"","summary":"",${aliasFields.top}"emotion":{"valence":0,"arousal":0,"salience":0},"impression":{"text":"","quote":""},"diary":null,"facts":[{"text":"","kind":"fact","ttl":null,"confidence":0.8,"quote":"","subject":"","attr":"","value":null${aliasFields.fact}}]}`;
}
function extractPrompt(text, locale, names, aliasCount = 0) {
	const language = locale === "zh" ? "中文" : "English";
	const aliasFields = aliasShape(aliasCount);
	return [
		`阅读下面这段对话。用户的行以「用户：」开头，助手（你）的行以「助手：」开头。抽取值得长期记住的原子事实。用${language}输出。`,
		"",
		"规则：",
		...extractRules(names, aliasCount, false),
		"",
		"输出 JSON：",
		extractShape(aliasFields),
		"",
		"对话：",
		clip(text, 6e3)
	].join("\n");
}
/**
* The batch prompt: several episodes in one call, one JSON line out per episode.
*
* Three parts, and the order is deliberate — role, then the shared rules, then
* the material, then the output contract *again* at the very bottom. The
* restatement is the fix the lost-in-the-middle writeups converge on: an
* instruction stated once, thousands of characters above the point where the
* model starts writing, competes with everything in between.
*
* The segment number is written by this function, not by the model. A model
* asked to number its own answers skips numbers, and a skipped number here is
* a fact filed under the wrong episode — the one failure the reconciliation
* below cannot detect, because the count still adds up.
* @param texts - one string per episode, in the order the caller will read them.
* @param locale - output language.
* @param names - how to address the user.
* @param aliasCount - aliases per fact.
* @returns the prompt.
*/
function extractBatchPrompt(texts, locale, names, aliasCount = 0) {
	const language = locale === "zh" ? "中文" : "English";
	const aliasFields = aliasShape(aliasCount);
	const body = texts.map((text, index) => [
		`<S${index + 1}>`,
		clip(text, 6e3),
		`</S${index + 1}>`
	].join("\n"));
	return [
		`阅读下面 ${texts.length} 段对话。用户的行以「用户：」开头，助手（你）的行以「助手：」开头。为每一段分别抽取值得长期记住的原子事实。用${language}输出。`,
		"",
		"规则：",
		...extractRules(names, aliasCount, true),
		"",
		`对话（共 ${texts.length} 段，编号是系统给的）：`,
		...body,
		"",
		`输出：正好 ${texts.length} 行，一行一段，每行一个独立 JSON 对象。不要数组，不要代码围栏，不要解释，不要空行。`,
		`每行必须带 "seg"，值就是那一段 <S> 后面的编号（1 到 ${texts.length}），原样抄，不要自己重排、合并或跳号。`,
		"每行的 title、summary、emotion 都是那一段自己的，不要几行共用同一份。",
		`格式示例：{"seg":1,${extractShape(aliasFields).slice(1)}`
	].join("\n");
}

const JUDGE_SYSTEM = "你是一个记忆冲突判定器。你只输出 JSON，不输出任何解释。";
function judgePrompt(candidates, neighbors) {
	const lines: string[] = [];
	candidates.forEach((candidate, index) => {
		lines.push(`候选 ${index}: ${candidate.text}`);
		const related = neighbors.get(index) ?? [];
		if (related.length === 0) lines.push("  相邻记忆：无");
		for (const fact of related) lines.push(`  #${fact.id} [${fact.kind}] ${fact.text}`);
	});
	return [
		"判断每个候选事实与「相邻记忆」的关系，并给候选打情绪显著度。",
		"- duplicate：与某条相邻记忆说的是同一件事（信息量基本相同）。",
		"- update：同一件事，但候选更准确或更新，应当更新那条记忆。",
		"- contradicts：候选与某条相邻记忆互相否定或数值冲突。",
		"- unrelated：没有关系。",
		"- salience：这条事实的情绪显著度 0..1（平淡的 0.1，强烈情绪/亲密披露的 0.8+）。",
		"- ttl：候选文本里若有期限且抽取时遗漏，补上原文短语，否则 null。",
		"",
		"输入：",
		...lines,
		"",
		"输出 JSON：",
		"{\"results\":[{\"index\":0,\"relation\":\"unrelated\",\"target\":null,\"salience\":0.2,\"ttl\":null}]}"
	].join("\n");
}
/**
* Strip what a spoken sentence opens with: discourse markers, and the leftover
* 「用户：」 prefix that survives the segment join.
* @param text - one sentence.
* @returns the sentence without its opener.
*/
function stripOpener(text) {
	return text.replace(/^(?:那么|但是|不过|所以|然后|对了|其实|也就是说|嗯|啊|诶|哎|哦)+[，,、。\s]*/u, "").replace(/^用户：/u, "").trim();
}
/**
* 标题上限 32 字。
*
* 抬到 40 试过（2026-11-11）：714 块内覆盖 132→131，常驻块里事件只印标题，
* 每行多 8 字就挤掉一条事件（`P17-CASE-017/d00`），搜索/工具/并集三位不动。净负，撤回。
* 改成「截在分句边界上」也试过：四项读数逐题零变化、块 token 省 324，但
* `P20-CASE-009` 那句 36 字的试读会从「…就来了何雪…」变成「…试读了一段…」——
* 指标看不出区别，信息却少了一截（「谁来了」的答案正好在被切掉的那半句里）。
* 两版都不要：标题按字数硬切，缺口记在这里，等有真能分辨词边界的东西再改。
*/
const EVENT_TITLE_MAX = 32;
/**
* Pick the sentence that best serves as an index entry for one episode.
*
* The old fallback produced `${domain}·${first sentence}`, which in practice
* gave a library of blocks all called 「技术·那我们把这段改一下」: the domain
* prefix carries no information (it already has its own column). Keep the first
* substantial sentence rather than the longest one — the first sentence is the
* one that names the subject, and picking by length drops the subject whenever
* the user opens with a short statement and then explains.
* @param parts - the user sentences of one segment, in order.
* @param fallback - used when there is no usable sentence at all.
* @returns a title capped at {@link EVENT_TITLE_MAX} characters.
*/
function episodeTitle(parts, fallback) {
	const clean = parts.map((part) => stripOpener(String(part))).filter((part) => part.length >= 6);
	const chosen = clean.length > 0 ? clean[0] : stripOpener(String(fallback));
	return clip(chosen.length > 0 ? chosen : String(fallback).trim(), EVENT_TITLE_MAX);
}
/**
* Summary fallback: the opening sentence plus the longest one, so a block keeps
* both where it started and what it was actually about.
*
* Tried and reverted: picking that second sentence by 「carries a concrete value」
* (a number, an identifier) instead of by length. The motivation was real — on
* technical records the sentence holding the number is usually the one someone
* asks about months later, and that variant put the key sentence into the
* summary 82.6% of the time against 26.6% here. Retrieval scores on the same
* questions went the other way, 20.3% down to 8.7%, and narrative text was
* worse still: in a story the numbered sentences are 「三天后」 and 「第十年」,
* while the plot point is the longest one. A rule that only holds on one kind
* of writing is not a rule, so this stays length-based until there is a signal
* that works on both.
* @param parts - the user sentences of one segment, in order.
* @param fallback - the raw segment text, used when there is no usable sentence.
* @returns a summary capped at 200 characters.
*/
function episodeSummary(parts, fallback) {
	const clean = parts.map((part) => stripOpener(String(part))).filter((part) => part.length >= 4);
	if (clean.length === 0) return clip(String(fallback).trim(), 200);
	const first = clean[0];
	let longest = clean[0];
	for (const part of clean) if (part.length > longest.length) longest = part;
	if (longest === first) return clip(first, 200);
	return clip(`${first} ${longest}`, 200);
}
/**
* 把一句话读成 (主体, 属性, 值)。
*
* 为什么值得多存两列：一条事实能被找到，靠的是它和被问的那句话共享字面。
* 「猎户项目 的依赖名是 lmdb」与「猎户项目 的依赖名是什么」共享得多，bm25
* 能命中；但「满儿 的立场是什么」要的那句原文写的是「满儿 的立场转为 沉默」
* —— 只差一个动词，也还能中。真正中不了的是这两类：
*
*   · 换了名字的同一个对象（舟子 → 周舟）。原文里根本没有「周舟」两个字；
*   · 一条链上的中间某一环（「第 16 次提交时是什么值」）。它和问句共享的
*     字少到 strict pass 拿不出来，「按序号列出每一次」更是要的不是那一条，
*     是那一串。
*
* 两者都不是排序问题，是索引里没有这个坐标。三元组就是这个坐标：它不改变
* 一句话怎么被读到，只是让同一句话还能被「谁·什么属性」问到。
*
* 规则只认显式的值动词。宁可漏，不可猜：猜出来的 (主体, 属性) 会把一条
* 无关的记忆挂到某个槽位上，而这个槽位此后每次被问都会把它端出来。
*/
const SLOT_NAME_MAX = 20;
const SLOT_ATTR_MAX = 12;
const SLOT_VALUE_MAX = 40;
/** Subjects that name nobody: storing them would make every sentence share one slot. */
const SLOT_PRONOUN = /^(?:用户|我|你|他|她|它|我们|你们|他们|她们|助手|对方|有人|大家|别人|自己)$/u;
/**
* 第一人称陈述的槽主。
*
* 中文口语里主语常常整个省掉——「写悬疑的，住哈尔滨」没有「我」，可它说的就是
* 说话人自己。这类句子按现成的槽规则一条也匹配不上（那套规则是照 chain 语料写
* 的：「首次确立为」「调整为」「被撤销」），于是「我住哪个城市」在库里连一个可
* 查的坐标都没有：问句的二元组是 我住/住哪/哪个/个城/城市，原话的二元组是
* 写悬、悬疑、疑的、住哈、哈尔、尔滨，一个也不相交。
*
* 主语因此固定写成「用户」，不是认出名字再填。理由有两条：名字可能最先不知道、
* 后来才说；而「谁在问」永远是用户本人，读侧只要认出第一人称就能接上。
*/
const SELF_SUBJECT = "用户";
/**
* 第一人称的取值规则：句子 → (用户, 属性, 值)。
*
* 每一条都要求**锚在句首或分句首**，这是 `SLOT_RULES` 一贯的取舍——宁可漏，不可
* 猜。猜出来的槽会在这个属性被问到时把一句无关的话端出来，而槽是常驻通道，代价
* 比漏掉一条高。
*
* 没有收「我是学生」这种：`我是` 在口语里后面接什么的都有（「我是说」「我是这么
* 想的」），而职业那一侧已经有三次失败记录（§54.4），不再从宽处开口。
*/
const SELF_SLOT_RULES = [
	{
		/* 「住哈尔滨」「我现在住杭州」；允许前面还有一个分句（「写悬疑的，住哈尔滨」）。 */
		re: /(?:^|[，。；、])\s*(?:我)?(?:现在|目前|暂时)?住(?:在)?([^，。；、\s]{2,8})\s*$/u,
		attr: "城市"
	},
	{
		re: /^(?:我)?叫([^，。；、\s]{1,6})(?:[，。；、]|$)/u,
		attr: "名称"
	},
	{
		re: /^(?:我)?(?:大学)?读(?:的)?(?:是)?([^，。；、\s]{2,10})(?:专业)?\s*$/u,
		attr: "专业"
	},
	{
		re: /^(?:我)?(?:有|是)?(近视|远视|散光|老花|白内障|度数[^，。；、\s]{0,6})/u,
		attr: "视力"
	},
	{
		re: /^(?:我)?(?:是|当|做了?)(?:一?[名个位])?([^，。；、\s]{2,10}?(?:师|员|工|生|手|长|家|编辑|记者|司机|厨师|护士|医生|老板|教练|会计|律师|设计师|作家))/u,
		attr: "职业"
	},
	{
		/*
		* 「把兼职广告文案辞了」「全职写小说」——这一条**不锚句首**，是这组里
		* 唯一的例外，因为雇佣形态本身（兼职/全职）加一个职衔名词已经把范围收
		* 得足够窄，而它几乎总是出现在从句中间。
		*
		* 这是 §54.5「职业词表」第三次失败之后换的方向：那三轮都是在**查询侧**
		* 往召回表达式里加词（全职/兼职/辞职/退休/开工），补充短语命中即领先，
		* 于是把无关的轮顶上来，62 题定位 59 → 56。写侧不一样——它不改变任何
		* 召回表达式，只是让那句话多一个坐标可查。
		*/
		re: /((?:兼职|全职)[^，。；、\s]{2,10}?(?:文案|编辑|设计|写手|作者|摄影师|翻译|教师|老师|司机|店员|会计|护士|医生|程序员|客服|销售|策划|运营|主播|模特|保安|厨师|店长|老板))/u,
		attr: "职业"
	}
];
/**
* 问句这一侧：第一人称 + 属性名 → 去查哪个槽。
*
* 与 `SELF_SLOT_RULES` 成对，但**不要求同形**：记的人写「住哈尔滨」，问的人说
* 「我住哪个城市」，中间差的正是属性名。这张表就是那座桥。
*/
const SELF_ASK = [
	{
		ask: /(?:住哪|住在哪|哪个城市|哪座城|哪个地方住|老家哪)/u,
		attr: "城市"
	},
	{
		ask: /(?:全名|我的名字|我叫什么|叫什么名字|名字是啥)/u,
		attr: "名称"
	},
	{
		ask: /(?:什么专业|哪个专业|大学读|读的什么|学什么的|学历)/u,
		attr: "专业"
	},
	{
		ask: /(?:视力|近视|远视|散光|戴眼镜|眼睛好不好)/u,
		attr: "视力"
	},
	{
		/*
		* 职业这一行的 `ask` 放得比写侧宽，是因为问句里有大量「做什么工作」
		* 这种说法，而写侧只认职衔后缀。宽的代价在 §54.4 量过：词表放宽会让
		* 无关的轮被顶上来——但那是**加词进召回表达式**的代价。这里只是决定
		* 「去查哪个槽」，查不到就什么都不发生。
		*/
		ask: /(?:做什么|干什么|做什么的|干的什么|哪一?[两三四五六几]?类?工作|什么工作|职业|哪一行|做哪行|靠什么吃饭)/u,
		attr: "职业"
	}
];
/**
* 这句话在问自己的哪个属性（第一人称才认）。
* @param query - 用户问句。
* @returns 命中的属性名，按 `SELF_ASK` 顺序。
*/
function selfSlotAttrs(query) {
	if (!/(?:我|咱|俺)/u.test(query)) return [];
	const out: string[] = [];
	for (const row of SELF_ASK) if (row.ask.test(query)) out.push(row.attr);
	return out;
}
/**
* 称谓等价类：同一个人的几种叫法，收敛到一个主语名。
*
* 一句话里说「我爸」，下一句变成「她」，再下一句是助手说的「你爸」——三个人称、
* 两个视角、同一个爹。这张表试过两种用法，读数完全不同：
*
*   ① **当别名挂进召回表达式**（§58）：两边都挂，P17 工具面 146 → 146，一格未动。
*   ② **当主语坐标用**（这一版）：一个字都不进召回表达式，只决定「这条事实挂在
*      谁名下」「这个问句问的是谁」。
*
* 差别外部早就写死了：Lucene/ES 的同义词滤镜只许在索引期或查询期**选一边**展开，
* 两边都做是冗余（Solr 文档原文：expansion should be done either index-time or
* query-time, but not both）。召回侧我们已经有一份（`ALIAS_FIELD_WEIGHT` 那一列），
* 查询侧再展开一次，量下来正是 §58 那个零。
*
* 而实体解析（Zep/Graphiti）做的是另一件事：把几种叫法**并到一个节点**，之后检索
* 走节点，不走词。这张表就是那个节点的名字。
*/
const KIN_GROUPS = [
	{ subject: "父亲", forms: ["我爸", "你爸", "父亲", "爸爸", "我爹", "老爹"] },
	{ subject: "母亲", forms: ["我妈", "你妈", "母亲", "妈妈", "我妈咪"] },
	{ subject: "姐姐", forms: ["我姐", "你姐", "姐姐"] },
	{ subject: "哥哥", forms: ["我哥", "你哥", "哥哥"] },
	{ subject: "弟弟", forms: ["我弟", "你弟", "弟弟"] },
	{ subject: "妹妹", forms: ["我妹", "你妹", "妹妹"] }
];
/**
* 集合式称谓：「爸妈」一句话点了两个人。
*
* 这不是别名问题，是**基数**问题：一个词指两个节点。§58 的闭包表把它塞进
* 「父亲」组，于是「爸妈退休前干什么」只可能捞回一条；这里展开成两个主语。
*/
const KIN_PLURAL = [
	{ forms: ["爸妈", "父母", "爸和妈"], subjects: ["父亲", "母亲"] },
	{ forms: ["兄弟姐妹", "哥哥姐姐"], subjects: ["哥哥", "姐姐"] }
];
/**
* 句子里点了谁，按 `KIN_GROUPS` 收敛成主语名。
* @param text - one sentence or one query.
* @returns the subject names the text names, in table order.
*/
function kinSubjectsOf(text) {
	const out: string[] = [];
	for (const group of KIN_PLURAL) {
		if (!group.forms.some((form) => text.includes(form))) continue;
		for (const subject of group.subjects) if (!out.includes(subject)) out.push(subject);
	}
	for (const group of KIN_GROUPS) {
		if (!group.forms.some((form) => text.includes(form))) continue;
		if (!out.includes(group.subject)) out.push(group.subject);
	}
	return out;
}
/**
* 第三人称的取值规则：只收职业，而且只收已经指明主人公的句子。
*
* 为什么只做职业：`THIRD_PROFILE` 那几条（岁数、吃喝、住哪儿）用召回通道就够，
* 缺的是**谓词**——问句说「退休前干什么工作」，原话说「从社区超市理货员退下来」，
* 两边一个二元组都不共享（§58.7「第三方属性」那一行）。这不是指代问题，别名
* 解不了；能解的是把「母亲 · 职业 = 理货员」写成一个坐标。
*/
const KIN_SLOT_RULES = [
	/* 「从社区超市理货员退下来」「在纺织厂退休」 */
	{ re: /(?:从|在)([^，。；、\s]{2,12}?)(?:退下来|退休|下岗)/u, attr: "职业" },
	/* 「公交修理厂退休的钳工」——职衔跟在「退休的」后面 */
	{
		re: /(?:退休的?|退休前(?:是|当|做)?)([^，。；、\s]{1,8}?(?:师|员|工|手|长|家|医生|护士|律师|会计|司机|厨师|编辑|记者|教练|领队|队长))/u,
		attr: "职业"
	},
	/* 「现在当广场舞领队」「做小学老师」 */
	{
		re: /(?:现在)?(?:当|做|干)(?:一?[名个])?([^，。；、\s]{1,10}?(?:师|员|工|手|长|家|领队|队长|老板|店主))/u,
		attr: "职业"
	}
];
/**
* 问句这一侧：点了人、又问到属性，才去查那个人的坐标。
*
* 与 `SELF_ASK` 同一座桥，只是主语从「用户」换成问句里点到的那个人。
*/
const KIN_ASK = [
	{ ask: /(?:退休|干什么|做什么|什么工作|干的什么|职业|哪一行|做哪行|工作)/u, attr: "职业" }
];
/**
* 问句在问哪个称谓的哪个属性。
* @param query - 用户问句。
* @returns the attribute names to look up, empty when the question names nobody.
*/
function kinSlotAttrs(query) {
	if (kinSubjectsOf(query).length === 0) return [];
	const out: string[] = [];
	for (const row of KIN_ASK) if (row.ask.test(query)) out.push(row.attr);
	return out;
}
/**
* 一句话说的是哪位亲属的哪个属性。
*
* 主语两个来源，缺一不可：句子自己点了称谓（「我爸谈国华64了」），或者句子用的是
* 「她/他」而锚在近几句里（「她61了，从社区超市理货员退下来」）。两样都没有就
* 不写槽——零指代的句子太多，全收会把别人的职业挂到父亲名下，那比漏一条贵。
* @param text - one sentence.
* @param anchor - the last kinship word seen, or null.
* @param distance - how many sentences ago it was seen.
* @returns a slot triple, or undefined.
*/
function kinSlotOf(text, anchor, distance) {
	const points = kinSubjectsOf(text);
	let subject = points.length === 1 ? points[0] : void 0;
	if (subject === void 0) {
		if (anchor === null || distance > 4) return void 0;
		if (!/[她他]/u.test(text)) return void 0;
		const carried = kinSubjectsOf(anchor);
		if (carried.length !== 1) return void 0;
		subject = carried[0];
	}
	for (const rule of KIN_SLOT_RULES) {
		const match = rule.re.exec(text);
		if (match === null) continue;
		const value = slotField(match[1], SLOT_VALUE_MAX, true);
		if (value === void 0) continue;
		return {
			subject,
			attr: rule.attr,
			value
		};
	}
	return void 0;
}

/**
* The value verbs, longest alternative first so 「首次确立为」 is not read as
* 「确立为」 with a stray prefix left in the attribute.
*/
const SLOT_VERB = "首次确立为|此后确立为|随后确立为|再次确立为|确立为|调整为|改成了|改成|改为|转为|转成|换成了|换成|设成了|设为|定为|配置为";
const SLOT_RULES = [
	/*
	* Rename: the one shape whose value is another *name*. Stored under the
	* attribute 「名称」 so the closure can be rebuilt from the table itself
	* instead of a side table that would need its own migration, its own purge
	* and its own answer to "what happens when the old name is deleted".
	*/
	{
		re: /^([^\s。，；、]{1,10})\s*自\s*第\s*\d+\s*[章次][^。]{0,24}?改名为\s*([^\s。，；、]{1,10})$/u,
		pick: (m) => [m[1], "名称", m[2]]
	},
	/** 「X 的 Y 首次确立为 V」and its siblings. */
	{
		/*
		* No `$` on the value, and this is not sloppiness: the corpus writes
		* 「猎户项目 的依赖名调整为 lmdb，起因是容量评估结论」 — the value is
		* followed by a reason clause, and anchoring the end of the sentence
		* silently rejected every one of those. The value therefore stops at the
		* first punctuation mark, which is the boundary the language itself uses.
		*/
		re: new RegExp(`^([^，。；]{1,20}?)\\s*的\\s*([^，。；\\s]{2,12}?)\\s*(?:${SLOT_VERB})\\s*([^，。；]{1,40})`, "u"),
		pick: (m) => [m[1], m[2], m[3]]
	},
	/** Withdrawal: the value is the absence, which is why it is null and not "无". */
	{
		re: /^([^，。；]{1,20}?)\s*的\s*([^，。；\s]{2,12}?)\s*被撤销/u,
		pick: (m) => [m[1], m[2], null]
	},
	/** Two live values at once — a state, not a value; kept whole in the value column. */
	{
		re: /^([^，。；]{1,20}?)\s*的\s*([^，。；\s]{2,12}?)出现两种并存的取值[：:]\s*([^，。；]{1,40})/u,
		pick: (m) => [m[1], m[2], m[3]]
	},
	/** Movement: the attribute is never written, so it is supplied here. */
	{
		re: /^([^，。；]{1,20}?)\s*(?:移到了|移到|挪到了|挪到|转到了|转到)\s*([^，。；]{1,40})/u,
		pick: (m) => [m[1], "位置", m[2]]
	}
];
/**
* Clean one field of a slot triple.
* @param raw - the captured group, possibly undefined.
* @param max - the longest acceptable value.
* @param allowPronoun - whether a pronoun counts as a name (never for subjects).
* @returns the cleaned text, or undefined when it names nothing.
*/
function slotField(raw, max, allowPronoun) {
	const text = String(raw ?? "").trim().replaceAll(/\s+/gu, " ");
	if (text.length === 0 || text.length > max) return void 0;
	if (!allowPronoun && SLOT_PRONOUN.test(text)) return void 0;
	return text;
}
/**
* Read one sentence into a slot triple.
* @param text - one sentence of user speech.
* @returns `{subject, attr, value}`, or undefined when the sentence states no property.
*/
function slotOf(text) {
	const plain = String(text ?? "").trim().replace(/[。！？!?；;，,]+$/u, "");
	if (plain.length < 4 || plain.length > 220) return void 0;
	/*
	* 第一人称那组先跑：它们锚在句首或分句首，形状比 chain 那组强得多，不可能
	* 误抢——「猎户项目 的依赖名调整为 lmdb」不会以「住」开头。
	*/
	for (const rule of SELF_SLOT_RULES) {
		const match = rule.re.exec(plain);
		if (match === null) continue;
		const value = slotField(match[1], SLOT_VALUE_MAX, true);
		if (value === void 0) continue;
		return {
			subject: SELF_SUBJECT,
			attr: rule.attr,
			value
		};
	}
	for (const rule of SLOT_RULES) {
		const match = rule.re.exec(plain);
		if (match === null) continue;
		const [rawSubject, rawAttr, rawValue] = rule.pick(match);
		/*
		* Take the last segment of a nested subject (「猎户项目·缓存模块的缓存模块」
		* is 缓存模块's own slot, not the project's) and the last segment of an
		* attribute that was itself written as a possessive (「配置的依赖名」).
		* Both are the eval-assertion normalisation, kept identical on purpose:
		* the numbers this channel was chosen on were measured with it.
		*/
		const subject = slotField(String(rawSubject).split(/的|·的/u).pop(), SLOT_NAME_MAX, false);
		const attr = slotField(String(rawAttr).split(/\s*的\s*/u).pop(), SLOT_ATTR_MAX, true);
		if (subject === void 0 || attr === void 0) return void 0;
		const value = rawValue === null || rawValue === void 0 ? null : slotField(rawValue, SLOT_VALUE_MAX, true) ?? null;
		return {
			subject,
			attr,
			value
		};
	}
	return void 0;
}
/**
* The slot of one fact, model first and rules second.
*
* The model reads the sentence and the rules read it too; when the model's two
* fields are usable they win, because it saw the whole conversation rather than
* one sentence. When they are missing — an older prompt, a truncated reply, a
* sentence the model chose not to annotate — the rules still get a chance,
* which is the difference between "no slot" and "a slot that was never asked
* for".
* @param record - one fact object from the model's JSON.
* @param text - the fact text, already cleaned.
* @returns the triple, or undefined.
*/
function slotFromModel(record, text) {
	const subject = slotField(record["subject"], SLOT_NAME_MAX, false);
	const attr = slotField(record["attr"], SLOT_ATTR_MAX, true);
	if (subject !== void 0 && attr !== void 0) {
		const rawValue = record["value"];
		const value = typeof rawValue === "string" || typeof rawValue === "number" ? slotField(rawValue, SLOT_VALUE_MAX, true) ?? null : null;
		return {
			subject,
			attr,
			value
		};
	}
	return slotOf(text);
}
/**
* 一个片段里用户说过的全部话。
*
* 片段是若干轮拼起来的（`用户：…\n助手：…\n用户：…`），而这里以前只取
* `indexOf("\n助手：")` 之前的那一段——也就是**每段只有开头那一轮用户话进得了
* 抽取**。片段平均五轮，于是四轮的自我陈述、第三方信息、改口全都只活在 l0 里，
* 派生层永远不知道它们存在，检索再把 l0 当兜底也补不回来（那是「原话通道」，
* 只给指针，不成事实）。
*
* 实测：P16 的 205 轮只留下 40 条事实；问「我姐口味」时，答案那句
* 「她30了，小学体育老师，早上跑五公里，美式加双份奶，吃辣就胃疼」在第 83 轮，
* 而第 82 轮之后的话一句也没进过抽取——事实表里根本没有任何关于她口味的一行。
*
* 用户话之间用句号接起来，因为 `sentences()` 只在句末标点处切；助手那侧原样留在
* `text` 里不动，`quoteMatches` 还要拿整段去核原话。
*/
function userTurnsOf(text) {
	const raw = String(text ?? "");
	if (!raw.includes("用户：")) return raw;
	const said: string[] = [];
	let fromUser = false;
	for (const line of raw.split("\n")) {
		if (line.startsWith("用户：")) {
			fromUser = true;
			const body = line.slice(3).trim();
			if (body.length > 0) said.push(body);
			continue;
		}
		if (line.startsWith("助手：")) {
			fromUser = false;
			continue;
		}
		/*
		* 没有前缀的行是上一条的续行。同一轮里的多行都是用户说的，助手那一侧
		* 的多行都不是——之前丢掉的不只是「第二轮」，还有一轮里第 2 行往后。
		*/
		if (fromUser && line.trim().length > 0) said.push(line.trim());
	}
	return said.length === 0 ? raw : said.join("。");
}
/**
* 会话里被提到的人，挂到行的索引上。
*
* 中文叙述里第一次出现用称谓（「我姐祁岚」），之后一律用「她」。于是同一件事在
* 问句里是「我姐那口味」，在事实行里是「她30了，美式加双份奶」——二元组零交集，
* 检索不可达。这不是排序问题：候选集里压根没有那一行。
*
* 抽取时知道整段话，所以能把「这一段在说谁」记下来，挂成检索别名。别名进的是
* `text + tags + aliases` 那个索引，和实体解析在库里做的事一样：**把指代换成名字**。
* 只收称谓，不做人名识别——「我姐」在问句里的出现率远高于名字，而猜错的代价是
* 一条无关行挤进候选集，那比漏掉整件事便宜。
*/
const PERSON_ANCHOR = /我(?:的)?(?:姐|哥|弟|妹|爸|妈|爷|奶|外公|外婆|姥姥|姥爷|姨|叔|舅|姑|表哥|表姐|堂哥|堂姐|朋友|同事|老板|领导|室友|闺蜜|女友|男友|前女友|前男友|老婆|老公|爱人|儿子|女儿)/gu;
/**
* 一句「她/他」的话是不是在描述一个人，而不是在接话。
*
* 锚只说明这句在说谁，不说明这句值不值得记。「她那人听了更烦」「这周她忙」都
* 是带「她」的接话，挂上锚之后会变成一条关于姐姐的事实，然后和真正的那条
* 「美式加双份奶」抢同一个指针位——实测把姐姐那条挤到第 4 位，两次展开都轮不到。
*
* 这里只收画像句：岁数、职业、吃喝喜好、住哪儿。判据窄，但窄的代价是漏一条，
* 宽的代价是每条都进来、每条都抢位置。
*/
const THIRD_PROFILE = [
	/[她他]\s*(?:今年)?\s*\d{1,2}\s*(?:岁|了)/u,
	/[她他](?:是|在|做|干|当)[^，。！？]{0,12}(?:老师|医生|护士|律师|会计|司机|程序员|警察|学生|店主|老板|面包师|调酒师|客服|工作|上班|上学|读书|单位|公司)/u,
	/[她他](?:平时|一般|早上|晚上|每天|从来|以前|最近)?[^，。！？]{0,10}(?:吃|喝|喜欢|爱|怕|不吃|不喝|过敏|忌口|讨厌|受不了|胃)/u,
	/[她他][^，。！？]{0,8}(?:住|搬|养|叫|姓|岁)/u
];
/**
* 这条句子该挂谁的称谓。
*
* 条件有三：句子用的是「她/他」而不是称谓、称谓在近几句里出现过、且它不是这句
* 自己带来的。三条缺一条就会把「她」挂到上一段话题里那个人身上——错挂比不挂更
* 糟，因为它把一条无关行伪装成相关。
*
* `fromBefore` 是跨片段带进来的锚（`anchorAt < 0`）：它的远近由调用方按轮数管，
* 这里没有「句」可以数，所以不参与距离判断。
* @param clean - one candidate sentence.
* @param anchor - the last relation word seen, or null.
* @param distance - how many sentences ago it was seen; 0 for a carried anchor.
* @returns the alias to attach, or null.
*/
function personAlias(clean, anchor, distance) {
	if (anchor === null || distance > 4) return null;
	if (clean.includes(anchor)) return null;
	if (!/[她他]/u.test(clean)) return null;
	return anchor;
}
/**
* 这一段在说谁：往前翻几轮，最近被点名的那个称谓。
*
* 片段是切开的，而人称是连着用的。问句里的「我姐」和事实里的「她」之间隔着
* 一轮，锚只能从上一轮拿。
* @param beforeTurn - 这一段的起始轮号。
* @returns the relation word, or null.
*/
function topicAnchor(store: InstanceType<typeof MemoryStore>, identityId: string, sessionId, beforeTurn) {
	for (const row of store.userTurnsBefore(identityId, sessionId, beforeTurn, 4)) {
		const found = [...String(row.text).matchAll(PERSON_ANCHOR)].pop();
		if (found !== void 0) return found[0];
	}
	return null;
}
/**
* 情景词表：同一件事的几种说法。只在**写侧**挂，不进任何召回表达式。
*
* 这类题的形状是固定的：问句说的是「现在的情形」（明早地湿还下雨、今天又阴起、
* 店里落雨又在盘点周），库里存的是「以前定下的规矩」（雨天就按这个来、只有落雨
* 或者阴天听着才对味）。说的是同一件事，字面却几乎不相交：`下雨` 与 `雨天` 一个
* 二元组都不共享，`天阴` 与 `阴天` 是同一个词的两种词序。全卷读数里
* 「带条件或期限的偏好和边界」43.5%（10/23）就是这么掉下去的。
*
* 外部对「两侧用词不同」有明确做法，而且正好和我们已经失败过的路相反：Solr 文档
* 写 `expansion should be done either index-time or query-time, but not both`，
* 理由是索引期展开时词频统计（BM25 的 IDF）才看得到同义词。§54.5 那三轮查询扩展
* 全是负的（定位 59 → 56），§56 的单字通道也是负的——差别在于它们都往**召回表达
* 式**里加东西，候选池因此变大，而指针只有两条（§58.6 的定律）。这里一行候选也
* 不加：改的是某一行自己的索引文本，原本够不着的那一行变得够得着。
*
* 表故意小：每一组都是这六个人物里真实出现过的说法。加词就是加噪声，这类行一旦
* 变成磁铁，挤掉的是本来有字面证据的那一条。
*
* **只收情景词，不收对象词。** 第一版把「咖啡 / 美式 / 拿铁」也列了一组，想着
* 「问咖啡、记的是美式」是同义；量下来净 −2：「我从昨天起戒冰饮，只喝常温茶或者
* 热美式」被挂上咖啡这一组之后，抢到了「给我姐点咖啡和早饭」的第一条，而那题要
* 的是她自己的口味。**同义是双向的，情景不是**——「明早下雨」和「以后雨天」说的是
* 同一种情形，可以互认；「咖啡」和「美式」是上下位，认了就会把「我喝什么」当成
* 「别人该喝什么」。所以晨练、听歌、咖啡这三组全部撤掉，只留天气、天色、时段。
*
* `雨夜` 试过，撤回了（§65.3）。它补进去之后 `P16-CASE-batch-whisky/d15` 确实从
* 0 变成全中，可同一人物的 d45（问句里就有「雨夜」）**从全中掉成 0**：组别名是
* 双向扩散的，#13 拿到「雨夜」的同时，「只有落雨或者阴天听着才对味」也拿到了，
* 而它是另一个人的行。净 +1/−1，按「两边都必须走」的规矩不算数。
*
* 结论与上面那条一致：**同义是双向的，磁铁不分人物**。真正该修的不是词表，是闸门
* 拿整句比例当判据（§65.4）。
*/
const CONDITION_GROUPS = [
	["下雨", "落雨", "雨天", "地湿", "淋雨", "下过雨"],
	["阴天", "天阴", "阴起"],
	["半夜", "夜里", "深夜", "熬夜"]
];
/**
* 一句话是不是「规矩」：有条件、有例外。
*
* 只有这一种句子配拿上面那张表。否则「今天下雨了」也会挂上「雨天」——那是天气
* 报告，不是下次该怎么做的依据，挂在它上面只会让无关的轮挤进候选。
*/
const RULE_MARK = /(只有|除了|以后|要是|如果|除非|只要|平时|通常|一律|从来|不过|反倒|当周|就按|只喝|只跑|只放)/u;
/**
* 这句话让同组里另外几种说法也能找到它。
* @param text - one candidate sentence.
* @returns the sibling surface forms the row is currently unreachable by.
*/
function conditionAliases(text) {
	const out: string[] = [];
	for (const group of CONDITION_GROUPS) {
		if (!group.some((form) => text.includes(form))) continue;
		for (const form of group) if (!text.includes(form)) out.push(form);
	}
	return out;
}
/**
* 原话直陈的事实在库里的置信度。
*
* 它的唯一作用是跟 `retrieval.unconfirmedBelow`（默认 `.6`）比，决定渲染时要不要
* 在行尾加「待确认」。这一段抽出来的每一条都是用户原话的截断——`body` 只由
* `userTurnsOf(text)` 的分句拼成，`clip(body, 200)` 之后仍是原话——所以它属于
* 「亲口说的」，不属于「推断的」。取 `.8` 与抽取提示里给模型的默认值一致，
* `unconfirmedBelow` 那条线只留给模型那一路自己报低分的事实。
*/
const STATED_CONFIDENCE = .8;
/** One fact candidate the rule path proposed, before judgements are applied. */
interface RuleCandidate {
	text: string;
	kind: string;
	quote: string;
	ttl: string | null;
	confidence: number;
	aliases: string[];
	aliasLimit: number;
	slot: { subject: string; attr: string; value: string | null } | undefined;
}
/** Rule-only extraction, used without a model or after a model failure. */
function extractWithRules(text: string, domain: string, locale: EngineConfig["locale"], now = Date.now(), timeZone: string | null = "UTC", priorAnchor: string | null = null) {
	const reading = readEmotion(text);
	const userPart = userTurnsOf(text);
	const candidates: RuleCandidate[] = [];
	const seen: string[] = [];
	let anchor = priorAnchor;
	let anchorAt = -1;
	let sentenceIndex = -1;
	/** 上一分句，只在「这一句以连接词开头、前一句又够短」时拿来拼接（见 `carried`）。 */
	let previousClause: string | null = null;
	for (const sentence of sentences(userPart)) {
		sentenceIndex++;
		const clean = sentence.trim();
		const carriedFrom = previousClause;
		previousClause = clean.length > 0 && clean.length <= 60 ? clean : null;
		for (const match of clean.matchAll(PERSON_ANCHOR)) {
			anchor = match[0];
			anchorAt = sentenceIndex;
		}
		if (clean.length < 6 || clean.length > 220) continue;
		if (containsSecret(clean)) continue;
		/*
		* 「值得留」这张表全是第一人称的：`我叫…`、`我今年…岁`、`我昨天把…`。
		*
		* 于是「她30了，小学体育老师，早上跑五公里，美式加双份奶，吃辣就胃疼」
		* 一句也过不去——它是用户主动交代的、以后一定会被问到的第三方画像，可它
		* 的主语不是「我」。全卷读数的形状正是这个：生日 100%、偏好 87%，而第三方
		* 事实 75.9%、带条件的偏好 47.8%——差的那一截全在「别人的事」上。
		*
		* 判据借锚，不另加词表：这句话的「她/他」能在近几句里落回一个具体称谓，
		* 且它是一句画像（`THIRD_PROFILE`）。两段缺一不可——只有锚，接话也进得来，
		* 实测会把真正的答案挤到第 4 位；只有画像，不知道是谁。
		*/
		const anchorAlias = personAlias(clean, anchor, anchorAt < 0 ? 0 : sentenceIndex - anchorAt);
		const profile = anchorAlias === null ? false : THIRD_PROFILE.some((pattern) => pattern.test(clean));
		/*
		* 能读成槽的句子就是有用的句子。
		*
		* `looksWorthKeeping` 那张表全是第一人称的（「我叫…」「我住…」），而口语
		* 里主语是省掉的：「写悬疑的，住哈尔滨」一个标记也不命中，于是这句话既
		* 不成事实、也不进槽——「我住哪个城市」在库里连一个坐标都没有。
		*
		* 槽规则本身就是判据，而且比那张表严：它要求一个显式的值与属性。所以这
		* 里不是把门槛放宽，是换了一条更窄、更具体的入口。
		*/
		const slot = kinSlotOf(clean, anchor, anchorAt < 0 ? 0 : sentenceIndex - anchorAt) ?? slotOf(clean);
		/*
		* 规矩句是这类问题的答案本身，不该再过一遍第一人称的那张表。
		*
		* 「我只有雨夜喝一小杯泥煤威士忌，最多两指，当周有早班或者盘点就不碰」一个
		* `looksWorthKeeping` 的标记也不命中（那张表收的是「我叫」「我喜欢」这种开头），
		* 于是这句既是事实层里没有、也没进槽——问「店里落雨又在盘点周，我喝泥煤的
		* 规矩」时，它连候选集都不在。判据比那张表窄：既要有条件词，又要有情景词。
		*/
		const ruleShape = RULE_MARK.test(clean) && conditionAliases(clean).length > 0;
		/*
		* 一个句号里往往只放得下一半。
		*
		* 「算了，不跑西湖了，改在楼道里拉伸；以后雨天就按这个来」——**动作在前一句，
		* 条件在后一句**。单独留后一句，存下来的是「雨天就按这个来」，问「我定的晨练
		* 法是什么」仍然答不出；单独留前一句，它一个条件词都没有。这和外部的
		* decontextualization 是同一件事（DAPR：过半检索失败源于切块丢上下文），只是
		* 我们的切块单位是分句。
		*
		* 只在「这一句自己带了连接词开头」时往上接，且前一句要短——这两条限制的是
		* 错接：把上一句随便什么话接到规矩上，比漏一条贵。
		*/
		const carried = ruleShape && carriedFrom !== null && /^(?:以后|要是|如果|只要|除非|除了|但凡)/u.test(clean);
		const body = carried ? `${carriedFrom.replace(/[；;，,]$/u, "")}；${clean}` : clean;
		if (slot === void 0 && (anchorAlias === null || !profile) && !ruleShape) {
			if (!looksWorthKeeping(clean)) continue;
		}
		if (seen.some((existing) => jaccard(existing, body) > .6)) continue;
		seen.push(body);
		const kind = parseKind(void 0, body);
		/*
		* 规矩句带上情景词的同组说法。`aliasLimit` 要跟着放大：默认三条会把
		* 「雨天 落雨 雨夜 地湿」截掉一半，§58.2 那次「爸妈被截」就是同一个坑。
		*/
		const siblings = ruleShape ? conditionAliases(body) : [];
		const aliases = anchorAlias === null ? siblings : [anchorAlias, ...siblings];
		candidates.push({
			text: clip(body, 200),
			kind,
			/*
			* D1-F3：规则路径也要给引文。
			*
			* `body` 逐字来自 `userTurnsOf(segment.text)` 切出的句子，也就是
			* 只可能落在 `用户：` 行上。以前这里没有 quote，于是「谁说的」在
			* 写入侧彻底没有记录，读取侧只能整片当未确认——规则路径明明是结构
			* 上最干净的来源，却连一条计划都留不下来。给上引文之后，定位器能把
			* 它落回 `l0` 的 user 行，`promisor` 才有证据可写。
			*
			* 长度与模型路径的引文上限一致（60 字）：两边进的是同一个定位器，
			* 判据不该因为来源不同而不同。
			*/
			quote: clip(body, 60),
			ttl: hasTemporal(body, now, timeZone) ? body : null,
			/*
			* 这里曾经写死 `.55`，于是每一条都低于 `unconfirmedBelow` 的 `.6`，
			* 渲染时全被标成「待确认」。Benchmark 2.1 上量过：M01 三百八十五条
			* 事实，注入块事实行里带这个标记的比例 96.6%（975/1009 行），也就是
			* 它一条也没筛掉，只是给每一行都加了一句「这是推断的，不是他说的」，
			* 而那一行恰恰是用户的原话。协议里对应的那句会把手里的原话降级成
			* 线索，该直说的地方变成对冲——同一轮判分里 `over_hedged` 命中 33 次。
			*/
			confidence: STATED_CONFIDENCE,
			aliases,
			aliasLimit: Math.min(8, Math.max(3, aliases.length)),
			slot
		});
		/*
		* 六条，不是三条。
		*
		* 这个上限是按「一段一轮」定的，一段话只有一个开头。现在一段里的每一轮都
		* 进来，六条会在中段截断，后面的轮次等于回到从前的样子——被截掉的正是
		* 「后来」那一半。`looksWorthKeeping` 已经挡掉了闲话，放宽到十条只是让
		* 一道题需要的两句话有机会同时活下来。
		*/
		if (candidates.length >= 10) break;
	}
	const parts = sentences(userPart);
	const firstUser = parts[0] ?? userPart;
	/*
	* `domain` stays in the signature because the caller still passes it, but it
	* no longer goes into the title: a prefix like 「技术·」 is the same on every
	* block from one day and tells a reader nothing about which project the block
	* belongs to.
	*/
	return {
		title: episodeTitle(parts, firstUser),
		summary: episodeSummary(parts, userPart),
		aliases: [] as string[],
		facts: candidates,
		emotion: reading,
		impression: null as { text: string; quote: string | null } | null,
		diary: null as string | null,
		fromModel: false
	};
}
/**
* Whether a sentence carries a deadline, asked of the resolver that will parse
* it rather than of a second hand-written list. The two lists drifted apart
* once already: `parseDue` learned 下个月五号 and the fallback never knew.
*
* `recurring` sentences are excluded — the fallback has no model to tell a
* habit from a deadline, and 「每周一」 must not become one date.
* @param text - a candidate sentence.
* @param now - when the segment was said.
* @param timeZone - the conversation's zone.
*/
function hasTemporal(text, now, timeZone) {
	if (/每(?:天|日|个?(?:周|星期|礼拜|月|年))/u.test(text)) return false;
	return parseDue(text, now, timeZone) !== void 0;
}
/**
* Turn one parsed reply into the extraction the caller expects.
*
* Shared by the single-segment path and the batch path on purpose. Two copies
* of this field-by-field validation would drift, and the drift would be
* invisible: both paths return the same shape, so a field dropped on one side
* reads as 「the model stopped producing it」 rather than as a bug here.
*
* @param json - the parsed reply for one segment.
* @param segment - the segment it came from (carries the emotion fallbacks).
* @param text - that segment's text, used for the sentence-based fallbacks.
* @param aliasLimit - how many retrieval aliases to keep per fact.
* @param requireQuote - drop facts whose excerpt is missing or absent from
*   `text`. Batch mode only; see the call site for why it is safe to enforce
*   there and not on the single-segment path.
* @returns the extraction, with `fromModel: true`.
*/
function extractionFromJson(json, segment: { text: string; salience: number; valence: number; arousal: number }, text, aliasLimit, requireQuote) {
	const factsRaw = Array.isArray(json["facts"]) ? json["facts"] : [];
	const facts = [];
	for (const raw of factsRaw) {
		if (typeof raw !== "object" || raw === null) continue;
		const record = raw;
		const factText = asString(record["text"]).trim();
		if (factText.length < 4 || factText.length > 240) continue;
		if (containsSecret(factText)) continue;
		const quoteRaw = typeof record["quote"] === "string" ? record["quote"].trim() : "";
		/*
		* Batch mode only. The source text of this segment sits in the same
		* prompt as every other segment, so an excerpt that cannot be found in
		* it is not a formatting slip — it is the shape a composed fact takes
		* when the model is reading several episodes at once. DAIR measured
		* precisely this: recall holds at small batches and then collapses
		* (50% → 60% → 2.8%), and the failures were inventions rather than
		* abstentions. A fact invented here is written to the long-term store
		* and will be served as a memory of a past that never happened.
		*
		* Not applied to the single-segment path: there the same test is
		* already recorded (`quoteVerified`), and enforcing it there would
		* change behaviour that four benchmark suites currently pin.
		*/
		if (requireQuote) {
			if (quoteRaw.length < 4) continue;
			if (quoteMatches(quoteRaw, text) === false) continue;
		}
		facts.push({
			text: factText,
			kind: parseKind(record["kind"], factText),
			ttl: typeof record["ttl"] === "string" && record["ttl"].trim().length > 0 ? record["ttl"] : null,
			confidence: Math.max(0, Math.min(1, asNumber(record["confidence"], .75))),
			/*
			* The excerpt, kept as the model wrote it. Checked later against
			* the segment (`applyCandidate`), never fixed up here: rewriting
			* it would hide exactly the thing the check exists to see.
			*/
			quote: quoteRaw.length > 0 ? clip(quoteRaw, 80) : null,
			aliases: cleanAliases(record["aliases"], aliasLimit),
			slot: slotFromModel(record, factText)
		});
		if (facts.length >= 10) break;
	}
	const emotionRaw = typeof json["emotion"] === "object" && json["emotion"] !== null ? json["emotion"] : {};
	const modelEmotion = {
		salience: asNumber(emotionRaw["salience"], segment.salience),
		valence: asNumber(emotionRaw["valence"], segment.valence),
		arousal: asNumber(emotionRaw["arousal"], segment.arousal)
	};
	/*
	* A model that answers with an empty title used to get the bare domain
	* name, so every block from one afternoon shared a title and could not be
	* told apart. Fall back to the same sentence-based title the rule path
	* uses instead.
	*/
	const givenTitle = asString(json["title"]).trim();
	const givenSummary = asString(json["summary"]).trim();
	const fallbackParts = sentences(text);
	/*
	* D1-F3-R2：印象读成「一句 + 引文」，不再是一个裸字符串。
	*
	* 三种输入都接：
	*   - `{"text","quote"}` —— 本轮要求的形状，交给写入口核引文；
	*   - 裸字符串 —— 旧格式，或者模型没按形状写：**留着 text 但没有 quote**，
	*     写入口会按「无证据」拒收。在这里丢掉它就等于悄悄改行为，也不留痕迹；
	*   - 别的（数字、数组、null）—— 当作没写。
	*/
	const impressionRaw = json["impression"];
	let impression: { text: string; quote: string | null } | null = null;
	if (typeof impressionRaw === "string" && impressionRaw.trim().length > 0) impression = {
		text: clip(impressionRaw.trim(), 120),
		quote: null
	};
	else if (typeof impressionRaw === "object" && impressionRaw !== null && !Array.isArray(impressionRaw)) {
		const impressionText = asString(impressionRaw["text"]).trim();
		if (impressionText.length > 0) impression = {
			text: clip(impressionText, 120),
			quote: typeof impressionRaw["quote"] === "string" && impressionRaw["quote"].trim().length > 0 ? clip(impressionRaw["quote"].trim(), 80) : null
		};
	}
	return {
		title: givenTitle.length > 0 ? clip(givenTitle, EVENT_TITLE_MAX) : episodeTitle(fallbackParts, text),
		summary: givenSummary.length > 0 ? clip(givenSummary, 200) : episodeSummary(fallbackParts, segment.text),
		aliases: cleanAliases(json["aliases"], Math.min(aliasLimit, 3)),
		facts,
		emotion: blendEmotion({
			salience: segment.salience,
			valence: segment.valence,
			arousal: segment.arousal,
			cues: []
		}, modelEmotion),
		impression,
		diary: typeof json["diary"] === "string" && json["diary"].trim().length > 0 ? clip(json["diary"].trim(), 160) : null,
		fromModel: true
	};
}
/** Ask the model to extract one episode, with a hard timeout. */
async function extractWithModel(deps: ConsolidateDeps, text, identity: IdentityRow, segment: { text: string; salience: number; valence: number; arousal: number }) {
	if (deps.llm === void 0) return void 0;
	if (!deps.canUseLlm(identity.id)) return void 0;
	const aliasLimit = deps.config.consolidation.aliasCount;
	const prompt = extractPrompt(text, deps.config.locale, { user: identity.name }, aliasLimit);
	try {
		const reply = await withTimeout((signal) => deps.llm({
			system: EXTRACT_SYSTEM,
			prompt,
			provider: deps.route?.provider,
			model: deps.route?.model,
			/*
			* 1200, not 900: every fact now carries a `quote`, so the same 8 facts
			* need roughly a third more output tokens than before. A reply cut off
			* mid-JSON fails to parse, and a failed parse drops the whole segment
			* to the rule path — the failure mode is silent memory loss, not a
			* visible error. This is a ceiling, not a spend.
			*/
			maxTokens: 1200,
			signal
		}), deps.config.consolidation.itemTimeoutSeconds * 1e3, deps.signal);
		deps.recordUsage(identity.id, 1, Math.ceil(prompt.length / 3), Math.ceil(reply.text.length / 3));
		const json = parseJsonReply(reply.text);
		if (json === void 0) return void 0;
		return extractionFromJson(json, segment, text, aliasLimit, false);
	} catch {
		return;
	}
}
/**
* Ask the model to extract several episodes in one call.
*
* The saving is on the prompt side, not the output side: the rules block is
* roughly 2,000 characters and dominates a short episode, so N episodes in one
* call pay for it once instead of N times. Everything here that is not the
* prompt exists to keep that saving from turning into silent memory loss.
*
* Three mechanical checks, each aimed at a failure that has been measured
* elsewhere and each of which fails silently without it:
*
* 1. **One line per episode.** A truncated reply loses the tail, not the file
*    (see `parseJsonLines`). With one array, a cut-off reply loses everything.
* 2. **Reconcile the segment numbers.** A model that drops a whole episode
*    returns perfectly valid JSON and raises nothing; bigiron measured 25 ids
*    vanishing out of 3,031 prompts that way, 9.1%, every reply well-formed.
 *   The caller retries whatever is missing here one episode at a time.
* 3. **An unknown segment number is discarded, not guessed.** Guessing which
*    episode a stray line belongs to is the one error reconciliation cannot
*    see, because the count still adds up.
*
* `recordUsage` counts **one** call, which is the point; the per-episode path
* counts one per episode.
* @param deps - store, config, clock, model bridge.
* @param batch - the episodes, in order; index + 1 is the segment number.
* @param identity - whose memory and whose daily allowance.
* @returns a map from batch index to extraction, missing entries for the
*   episodes the model did not answer for.
*/
async function extractBatchWithModel(deps: ConsolidateDeps, batch: { text: string; salience: number; valence: number; arousal: number }[], identity: IdentityRow) {
	if (deps.llm === void 0) return void 0;
	if (!deps.canUseLlm(identity.id)) return void 0;
	const aliasLimit = deps.config.consolidation.aliasCount;
	const prompt = extractBatchPrompt(batch.map((segment) => segment.text), deps.config.locale, { user: identity.name }, aliasLimit);
	try {
		const reply = await withTimeout((signal) => deps.llm({
			system: EXTRACT_SYSTEM,
			prompt,
			provider: deps.route?.provider,
			model: deps.route?.model,
			/*
			* 1,200 per episode, capped. The cap matters more than the product:
			* 8 × 1,200 = 9,600 is a ceiling the provider may simply refuse, and
			* most episodes carry no facts at all (0.12 per episode in a real
			* store), so the realistic reply is a fraction of this. A reply that
			* does get cut still loses only its tail — and the tail is exactly
			* what reconciliation picks up.
			*/
			maxTokens: Math.min(1200 * batch.length, 6e3),
			signal
		}), deps.config.consolidation.itemTimeoutSeconds * 1e3, deps.signal);
		deps.recordUsage(identity.id, 1, Math.ceil(prompt.length / 3), Math.ceil(reply.text.length / 3));
		const out = /* @__PURE__ */ new Map();
		for (const row of parseJsonLines(reply.text)) {
			const seg = asNumber(row["seg"], 0);
			if (!Number.isInteger(seg) || seg < 1 || seg > batch.length) continue;
			if (out.has(seg - 1)) continue;
			const segment = batch[seg - 1];
			/*
			* `true`: excerpts are enforced here, unlike on the single-episode
			* path. See `extractionFromJson` for why the same test is recorded
			* but not enforced there.
			*/
			out.set(seg - 1, extractionFromJson(row, segment, segment.text, aliasLimit, true));
		}
		return out;
	} catch {
		return;
	}
}
/** Find up to five nearest existing facts for each candidate (Q24/Q25: Top-5, loose). */
function findNeighbours(store: InstanceType<typeof MemoryStore>, identityId: string, candidates) {
	const map = /* @__PURE__ */ new Map();
	candidates.forEach((candidate, index) => {
		const match = compileMatch(candidate.text);
		if (match === void 0) {
			map.set(index, []);
			return;
		}
		const hits = store.searchFacts(identityId, match, 5).filter((hit) => jaccard(hit.text, candidate.text) >= .12);
		map.set(index, hits);
	});
	return map;
}
/** Rule judgement against neighbours. */
function judgeWithRules(candidate: { text: string; ttl: string | null }, neighbours, segmentSalience) {
	let best;
	let bestScore = 0;
	for (const fact of neighbours) {
		const score = jaccard(candidate.text, fact.text);
		if (score > bestScore) {
			bestScore = score;
			best = fact;
		}
	}
	const own = readEmotion(candidate.text).salience;
	const salience = Math.max(own, segmentSalience * .6);
	if (best === void 0 || bestScore < .45) return {
		relation: "unrelated",
		target: null,
		salience,
		ttl: candidate.ttl
	};
	const negationFlip = /(?:不|没|别|never|not)/iu.test(candidate.text) !== /(?:不|没|别|never|not)/iu.test(best.text);
	const numbersDiffer = numbersOf$1(candidate.text).join(",") !== numbersOf$1(best.text).join(",");
	if (negationFlip || numbersDiffer && bestScore >= .5) return {
		relation: "contradicts",
		target: best.id,
		salience,
		ttl: candidate.ttl
	};
	if (bestScore >= .8) return {
		relation: "duplicate",
		target: best.id,
		salience,
		ttl: candidate.ttl
	};
	return {
		relation: "update",
		target: best.id,
		salience,
		ttl: candidate.ttl
	};
}
function numbersOf$1(text) {
	return text.match(/\d+/gu) ?? [];
}
/** Ask the model for the four judgements in one call (Q54). */
async function judgeWithModel(deps: ConsolidateDeps, identity: IdentityRow, candidates, neighbours, segmentSalience) {
	if (deps.llm === void 0 || !deps.canUseLlm(identity.id) || candidates.length === 0) return void 0;
	const prompt = judgePrompt(candidates, neighbours);
	try {
		const reply = await withTimeout((signal) => deps.llm({
			system: JUDGE_SYSTEM,
			prompt,
			provider: deps.route?.provider,
			model: deps.route?.model,
			maxTokens: 600,
			signal
		}), deps.config.consolidation.itemTimeoutSeconds * 1e3, deps.signal);
		deps.recordUsage(identity.id, 1, Math.ceil(prompt.length / 3), Math.ceil(reply.text.length / 3));
		const json = parseJsonReply(reply.text);
		if (json === void 0 || !Array.isArray(json["results"])) return void 0;
		const results = /* @__PURE__ */ new Map();
		for (const raw of json["results"]) {
			if (typeof raw !== "object" || raw === null) continue;
			const record = raw;
			const index = asNumber(record["index"], -1);
			if (index >= 0) results.set(index, record);
		}
		return candidates.map((candidate, index) => {
			const record = results.get(index);
			if (record === void 0) return judgeWithRules(candidate, neighbours.get(index) ?? [], segmentSalience);
			const relation = asString(record["relation"]);
			const target = typeof record["target"] === "number" ? record["target"] : null;
			const valid = relation === "duplicate" || relation === "update" || relation === "contradicts" || relation === "unrelated";
			return {
				relation: valid ? relation : "unrelated",
				target: valid ? target : null,
				salience: Math.max(0, Math.min(1, asNumber(record["salience"], segmentSalience))),
				ttl: typeof record["ttl"] === "string" && record["ttl"].trim().length > 0 ? record["ttl"] : candidate.ttl
			};
		});
	} catch {
		return;
	}
}
/** The user explicitly corrected the assistant; the old fact becomes disputed (Q34). */
function correctionMarker(text) {
	return /(?:不对|不是这样|记错了|我说的是|纠正|更正|我改主意|actually|that's wrong|i said)/iu.test(text);
}
/** 中文数字用现成的 `clockNumber`（它就在这个文件里，认得「十」「十二」「二十三」）。 */
/**
* 单个数字字后面跟这些字时，它是词的一部分，不是数量。
* 「一下」「一起」「一样」里的「一」数不出东西来；「二号」「十号」里的要数。
*/
const THIN_NUMERAL = new Set([
	"一下", "一起", "一样", "一点", "一些", "一直", "一定", "一时", "一边", "一般",
	"一块", "一口", "一头", "一眼", "一阵", "一遍", "一场", "一条", "一位", "一年",
	"一天", "一句", "一件", "一次", "一个", "一半", "一日", "两下", "两句"
]);
/**
* Every number a text carries, as integers.
*
* 「下个月十号」 and 「下个月10号」 have to compare equal, or the correction can
* never find the sentence it corrects — that is exactly the case this exists
* for. Chinese numerals are read rather than skipped: a correction spoken out
* loud almost always uses them.
*
* A single numeral character is kept unless the next character turns it into a
* word — 「二号」 counts, 「一下」 does not. Dropping every single character was
* the first version, and it silently made 「二号记岔了」 unreadable.
*/
function numbersIn(text) {
	const source = String(text);
	const out: number[] = [];
	for (const match of source.matchAll(/\d+/gu)) out.push(Number(match[0]));
	for (const match of source.matchAll(/[零〇一二两三四五六七八九十]+/gu)) {
		const run = match[0];
		if (run.length === 1) {
			const tail = source.slice(match.index + 1, match.index + 2);
			if (THIN_NUMERAL.has(run + tail)) continue;
		}
		const value = clockNumber(run);
		if (value !== null) out.push(value);
	}
	return out;
}
/**
* The value a sentence says it is replacing, if the sentence says so.
*
* Two shapes, both self-corrections (the user correcting the user). They are
* kept apart from `correctionMarker`, which is the user telling *us* we got it
* wrong — that one leaves the old fact `disputed`, because we may have
* misheard. Here the old value is named out loud, so it can be retired.
*
* - 「我原来一直以为是下个月十号」 — the old value follows the marker
* - 「十号记岔了」 — the old value precedes it
*
* A shape without a number is not returned: the number is what makes the
* target findable, and a correction we cannot point at is one we must not
* act on. Returns `null` when this is not a self-correction.
*/
function correctionFlip(text) {
	const source = String(text);
	const after = /(?:原来|原先|之前|本来|一开始|上回|上次|最早)[^，。；\n]{0,10}?(?:以为|说成|记成|写成|记得是|说的是|是)\s*([^，。；\n]{2,16})/u.exec(source);
	if (after !== null && numbersIn(after[1]).length > 0) return after[1].trim();
	const before = /([^，。；\n]{2,16}?)(?:记岔了|记错了|说错了|看错了|搞错了|数错了)/gu;
	for (const hit of source.matchAll(before)) {
		if (numbersIn(hit[1]).length > 0) return hit[1].trim();
	}
	return null;
}
/** 两句共享的实词二元组个数，用来挡住「十号」这种只共享一个词的对。 */
function sharedBigrams(a, b) {
	const left = new Set(tokensOf(a));
	const right = new Set(tokensOf(b));
	let shared = 0;
	for (const token of left) if (token.length >= 2 && right.has(token)) shared++;
	return shared;
}
/**
* Find the row a self-correction is replacing.
*
* The judge cannot do this: it compares wording, and a correction is the case
* where the wording is *deliberately* different (「下个月10号」 → 「这个月28号」,
* two shared bigrams out of twelve). `findNeighbours` sees nothing, the judge
* says `unrelated`, and the old row stays `active` — measured on the 2.1
* corpus, that is what leaves two contradicting dates with equal authority.
*
* So the lookup goes through the correction itself: the sentence names the old
* value, and that name is what gets searched. Three guards, all required —
* a number in common, at least two shared bigrams, and not the candidate
* itself. Without the second guard 「十号记岔了」 retires 「物业费每月十号交」.
*
* @param store - the fact store.
* @param identityId - whose facts.
* @param text - the raw sentence that may carry a correction.
* @param candidateText - what is being written now, never its own target.
* @returns the row to retire, or `undefined` when nothing is confidently it.
*/
function findRevisionTarget(store: InstanceType<typeof MemoryStore>, identityId: string, text, candidateText) {
	const flip = correctionFlip(text);
	if (flip === null) return void 0;
	/*
	* The row being written may *be* the old value, quoted back — the extractor
	* splits one sentence into several facts, and 「我原来一直以为是下个月十号」
	* comes out as a fact of its own. That fact is the thing being corrected,
	* not a correction; letting it look for a target had it retire the user's
	* *moving* plan, which also said 「下个月10号」. Measured on M01's replay:
	* `#181` superseded `#28`.
	*
	* The test is "does this row carry a value that is not the old one". A row
	* that only quotes the old value has nothing to replace anything with, and
	* that holds on both paths — `memory_write` hands in the whole sentence,
	* which carries both numbers, so it still gets through.
	*/
	const oldNumbers = new Set(numbersIn(flip));
	if (!numbersIn(candidateText).some((value) => !oldNumbers.has(value))) return void 0;
	/*
	* OR, not AND. The old value is named in the user's words, and those words
	* are precisely what the stored row does *not* say verbatim — `#85` holds
	* 「下个月10号」 while the correction says 「下个月十号」. Requiring every
	* bigram would reject the one row this exists to find, which is the same
	* failure `findNeighbours` has; the guards below do the narrowing instead.
	*/
	const match = compileLooseMatch(flip, 12);
	if (match === void 0) return void 0;
	const want = numbersIn(flip);
	if (want.length === 0) return void 0;
	let best;
	let bestScore = 0;
	for (const hit of store.searchFacts(identityId, match, 8)) {
		if (hit.text === candidateText) continue;
		const got = numbersIn(hit.text);
		if (!want.some((value) => got.includes(value))) continue;
		/*
		* The second guard has two shapes, because the old value can be a whole
		* phrase (「下个月十号」) or a bare ordinal (「二号」). A phrase carries
		* enough bigrams to stand on its own; a bare ordinal does not, so it needs
		* the new sentence to agree with the old row independently. Without that
		* second opinion 「十号记岔了」 retires 「物业费每月十号交」, which shares
		* exactly one bigram — the number — and nothing else.
		*/
		const shared = sharedBigrams(flip, hit.text);
		if (shared < 2 && (flip.length > 3 || sharedBigrams(candidateText, hit.text) < 3)) continue;
		const score = shared + jaccard(flip, hit.text);
		if (score > bestScore) {
			bestScore = score;
			best = hit;
		}
	}
	return best;
}
/**
* How a newly stated deadline meets the one already stored.
*
* Four outcomes, and only one of them is safe to apply silently:
*
* - `fill`   — nothing was stored; there is nothing to contradict
* - `same`   — the same window, said twice
* - `refine` — the new window sits inside the old one ("下周" → "下周一")
* - `shift`  — the new window moved somewhere else entirely
*
* `refine` and `shift` both overwrite a date the user already gave us. Both get
* staged and asked, because a silently overwritten deadline is the worst kind
* of wrong: it renders later with full confidence on the wrong day, and nothing
* in the block hints that the day was ever in doubt. A refinement is not
* automatically safe just because it fits inside the old window — the old
* window may be the one the user actually meant.
*
* @param target - the stored fact.
* @param next - the newly resolved window, if the sentence carried one.
* @param timeZone - the conversation's zone, for reading a legacy row's start.
* @returns which of the four cases this is.
*/
function reconcileDue(target, next, timeZone) {
	if (next === void 0 || target.expiresAt === null) return next === void 0 ? "same" : "fill";
	// Rows written before due windows existed only have an end; treat the day
	// it ends on as the interval, so an old fact can still be refined.
	const oldFrom = target.dueFrom ?? startOfLocalDay(target.expiresAt, timeZone);
	if (oldFrom === next.from && target.expiresAt === next.to) return "same";
	if (next.from >= oldFrom && next.to <= target.expiresAt) return "refine";
	return "shift";
}
/**
* Who a candidate is judged against, and what the verdict means for it.
*
* The judge compares wording, and a value change is the case where wording is
* *almost* identical — 「依赖名是 lmdb」 and 「依赖名是 badger」 differ by one
* token — so it says "update", and `updateFactText` overwrites the row. That
* is right for a restatement and wrong for a change: after the second one the
* store holds the current value and no memory that the value ever changed, so
* 「改过几次」 has nothing to list. Measured on a corpus of 853 property
* statements, this — not the ranking — is why the chains were short.
*
* Same value → the judge keeps its say, and a restatement merges. Different
* value → supersede, and the old row stays on as the chain's previous link.
* A segment that has already been applied is a retry, not a change.
*
* Shared by the consolidation path and `memory_write`, because a chain that
* only holds together when a model happened to be available is not a chain.
* @param store - the fact store.
* @param identityId - whose facts.
* @param candidate - the candidate, possibly carrying a slot.
* @param judgement - the judge's verdict.
* @param segmentL0 - the l0 id this candidate came from, if any.
* @returns the row to compare against, and the relation to act on.
*/
function judgeAgainst(store: InstanceType<typeof MemoryStore>, identityId: string, candidate, judgement, segmentL0) {
	let target = judgement.target === null ? void 0 : store.getFact(judgement.target);
	let relation = judgement.relation;
	const slot = candidate.slot;
	if (slot === void 0) return {
		target,
		relation
	};
	if (target === void 0 || target.subject !== slot.subject || target.attr !== slot.attr) {
		const head = store.slotHead(identityId, slot.subject, slot.attr);
		if (head !== void 0 && head.id !== target?.id) target = head;
	}
	if (target !== void 0 && target.subject === slot.subject && target.attr === slot.attr && (segmentL0 === null || !(target.sourceIds ?? []).includes(segmentL0)) && (slot.value ?? null) !== target.value) relation = "contradicts";
	return {
		target,
		relation
	};
}
/** Apply one judged candidate to the store. */
function applyCandidate(input) {
	const { store, config, identity, candidate, judgement, segment, timezone, now } = input;	const salience = Math.max(0, Math.min(1, judgement.salience));
	const ttlPhrase = judgement.ttl ?? candidate.ttl;
	/*
	* A deadline belongs to a promise, not to a memory. 「今天我把车卖了」 is a
	* finished fact; hanging today's window on it would have the block print
	* 「已到期」 from tomorrow on, and maintenance would decay the fact for
	* having kept its word. Only plans carry a window — everything else keeps
	* the phrase in `evidence` and nothing else.
	*/
	const due = ttlPhrase === null || candidate.kind !== "plan" ? void 0 : parseDue(ttlPhrase, segment.startedAt, timezone);
	/*
	* D1-F3：先判主体，再判去向。
	*
	* `located` 是这一段里「引文落在哪几行、那几行是谁说的」，用 `l0.role` 判。
	* 它必须先算出来：下面的「规矩句进偏好区」是一条不可逆的分流，主体没确认的
	* 要求一旦进了偏好区，就会进常驻块、进画像，比一条普通事实错得更远。
	*/
	/*
	* 行只取一次：一段里往往有好几条候选（规则路径最多 10 条），每条都查一遍
	* 等于把同一个区间读十次。段对象是这一轮临时造出来的，挂在上面的缓存活不过
	* 一次整合，不需要失效逻辑。
	*/
	const l0Rows = segment.__speakerRows ?? (segment.__speakerRows = store.l0RowsBetween(segment.l0From, segment.l0To));
	const located = locateSpeakers(l0Rows, candidate.quote);
	/*
	* 引文核对提前到这里算：`update` 分支要用「新文本自己那份证据」重写归属，
	* 而它比 `created` 分支先返回。同一个 `excerpt`、同一段文本，判的是同一件事，
	* 提前不影响结论。
	*/
	const excerpt = typeof candidate.quote === "string" ? clip(candidate.quote, 60) : candidate.quote;
	const quoteCheck = quoteMatches(excerpt, segment.text);
	/*
	* D1-F3-R1：偏好区的闸门要管**所有**偏好形态，不只是 instruction。
	*
	* `kind='preference'` 的事实走的是另一条渲染路径（`earlyPreferences`），那条
	* 路径在 D1-F3 里没有闸门：助手说的「建议你每周五备份」被抽取器标成
	* `preference` 之后，照样进常驻偏好区、进而被 `seedImpression` 写成画像。
	* 闸门只装在 `insertPreference` 上，等于只关了前门。
	*/
	const wantsPreference = candidate.kind === "instruction" || candidate.kind === "preference" || looksInstructional(candidate.text);
	const preferenceLane = candidate.kind === "instruction" || looksInstructional(candidate.text);
	let effectiveKind = candidate.kind;
	if (wantsPreference) {
		if (located.promisor === "user" && preferenceLane) {
			store.insertPreference(identity.id, candidate.text, segment.l0From, now);
			store.audit(identity.id, "preference.write", "preference", null, {
				text: candidate.text,
				promisor: located.promisor,
				promisorBasis: located.status,
				promisorRows: located.ids
			}, now);
			return {
				action: "created",
				id: -1
			};
		}
		if (located.promisor !== "user") {
			/*
			* 主体没确认的要求不进偏好区，改成一条主体未知的事实：内容不丢，但它不会
			* 进常驻块、不会被当成用户画像。审计留一行，观测指标里「被隔离的偏好」有数。
			*/
			store.audit(identity.id, "attribution.defer.preference", "fact", null, {
				text: candidate.text,
				kind: candidate.kind,
				promisor: located.promisor,
				promisorBasis: located.status
			}, now);
			/*
			* 降掉 `kind`，因为 `kind` 就是「这条东西每轮印在哪一节」的开关：
			* 留着 `preference` 它就还是一件外衣，读侧的偏好闸门一有遗漏就会穿过去。
			* 降成 `fact` 之后它只是一条「谁说过什么」的记录，走普通检索。
			*/
			if (effectiveKind === "preference") effectiveKind = "fact";
		}
	}
	const resolved = judgeAgainst(store, identity.id, candidate, judgement, segment.l0From);
	/*
	* A self-correction names a row the judge never saw. `findRevisionTarget`
	* reads the old value out of the sentence and looks *that* up; the relation
	* it earns is the same one a contradiction takes, only the target came from
	* the sentence rather than from the wording. Nothing here fires unless the
	* sentence actually named an old value, so the judge keeps its say.
	*/
	const revised = resolved.target === void 0 ? findRevisionTarget(store, identity.id, segment.text, candidate.text) : void 0;
	const target = resolved.target ?? revised;
	const relation = revised === void 0 ? resolved.relation : "contradicts";
	/*
	* A slot overrules the judge on one point: whether a new sentence replaces
	* the old row or stands beside it. See `judgeAgainst`.
	*/
	if (relation === "duplicate" && target !== void 0) {
		const stability = boostedStability(target.stability, config.decay.retrievalBoost, target.stabilityMax);
		const how = reconcileDue(target, due, timezone);
		const evidence: Record<string, unknown> = {
			...target.evidence,
			lastSeen: now,
			sources: [...new Set([...target.sourceIds ?? [], segment.l0From])]
		};
		if (how === "refine" || how === "shift") evidence.pendingDue = {
			from: due.from,
			to: due.to,
			kind: due.kind,
			precision: due.precision,
			phrase: due.phrase,
			relation: how,
			proposedAt: now
		};
		store.updateFactState(target.id, {
			confidence: Math.max(target.confidence, candidate.confidence),
			evidence,
			updatedAt: now
		});
		if (how === "fill") store.updateFactDue(target.id, due, now);
		store.markAccessed(target.id, now, stability, target.accessCount + 1);
		if ((candidate.aliases ?? []).length > 0) store.addFactAliases(target.id, candidate.aliases, now, config.consolidation.aliasCount);
		return {
			action: "merged",
			id: target.id
		};
	}
	if (relation === "update" && target !== void 0) {
		const stability = boostedStability(target.stability, config.decay.retrievalBoost * 1.5, target.stabilityMax);
		store.updateFactText(target.id, candidate.text, [segment.domain, effectiveKind], Math.max(target.salience, salience), Math.max(target.base, baseFromSalience(salience)), now, candidate.slot);
		if ((candidate.aliases ?? []).length > 0) store.addFactAliases(target.id, candidate.aliases, now, config.consolidation.aliasCount);
		const how = reconcileDue(target, due, timezone);
		/*
		* D1-F3-R1：文本换了，归属必须跟着换。
		*
		* `updateFactText` 只改 text/tokens/tags/salience/slot，**不碰 evidence**；
		* 旧代码把 `target.evidence` 原样抄回来，于是「旧措辞是用户说的」被新文本
		* 无条件继承了——而新文本可能整段出自助手。判据只能是这条新文本自己有没有
		* 可信证据：有就按它写，没有就降 unknown。
		*
		* 这会让「查不到引文的改写」丢掉 user 归属（原本能进计划区的一条，改成
		* 只做中性展示）。这是「宁可少提醒」那一侧的价钱，不是回归。
		*/
		const previousPromisor = target.evidence?.["promisor"];
		const evidence: Record<string, unknown> = {
			...target.evidence,
			ttlPhrase: ttlPhrase ?? null,
			duePrecision: due?.precision ?? null,
			...attributionOf(located)
		};
		if (located.ids.length === 0) {
			/* 这一版没定位到任何行：旧的行号与覆盖度对新文本无效，不能留着当证据。 */
			delete evidence.promisorRows;
			delete evidence.promisorCoverage;
		}
		quoteEvidence(evidence, excerpt, quoteCheck);
		if (typeof previousPromisor === "string" && previousPromisor !== located.promisor) {
			evidence.promisorReplaced = {
				from: previousPromisor,
				fromBasis: target.evidence?.["promisorBasis"] ?? null,
				to: located.promisor,
				at: now
			};
			store.audit(identity.id, "attribution.rewrite", "fact", String(target.id), {
				from: previousPromisor,
				to: located.promisor,
				basis: located.status,
				text: candidate.text
			}, now);
		}
		if (how === "refine" || how === "shift") evidence.pendingDue = {
			from: due.from,
			to: due.to,
			kind: due.kind,
			precision: due.precision,
			phrase: due.phrase,
			relation: how,
			proposedAt: now
		};
		store.updateFactState(target.id, {
			confidence: Math.max(target.confidence, candidate.confidence),
			evidence,
			updatedAt: now
		});
		if (how === "fill") store.updateFactDue(target.id, due, now);
		store.markAccessed(target.id, now, stability, target.accessCount + 1);
		return {
			action: "merged",
			id: target.id
		};
	}
	/*
	* The checksum. `quote` is the excerpt the extractor says it copied out of
	* this segment; one local substring test says whether it really did. A fact
	* that was composed rather than read shows up here at zero cost — no second
	* model call, no extra storage.
	*
	* Recorded, never enforced. The extract prompt rewrites the subject to
	* 「用户」, and a model that carries that rewrite into its quote would fail
	* a test it does not deserve to fail. Counting first and blocking later is
	* the only order that can tell a real fabrication from that one.
	*/
	/*
	* Clip first, then judge. The verdict and the excerpt it is about have to
	* be the same string, or the store ends up holding a 60-char quote whose
	* `true` was earned by the 20 characters that got cut off.
	*
	* D1-F3-R1：这两行已经提到函数开头算过了（`update` 分支要用），这里不再重复
	* 计算——同一段文本算两次不会得到两个答案，但会让后面改其中一处时漏掉另一处。
	*/
	/*
	* D1-F3：主体归属与引文一起落库。
	*
	* `promisor` 是**正向证据**：只有引文落在 `l0` 的 user 行上、且覆盖度过线，
	* 才写 `user`。其余一律 `unknown`（`promisorBasis` 说明是哪一种判不了）。
	* 不写 `assistant` 以外的东西，也不把「不是 assistant」当成 user——那正是
	* D1-F2 读取侧要防的反推。
	*/
	const provenance = quoteEvidence({
		ttlPhrase: ttlPhrase ?? null,
		duePrecision: due?.precision ?? null,
		...attributionOf(located)
	}, excerpt, quoteCheck);
	const created = store.insertFact({
		identityId: identity.id,
		text: candidate.text,
		kind: effectiveKind,
		source: "dialogue",
		domain: segment.domain,
		tags: [segment.domain, effectiveKind],
		salience,
		base: baseFromSalience(salience),
		stability: config.decay.sInitial,
		stabilityMax: config.decay.sInitial * config.decay.sMaxMultiplier,
		confidence: candidate.confidence,
		ttl: due === void 0 ? "none" : due.kind,
		expiresAt: due?.to ?? null,
		dueFrom: due?.from ?? null,
		fromVisitor: identity.role === "visitor",
		isolated: false,
		sourceIds: [segment.l0From, segment.l0To],
		evidence: provenance,
		aliases: candidate.aliases ?? [],
		aliasLimit: candidate.aliasLimit ?? config.consolidation.aliasCount,
		subject: candidate.slot?.subject ?? "",
		attr: candidate.slot?.attr ?? "",
		value: candidate.slot?.value ?? null,
		createdAt: now,
		updatedAt: now
	});
	if (relation === "contradicts" && target !== void 0) {
		store.addEdge(created, target.id, "SUPERSEDES", now);
		/*
		* Two different things wear the same word. `correction` is the user
		* telling us *we* got it wrong — the old row becomes `disputed`,
		* because we may have misheard and the user may still mean it.
		* `revised` is the user correcting themselves and naming the old value
		* out loud — that value is retired, not doubted.
		*/
		if (input.correction && revised === void 0) {
			store.updateFactState(target.id, {
				status: "disputed",
				weight: .3,
				updatedAt: now
			});
			store.addEdge(created, target.id, "CONTRADICTS", now);
		} else store.updateFactState(target.id, {
			status: "superseded",
			supersededBy: created,
			weight: .5,
			updatedAt: now
		});
		return {
			action: "superseded",
			id: created
		};
	}
	return {
		action: "created",
		id: created
	};
}
/**
* D1-F3-R1：这条记忆的主体是不是**已确认的用户**。
*
* 读侧只需要这一个问题，所以只给一个答案。注意"缺字段"与"值域外"都算否：旧库
* 里的行没有 `promisor`，读侧把"没写过"当成"用户说过"正是 D1-F2 要防的反推。
* @param fact - a stored fact (evidence already parsed by `factFrom`).
* @returns true only when `evidence.promisor` is exactly `"user"`.
*/
function isUserSaid(fact) {
	return fact?.evidence?.["promisor"] === "user";
}
/**
* D1-F3-R2：模型写的印象，必须先有用户原话支撑。
*
* 印象区是常驻区，写进去的每一句都在描述「用户是什么样的人」。抽取器给的
* `impression` 是模型自己的概括——它可能概括的是**助手刚说过的话**：助手说
* 「建议你每周五晚上做一次完整备份」，下一句印象就成了「用户希望每周五晚上
* 做一次完整备份」。一句话，助手的建议变成了用户的意愿，而且每轮都印。
*
* 这段文本不能给自己当证据（那是自证）。判据与事实**同一条**：`quote` 必须
* 落在这段对话的 `l0` 行上，且命中的行全是用户说的（`promisor === 'user'`）。
* 落到助手行 ⇒ 拒收；两边都有 ⇒ `mixed` ⇒ 拒收；落不到 ⇒ 拒收；没给引文 ⇒
* 拒收。宁可少一条印象，不要多一条假归属。
*
* 已知局限（与 `PROMISOR_COVERAGE_FLOOR` 是同一个盲区，见 05-未解决项 §1，
* 本轮不动）：单片段引文的覆盖度恒为 1.0，一条 4 字的用户引文也能给一句 60 字
* 的印象背书。要挡住这一类得改覆盖度口径，不属于印象闸门的范围。
*
* 行只取一次：`applyCandidate` 已把同一区间缓存在 `segment` 上（同一个键），
* 这里复用，不额外查库。
* @param store - the store (for `l0RowsBetween`).
* @param segment - the dialogue segment being consolidated.
* @param impression - `{ text, quote }`; `quote` may be null (legacy string form).
* @returns the output of `locateSpeakers` for that quote.
*/
function impressionGrounding(store: InstanceType<typeof MemoryStore>, segment, impression) {
	const rows = segment.__speakerRows ?? (segment.__speakerRows = store.l0RowsBetween(segment.l0From, segment.l0To));
	return locateSpeakers(rows, impression.quote);
}
/** Build a rule-based impression when the model did not supply one and none exists. */
function seedImpression(store: InstanceType<typeof MemoryStore>, identity: IdentityRow, now) {
	if (store.getImpression(identity.id) !== void 0) return;
	/*
	* D1-F3-R1：画像只能由**用户说过的**偏好与关系拼出来。
	*
	* 这里原来只看 `kind`。`kind` 是抽取器填的，不是证据：助手说的「建议你每周
	* 五备份」被标成 `preference` 之后，会在【我对你的印象】里变成描述**用户**的
	* 一句话。缺 `promisor` 的旧行同样不收——宁可画像晚一点长出来，也不要它长在
	* 助手的话上。
	*/
	const facts = store.factsForIdentity(identity.id, 20).filter((fact) => (fact.kind === "preference" || fact.kind === "relationship") && isUserSaid(fact));
	if (facts.length === 0) return;
	const text = clip(facts.slice(0, 3).map((fact) => fact.text).join("；"), 120);
	store.upsertImpression(identity.id, text, .35, 1, now);
}
/** Count of consolidated episodes used as narrative evidence. */
function narrativeEvidence(store) {
	const row = store.db.prepare("SELECT COUNT(*) AS n FROM events").get();
	return typeof row.n === "number" ? row.n : 0;
}
/**
* Display names for the reasons a consolidation fell back to the rule path.
* Kept next to the counter that produces them so a new reason cannot be added
* on one side and print as a raw identifier on the other.
*/
const DEGRADE_LABEL: Record<string, string> = {
	budget: "模型配额用尽",
	model: "模型调用失败",
	judge: "判断层降级"
};
/**
* Severity order for the reasons above, so one segment counts once.
*
* A segment can degrade twice in the same pass: extraction falls back, and
* then the judgement call falls back on the facts that the rule path did
* produce. Counting each event reported 2 segments' worth of degradation for
* 1 segment, and the doctor line says 「段」 — a reader has no way to notice the
* number is a tally of events rather than of memories. Keep the worst reason:
* 「配额用尽」 is the one that changes what the user should do, and the others
* are consequences of it or of a single bad call.
*/
const DEGRADE_RANK: Record<string, number> = {
	judge: 1,
	model: 2,
	budget: 3
};
/**
* Pick the more severe of two reasons for the same segment.
* @param current - the reason already recorded, or null.
* @param next - the reason just observed.
* @returns whichever ranks higher.
*/
function worseReason(current, next) {
	if (current === null) return next;
	return (DEGRADE_RANK[next] ?? 0) > (DEGRADE_RANK[current] ?? 0) ? next : current;
}
/**
* Whether one identity has spent today's model allowance.
*
* Deliberately reads the same counter that enforcement reads (`dailyCalls`
* against `dailyLlmCalls`) instead of carrying its own tally: two counters
* would let the plugin decide it is out of budget while the guard still lets
* calls through, which is how a "degraded" flag ends up disagreeing with
* reality. The try/catch is not defensiveness theatre — this runs on the
* diagnostic path, and a read failure there must not abort a consolidation
* that would otherwise succeed on the rule path.
* @param deps - store, config, clock.
* @param identityId - whose allowance.
* @returns true when the model must not be called today.
*/
function dailyBudgetSpent(deps: ConsolidateDeps, identityId: string) {
	const limit = deps.config.consolidation.dailyLlmCalls;
	if (!Number.isFinite(limit) || limit <= 0) return true;
	try {
		return deps.store.dailyCalls(identityId, dayKey(deps.now, deps.timezone)) >= limit;
	} catch {
		return false;
	}
}
/**
* Consolidate one session's pending raw turns.
* @param deps - store, config, clock, optional model bridge.
* @param sessionId - the session to fold.
* @param identity - the partner the session speaks for.
* @returns a report of what changed.
*/
async function consolidateSession(deps: ConsolidateDeps, sessionId, identity: IdentityRow) {
	const startedWall = Date.now();
	const report = {
		sessionId,
		identityId: identity.id,
		l0Processed: 0,
		/*
		* 到点停下时没抽过的行数。单独记一个字段，是因为 `l0Processed` 少一点
		* 和「这次库很小」在报告里长得一样：没有这个数，谁也不会注意到
		* 一次 180 秒的运行只做了前三段。
		*/
		l0Deferred: 0,
		segments: 0,
		factsCreated: 0,
		factsMerged: 0,
		factsSuperseded: 0,
		eventsCreated: 0,
		usedModel: false,
		/*
		* Batching is invisible in every other field: it changes how many calls
		* paid for the same episodes, not what got extracted. These two are the
		* only trace, and without them 「batching is on」 and 「batching is on but
		* every batch lost its tail」 read identically from the outside.
		*/
		batchCalls: 0,
		batchSegments: 0,
		batchMissing: 0,
		degraded: false,
		/*
		* `degraded` alone is one bit for three unrelated situations, and they
		* need different answers: running out of today's model budget is an
		* account problem that clears at midnight, a model call that timed out
		* or returned unparseable JSON is a provider problem, and a missing
		* model is just the rule-only setup. Collapsing them into one boolean
		* meant the only observable trace of a spent budget was that facts got
		* worse — the failure looked like the plugin forgetting, not like the
		* budget ending.
		*/
		degradeReasons: {} as Record<string, number>,
		errors: [] as string[],
		durationMs: 0
	};
	const rows = deps.store.pendingL0(sessionId);
	if (rows.length === 0) return report;
	const units = toTurnUnits(rows);
	if (units.length === 0) {
		deps.store.markL0Consolidated(rows.map((row) => row.id));
		return report;
	}
	const recentLengths = deps.store.recentEventLengths(identity.id, deps.config.consolidation.sampleK);
	const totalTurns = recentLengths.reduce((sum, length) => sum + length, 0) + units.length;
	const segmentation = segmentTurns(units, {
		gapMinutes: deps.config.segmentation.gapMinutes,
		hardTopicJaccard: deps.config.segmentation.hardTopicJaccard,
		softSalience: deps.config.segmentation.softSalience,
		softDelta: deps.config.segmentation.softDelta,
		microTopicJaccard: deps.config.segmentation.microTopicJaccard,
		microSalience: deps.config.segmentation.microSalience,
		minSecondary: deps.config.segmentation.minSecondary
	}, {
		recentSegmentTurns: recentLengths,
		totalTurnsSoFar: totalTurns,
		sampleK: deps.config.consolidation.sampleK,
		sampleM: deps.config.consolidation.sampleM
	});
	report.segments = segmentation.segments.length;
	const deadline = startedWall + deps.config.consolidation.maxRunSeconds * 1e3;
	const segments = segmentation.segments;
	/*
	* 走到第几段了。收尾要靠它把「做过的」和「到点跳过的」分开：`break`
	* 之后 `cursor` 停在没做的那一段上，而 `rows` 是全部 pending。
	*/
	let processed = 0;
	/*
	* A sliding window, not a pre-pass over everything.
	*
	* A run can be cut short by `maxRunSeconds`. Prefetching every episode first
	* would move all of that model work in front of the check that exists to
	* bound it — the run would then overrun by however long the batch calls
	* took, and the check would fire on episodes that had already been paid for.
	*
	* `tried` is what keeps a gap from causing a second, overlapping batch: an
	* episode the model skipped is retried on its own (below), not by taking a
	* fresh window that starts on it and re-sends the episodes that worked.
	*/
	const batchSize = Math.max(1, Math.min(12, Math.floor(asNumber(deps.config.consolidation.batchSize, 1))));
	const prefetched = /* @__PURE__ */ new Map();
	const tried = /* @__PURE__ */ new Set();
	const prefetchFrom = async (start) => {
		const size = Math.min(batchSize, segments.length - start);
		if (size <= 1) return;
		for (let step = start; step < start + size; step++) tried.add(step);
		const batch = segments.slice(start, start + size);
		const got = await extractBatchWithModel(deps, batch, identity);
		if (got === void 0) {
			report.batchMissing += batch.length;
			return;
		}
		report.batchCalls++;
		report.batchSegments += batch.length;
		for (const [offset, extraction] of got) prefetched.set(start + offset, extraction);
		report.batchMissing += batch.length - got.size;
	};
	for (let cursor = 0; cursor < segments.length; cursor++) {
		const segment = segments[cursor];
		if (Date.now() > deadline) {
			report.errors.push("达到单次整合时长上限，剩余片段留待下次");
			break;
		}
		if (batchSize > 1 && segments.length - cursor > 1 && !tried.has(cursor)) await prefetchFrom(cursor);
		let segmentReason = null;
		try {
			/*
			* 规则路径要带上「这一段在说谁」。
			*
			* 片段切开之后，上一轮点名的「我姐」不在这段里，可这一段的「她」指的
			* 就是她。锚从最近几轮的用户话里取，取了才挂得上——不然这些句子既进
			* 不了事实表，也进不了任何能被问句命中的行。
			*/
			const priorAnchor = topicAnchor(deps.store, identity.id, sessionId, segment.turnFrom);
			/*
			* Three levels, in order of what they cost. A batched extraction is
			* free here; an episode the batch did not answer for is asked again
			* on its own; only then does the rule path take over, which is where
			* this started before batching existed.
			*
			* The middle level is the one worth having. Without it, a batch that
			* loses its tail drops every episode in that tail straight to rules —
			* measured as 25 ids lost out of 3,031 prompts elsewhere, all with
			* well-formed replies — and the loss shows up only as facts that got
			* vaguer.
			*/
			const extraction = prefetched.get(cursor) ?? await extractWithModel(deps, segment.text, identity, segment) ?? extractWithRules(segment.text, segment.domain, deps.config.locale, segment.startedAt, deps.timezone, priorAnchor);
			prefetched.delete(cursor);
			report.usedModel ||= extraction.fromModel;
			if (!extraction.fromModel && deps.llm !== void 0) {
				report.degraded = true;
				/*
				* The budget check has to happen out here, not inside
				* `extractWithModel`: that function only receives a boolean and
				* cannot tell 「today's allowance ran out」 from 「this call
				* failed」. The two mean opposite things to the user — one heals
				* by itself at midnight, the other needs a different model.
				*/
				const reason = dailyBudgetSpent(deps, identity.id) ? "budget" : "model";
				segmentReason = worseReason(segmentReason, reason);
			}
			const neighbours = findNeighbours(deps.store, identity.id, extraction.facts);
			const modelJudgements = await judgeWithModel(deps, identity, extraction.facts, neighbours, extraction.emotion.salience);
			if (modelJudgements === void 0 && extraction.facts.length > 0 && deps.llm !== void 0) {
				report.degraded = true;
				const reason = dailyBudgetSpent(deps, identity.id) ? "budget" : "judge";
				segmentReason = worseReason(segmentReason, reason);
			}
			const judgements = extraction.facts.map((candidate, index) => modelJudgements?.[index] ?? judgeWithRules(candidate, neighbours.get(index) ?? [], extraction.emotion.salience));
			const correction = correctionMarker(segment.text);
			const factIds: number[] = [];
			extraction.facts.forEach((candidate, index) => {
				const judgement = judgements[index];
				const applied = applyCandidate({
					store: deps.store,
					config: deps.config,
					identity,
					candidate,
					judgement,
					segment,
					timezone: deps.timezone,
					now: deps.now,
					correction
				});
				if (applied.id > 0) factIds.push(applied.id);
				if (applied.action === "created") report.factsCreated++;
				else if (applied.action === "merged") report.factsMerged++;
				else report.factsSuperseded++;
			});
			const eventId = deps.store.insertEvent({
				identityId: identity.id,
				sessionId,
				title: extraction.title,
				summary: extraction.summary,
				aliases: extraction.aliases ?? [],
				aliasLimit: deps.config.consolidation.aliasCount,
				domain: segment.domain,
				startedAt: segment.startedAt,
				endedAt: segment.endedAt,
				turnFrom: segment.turnFrom,
				turnTo: segment.turnTo,
				salience: extraction.emotion.salience,
				valence: extraction.emotion.valence,
				arousal: extraction.emotion.arousal,
				l0From: segment.l0From,
				l0To: segment.l0To,
				bodyLimit: deps.config.retrieval.eventBody,
				bodyMaxCover: deps.config.retrieval.eventBodyMaxCover,
				bodyMinGain: deps.config.retrieval.eventBodyMinGain,
				createdAt: deps.now
			}, factIds);
			deps.store.assignL0Event(units.filter((unit) => unit.turn >= segment.turnFrom && unit.turn <= segment.turnTo).map((unit) => unit.id), eventId);
			report.eventsCreated++;
			if (extraction.impression !== null) {
				/*
				* D1-F3-R2：先核引文，再决定写不写。
				*
				* 改前这里是无条件 `upsertImpression`：模型写什么就存什么，而
				* `impression` 是它自己的概括，没有任何一行 `l0` 给它背书。于
				* 是「助手建议每周五备份」可以被写成「用户希望每周五备份」，还
				* 每轮都印在常驻块里——这正是 D1-F2 要防的那种反推，只是换了
				* 一条路进来。
				*
				* 拒收时**不动**已有印象（不删、不覆盖、不改写），只是不采纳这一
				* 版；然后给规则路径一次机会：若还没有印象，`seedImpression` 会
				* 用主体已确认的偏好拼一条。少一条印象是代价，多一条假归属是错。
				*/
				const located = impressionGrounding(deps.store, segment, extraction.impression);
				const grounding = {
					text: extraction.impression.text,
					quote: extraction.impression.quote,
					promisor: located.promisor,
					promisorBasis: located.status,
					promisorRows: located.ids,
					promisorCoverage: located.coverage
				};
				if (located.promisor === "user") {
					const previous = deps.store.getImpression(identity.id);
					const observations = (previous?.observations ?? 0) + 1;
					const confidence = Math.min(.95, (previous?.confidence ?? .4) * .7 + .3 * .6 + .05);
					deps.store.upsertImpression(identity.id, extraction.impression.text, confidence, observations, deps.now);
					deps.store.audit(identity.id, "impression.write", "impression", null, grounding, deps.now);
				} else {
					deps.store.audit(identity.id, "impression.refuse", "impression", null, grounding, deps.now);
					seedImpression(deps.store, identity, deps.now);
				}
			} else seedImpression(deps.store, identity, deps.now);
			if (extraction.diary !== null) {
				const key = dayKey(deps.now, deps.timezone);
				if (deps.store.countDiaryOn(identity.id, key) < deps.config.consolidation.diaryPerDay) deps.store.addDiary(identity.id, extraction.diary, key, deps.now);
			}
			const evidence = narrativeEvidence(deps.store);
			const current = deps.store.currentNarrative();
			if (extraction.fromModel && evidence >= deps.config.consolidation.narrativeEvidence && (current === void 0 || evidence - current.evidenceCount >= deps.config.consolidation.narrativeEvidence)) {
				const revised = await reviseNarrative(deps, identity);
				if (revised !== null) deps.store.insertNarrative(revised, evidence, deps.now);
			}
		} catch (error) {
			report.errors.push(error instanceof Error ? error.message : String(error));
			report.degraded = true;
			deps.store.deadLetter("consolidate-retry", {
				sessionId,
				identityId: identity.id,
				l0From: segment.l0From,
				l0To: segment.l0To,
				error: error instanceof Error ? error.message : String(error)
			}, error instanceof Error ? error.message : String(error), deps.now, `retry:${sessionId}:${segment.l0From}`);
			deps.store.trace({
				at: deps.now,
				sessionId,
				operation: "consolidate",
				channel: null,
				detail: {
					l0From: segment.l0From,
					l0To: segment.l0To
				},
				durationMs: null,
				error: error instanceof Error ? error.message : String(error)
			});
			try {
				deps.store.insertEvent({
					identityId: identity.id,
					sessionId,
					title: episodeTitle(sentences(segment.text), segment.text),
					summary: episodeSummary(sentences(segment.text), segment.text),
					domain: segment.domain,
					startedAt: segment.startedAt,
					endedAt: segment.endedAt,
					turnFrom: segment.turnFrom,
					turnTo: segment.turnTo,
					salience: segment.salience,
					valence: segment.valence,
					arousal: segment.arousal,
					l0From: segment.l0From,
					l0To: segment.l0To,
					bodyLimit: deps.config.retrieval.eventBody,
					bodyMaxCover: deps.config.retrieval.eventBodyMaxCover,
					bodyMinGain: deps.config.retrieval.eventBodyMinGain,
					createdAt: deps.now
				}, []);
				report.eventsCreated++;
			} catch {}
		}
		/*
		* Count once per segment, at the end. Both the extraction and the
		* judgement can fall back inside one pass; incrementing where each
		* happens made the tally a count of events wearing a segment's label.
		*/
		if (segmentReason !== null) report.degradeReasons[segmentReason] = (report.degradeReasons[segmentReason] ?? 0) + 1;
		processed = cursor + 1;
	}
	/*
	* 只标**做过**的那些行。
	*
	* 旧写法是 `rows.map(...)` 整个标掉，`consolidated_through` 也推到库尾。
	* 一旦在 deadline 上 `break`，被跳过的片段就同时满足三件事：没有抽过、
	* 永远不会再被 `pendingL0` 取到、报告里还写着「都处理完了」。用户看到的是
	* 记忆变模糊，日志里一个错都没有——这是最坏的一种漏。
	*
	* 留下的行不清零 `token_count`：会话一有下一轮就再触发一次，把剩下的补完，
	* 不用等 idle 到点。
	*/
	const deferred = processed < segments.length;
	const cutoffTurn = !deferred ? Infinity : processed > 0 ? segments[processed - 1].turnTo : -1;
	const ids = rows.filter((row) => row.turn <= cutoffTurn).map((row) => row.id);
	deps.store.markL0Consolidated(ids);
	if (ids.length > 0) deps.store.resetSessionCounters(sessionId, Math.max(...ids), deferred);
	report.l0Processed = ids.length;
	report.l0Deferred = rows.length - ids.length;
	report.durationMs = Date.now() - startedWall;
	deps.store.audit("system", "memory.consolidate", "session", sessionId, {
		l0: report.l0Processed,
		deferred: report.l0Deferred,
		segments: report.segments,
		facts: report.factsCreated,
		merged: report.factsMerged,
		superseded: report.factsSuperseded,
		events: report.eventsCreated,
		model: report.usedModel,
		/*
		* Written even when false. An absent key and a false key look the same
		* to whoever reads the audit table a month later, and the question
		* worth answering then is 「这一天到底有没有正常走模型」 — which needs
		* the negative case on record too.
		*/
		degraded: report.degraded,
		reasons: report.degradeReasons,
		/*
		* Batch bookkeeping. Without it, 「batching is on」 and 「batching is on
		* but every batch lost its tail」 leave the same trace in this table —
		* namely none — and the only symptom is facts that got vaguer.
		*/
		batch: {
			calls: report.batchCalls,
			segments: report.batchSegments,
			missing: report.batchMissing
		}
	}, deps.now);
	return report;
}
/**
* Rewrite the self-narrative from evidence, never from the previous version.
*
* The prompt used to open with 「上一版：{previous}」 and ask for a rewrite. That
* is a cascade: the model reads its own summary, summarises it again, and every
* version is one generation further from what actually happened. The measured
* shape of that failure is steep — 2,000 facts condensed 36.7x leave 40%
* recoverable, but *cascading* compaction loses most of the target's constraints
* by the **second** pass (95% → 10% on one frontier model, arXiv 2603.17781).
* A narrative that is rewritten every dozen episodes is exactly that loop.
*
* So the inputs are facts and episode titles only. The cost is that the wording
* can jump between versions; that is a style change, while drift is a truth
* change, and only one of the two is recoverable by re-reading the sources.
*
* `factsForIdentity(24)` replaces the 12 this used to take: those 12 were chosen
* when the previous narrative carried the rest of the context. Without it the
* evidence list has to stand on its own.
*/
async function reviseNarrative(deps: ConsolidateDeps, identity: IdentityRow) {
	if (deps.llm === void 0 || !deps.canUseLlm(identity.id)) return null;
	const facts = deps.store.factsForIdentity(identity.id, 24).filter((fact) => fact.pinned || fact.salience >= .4);
	const episodes = deps.store.recentEvents(identity.id, 8);
	const impression = deps.store.getImpression(identity.id);
	const prompt = [
		"根据证据，重写你（助手）的自我叙事：你是谁、你和这个人之间形成了怎样的关系、你从这段相处里学到了什么。",
		"要求：第一人称，150–300 字，只写证据支持的内容，不要编造共同经历，不要抒情过度。",
		"",
		`与「${identity.name}」的关系印象：${impression?.text ?? "（无）"}`,
		"近期事实：",
		...facts.map((fact) => `- ${fact.text}`),
		...(episodes.length === 0 ? [] : ["", "近期一起经历的事：", ...episodes.map((event) => `- ${event.title}`)]),
		"",
		"只输出叙事正文。"
	].join("\n");
	try {
		const reply = await withTimeout((signal) => deps.llm({
			system: "你是一个克制、诚实的自我叙事写作者。",
			prompt,
			provider: deps.route?.provider,
			model: deps.route?.model,
			maxTokens: 500,
			signal
		}), deps.config.consolidation.itemTimeoutSeconds * 1e3, deps.signal);
		deps.recordUsage(identity.id, 1, Math.ceil(prompt.length / 3), Math.ceil(reply.text.length / 3));
		const text = reply.text.trim();
		return text.length > 20 ? clip(text, 1200) : null;
	} catch {
		return null;
	}
}

