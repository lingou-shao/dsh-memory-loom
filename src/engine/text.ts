/**
* Text primitives shared by every layer: CJK-aware tokenization for FTS5,
* similarity, token budgeting, secret redaction and the small classifiers the
* rule pipeline needs.
*
* SQLite's `unicode61` tokenizer treats a run of Han characters as one token,
* so a Chinese sentence would be searchable only as a whole. Indexing the
* conversation as CJK bigrams (and querying in the same form) gives substring
* recall without a dictionary segmenter, a model download or a network call.
*
* @module dsh-memory-loom/engine/text
*/
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_RUN = /[A-Za-z][A-Za-z0-9_'-]*/g;
const DIGIT_RUN = /\d+(?:[.:-]\d+)*/g;
/** Collapse whitespace without touching content. */
function squeeze(text: string) {
	return text.replace(/\s+/gu, " ").trim();
}
/**
* Words that are too generic to be a retrieval alias.
*
* An alias is indexed next to the fact, so it widens what the fact can be
* found by. That is the point — and also the risk: 「工作」「心情」 appear in
* half of all conversations, so an alias like that turns one memory into a
* magnet for every unrelated turn. The list is deliberately short: it only
* holds words that carry no object at all. Anything naming a thing, a person,
* a place or a project stays.
*/
/** One Han character. A non-global copy, so `.test()` keeps no state. */
const HAN_CHAR = /\p{Script=Han}/u;
const GENERIC_ALIASES = new Set([
	"工作",
	"生活",
	"心情",
	"情绪",
	"感觉",
	"觉得",
	"事情",
	"问题",
	"东西",
	"状态",
	"情况",
	"内容",
	"方式",
	"方法",
	"时候",
	"时间",
	"今天",
	"最近",
	"现在",
	"以后",
	"之前",
	"聊天",
	"对话",
	"话题",
	"计划",
	"学习",
	"用户",
	"我们",
	"你们",
	"他们",
	"自己",
	"一下",
	"一些",
	"有点",
	"真的",
	"其实",
	"可能",
	/*
	* 问句壳。提示词现在要的是「他会怎么问」，模型很容易顺手给一个只剩疑问
	* 词的别名：「什么时候」「怎么样」。这类词挂在一条事实上就成了磁铁 ——
	* 用户问任何事都带着它们，于是这条记忆对每个问题都算命中。真正有用的是
	* 带着对象的那一半（「身体怎么样」），所以这里只挡掉光秃秃的壳。
	*/
	"怎么样",
	"怎么办",
	"为什么",
	"什么时候",
	"多少钱",
	"有没有",
	"是不是",
	"好不好",
	"要不要",
	"哪些",
	"哪个"
]);
/**
* Keep the useful retrieval aliases out of whatever the model wrote.
*
* A model asked for "the words the user might search this by" produces three
* kinds of junk: whole sentences, discourse words (「其实」「有点」), and the
* fact itself. Each one either bloats the index or turns the fact into a
* magnet, so all three are dropped here rather than trusted upstream.
* @param input - raw value from a model reply, a tool argument or a config.
* @param limit - how many aliases to keep (0 disables the feature).
* @returns the accepted aliases, deduplicated, in the given order.
*/
function cleanAliases(input: unknown, limit = 3) {
	const accepted: string[] = [];
	if (limit <= 0 || !Array.isArray(input)) return accepted;
	for (const raw of input) {
		if (typeof raw !== "string") continue;
		const alias = squeeze(raw).replace(/[「」『』“”"'‘’《》，,。．.、；;：:！!？?（）()【】[\]]/gu, "").trim();
		const maxLength = HAN_CHAR.test(alias) ? 6 : 12;
		if (alias.length < 2 || alias.length > maxLength) continue;
		if (GENERIC_ALIASES.has(alias)) continue;
		if (/^\d+$/u.test(alias)) continue;
		if (containsSecret(alias)) continue;
		if (accepted.includes(alias)) continue;
		accepted.push(alias);
		if (accepted.length >= limit) break;
	}
	return accepted;
}
/** The alias column: space joined, because that is how the index wants it. */
function aliasColumn(input: unknown, limit = 3) {
	return cleanAliases(input, limit).join(" ");
}
/**
* Split text into index tokens: bigrams for CJK runs, lowercase words for
* Latin runs, and bare numbers.
* @param text - arbitrary text.
* @returns the token list, duplicates preserved (FTS wants term frequency).
*/
function tokensOf(text: string) {
	const tokens: string[] = [];
	for (const match of text.matchAll(CJK_RUN)) {
		const chars = [...match[0]];
		for (let index = 0; index < chars.length - 1; index++) tokens.push(`${chars[index]}${chars[index + 1]}`);
		if (chars.length === 1) tokens.push(chars[0]);
	}
	for (const match of text.matchAll(LATIN_RUN)) tokens.push(match[0].toLowerCase());
	for (const match of text.matchAll(DIGIT_RUN)) tokens.push(match[0]);
	return tokens;
}
/** The bigram/word index of a text block, space joined for FTS5. */
function indexText(text: string) {
	return tokensOf(text).join(" ");
}
/**
* The one line an event is shown as.
*
* `title：summary` is the shape both the block and `memory_search` print, and it
* is right when a model wrote the two fields: a short handle, then the episode.
* The rule path has no model to write a title, so it copies the user's sentence
* into *both* fields — and the pair then prints the same sentence twice:
*
*   那张穿校服的旧照片给你看归看，别发给别人。：那张穿校服的旧照片给你看归看，别发给别人。
*
* That costs one whole line of a 400-token block to say nothing, and it makes
* every event look like a stutter rather than a memory. Deduping here instead of
* at each render site is deliberate: search, the block and `memory_expand` all
* print this line, and three copies of the rule would drift apart.
*
* @param event - anything with `title` and `summary`.
* @returns the joined line, without the repeat.
*/
function eventText(event: { title?: unknown; summary?: unknown }) {
	const title = String(event.title ?? "").trim();
	const summary = String(event.summary ?? "").trim();
	if (title.length === 0) return summary;
	if (summary.length === 0 || title === summary) return title;
	/*
	* 摘要以标题开头时，标题是摘要的前缀，不是另一段话。
	*
	* 带上模型时摘要会被重写，两边通常不同；但规则路径把同一句原话同时填进两列，
	* 于是块里印成「师父都走了还留半张票，这线头埋得有点深。：师父都走了还留半张票，
	* 这线头埋得有点深。 今天不想动脑子了……」——一整行有一半是它自己。
	* 只判等号不够（等号版本在 0.2.36 修过），前缀也要判。
	*/
	if (summary.startsWith(title)) return summary;
	return `${title}：${summary}`;
}
/** Above this length L0 skips tokenising: the column has no reader (see `l0TokensOf`). */
const L0_TOKENISE_LIMIT = 8e3;
/**
* Token column for one L0 row.
*
* `l0.tokens` is never read back — `l0From` does not map it, and FTS only covers
* facts / events / preferences. Storing it anyway costs a 1.6x copy of every
* message and a full tokenise pass, which is why long rows store an empty string.
* @param text - the message about to be stored.
* @returns the token string, or `""` for long rows.
*/
function l0TokensOf(text: string) {
	return text.length > L0_TOKENISE_LIMIT ? "" : indexText(text);
}
/** Deduplicated token set, used for Jaccard similarity. */
function tokenSet(text: string) {
	return new Set(tokensOf(text));
}
/**
* Jaccard similarity of two texts in token space.
* @param a - first text.
* @param b - second text.
* @returns 0 when either side has no token, otherwise |A∩B| / |A∪B|.
*/
function jaccard(a: string, b: string) {
	const left = tokenSet(a);
	const right = tokenSet(b);
	if (left.size === 0 || right.size === 0) return 0;
	let shared = 0;
	for (const token of left) if (right.has(token)) shared++;
	return shared / (left.size + right.size - shared);
}
/**
* Fold a sentence down to what a quote test compares: no spacing, no
* punctuation, no case.
*
* Punctuation is dropped because a model re-punctuating its own excerpt says
* nothing about whether the words were in the source — 「我不吃香菜，闻着难受」
* and 「我不吃香菜 闻着难受」 are the same evidence.
* @param text - any string.
* @returns the comparable form.
*/
function quoteKey(text: string) {
	return String(text).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}
/**
* Did the extractor's excerpt really come from the segment it claims?
*
* This is the checksum, not the retransmission: one local substring test
* answers 「原文里到底有没有这句」, with no second model call. Three outcomes
* matter and they are not the same thing — `true` (found), `false` (not
* found, so the fact may be composed rather than read), and `null` (no usable
* excerpt: nothing to check). A `null` must never be counted as a failure, or
* every rule-path fact and every reply that forgot the field would read as a
* hallucination.
*
* Ellipses split the excerpt into pieces that must *each* appear, so quoting
* 「下周三去北京……挂的上午号」 works without the words in between.
* @param quote - the excerpt the model reported, if any.
* @param source - the conversation segment it was read from.
* @returns true / false, or null when there is nothing to test.
*/
function quoteMatches(quote: unknown, source: string) {
	if (typeof quote !== "string") return null;
	const parts = quote.split(/…|\.{3,}/u).map(quoteKey).filter((part) => part.length >= 4);
	if (parts.length === 0) return null;
	const haystack = quoteKey(source);
	return parts.every((part) => haystack.includes(part));
}
/*
* D1-F3：把一段引文定位到 `l0` 的**行**上，再按行上的 `role` 判主体。
*
* 这是写入侧唯一可信的证据来源。`l0.role` 由宿主消息的角色落库
* （`role TEXT NOT NULL CHECK (role IN ('user','assistant'))`），不是模型自述，
* 也不是语气推断；引文是抽取器声称「逐字抄来的那几个字」。两者一对上，
* 「这句话是谁说的」就不再是猜的。
*
* 四种结果，**只有第一种能写 `promisor='user'`**：
*
*   - `user`：命中的行全部是 user，且覆盖度达标；
*   - `assistant`：命中的行里全是 assistant（引文抄自助手）；
*   - `mixed`：既有 user 又有 assistant（引文跨了两边，或拼接了两边）；
*   - `partial`：命中了几行，但引文大半没落上（覆盖不足）。
*
* 另外三种「判不了」：`no_rows`（区间没行，或行已被 purge）、`no_quote`
* （没给引文 / 引文去标点后不足 4 字）、`unlocated`（一行都对不上）。
*
* 判不了的代价是 unknown，不是 user。这条方向不能反：归错主体的代价是
* 助手说过的话变成用户的承诺，会被追问、会被算逾期；归不出来的代价只是
* 少一条进计划区。用户 2026-11-29 的裁决写的就是这个取舍。
*
* D1-F3-R1 补的是「一句多行」的判法：命中集是**所有**包含引文的行，不是第一
* 个找到的行。只要命中集里同时有 user 和 assistant，就落 `mixed`——哪怕其中
* 一行是长得多、看起来更"像"的那一行。宁可把一条真承诺降级成 unknown，也不
* 让一条助手的措辞借某一行 user 命中拿到 `user`。
*/
const PROMISOR_COVERAGE_FLOOR = 0.6;
/**
* D1-F3-R1：引文可能自带行首角色标签。
*
* 抽取规则要求「主语写用户的，quote 抄 `用户：` 那一行」，所以引文里出现标签是
* 正常形态。标签是模型的**自我声明**，不是原文：这里只把它剥掉，绝不用它判主体。
* 理由是对称的：模型把助手那一行标成「用户：」时，按标签判就正好判反；而 `l0.role`
* 是宿主消息落库的角色，不是谁的自述。剥掉之后引文才和行文本可比——否则整段
* 引文永远比行文本多两个字，只能走「行在引文里」的方向，长行一律定位失败。
*/
const SPEAKER_LABEL = /^\s*(?:用户|助手|user|assistant)\s*[:：]\s*/iu;
/**
* 把一条引文切成可比的片段。
*
* 省略号与换行都是片段边界：抽取器用「…」省略中间，用换行抄两行，两种都不是
* 一个字，硬连起来比会把两段都算成不匹配。标签在**切分之后**去掉，因此它既不
* 进分子也不进分母（分母是各片段长度之和，见 `locateSpeakers`）。
* @param quote - the excerpt the extractor supplied.
* @returns non-empty normalised fragments of at least 4 characters.
*/
function quoteFragments(quote: unknown) {
	if (typeof quote !== "string") return [];
	const parts: string[] = [];
	for (const raw of quote.split(/…|\.{3,}|\n/u)) {
		const key = quoteKey(raw.replace(SPEAKER_LABEL, ""));
		if (key.length >= 4) parts.push(key);
	}
	return parts;
}
function locateSpeakers(rows: unknown, quote: unknown) {
	if (!Array.isArray(rows) || rows.length === 0) return {
		status: "no_rows",
		promisor: "unknown",
		ids: [],
		coverage: 0
	};
	const parts = quoteFragments(quote);
	if (parts.length === 0) return {
		status: "no_quote",
		promisor: "unknown",
		ids: [],
		coverage: 0
	};
	const keys = rows.map((row) => ({
		id: row.id,
		role: row.role,
		key: quoteKey(row.text)
	})).filter((row) => row.key.length > 0);
	const hits: { id: number; role: string }[] = [];
	let covered = 0;
	let total = 0;
	for (const part of parts) {
		total += part.length;
		/*
		* D1-F3-R1：**所有**整段包含这条引文的行都要记下来，不能 `find` 到第一
		* 行就走。同一句话两边都说过（助手提议、用户逐字确认）时，首个命中的是
		* 谁纯看行序：行序里助手在前，用户的确认就被算成助手的话，那条计划永远
		* 进不了计划区；行序反过来，助手的复述就被算成用户原话。这两种错一个都
		* 不能要，所以命中集不裁剪，由下面的 role 聚合判成 `mixed`。
		*/
		let pool = keys.filter((row) => row.key.includes(part));
		let gained = part.length;
		if (pool.length === 0) {
			/*
			* 反向：这一行的**全文**落在片段里（一行很长、引文只是它的一截的
			* 反面：引文是两行拼起来的）。只保留覆盖最多的一档——用户复述助手
			* 那句话时，助手那一行是用户这一行的真子串，两行都"命中"，但只有
			* 用户那一行覆盖了引文的全部字；让它一票定音，而不是并进 `mixed`。
			*/
			const inner = keys.filter((row) => part.includes(row.key) && row.key.length >= 4);
			if (inner.length === 0) continue;
			gained = inner.reduce((best, row) => Math.max(best, row.key.length), 0);
			pool = inner.filter((row) => row.key.length === gained);
		}
		covered += gained;
		for (const row of pool) if (!hits.some((one) => one.id === row.id)) hits.push({
			id: row.id,
			role: row.role
		});
	}
	if (hits.length === 0) return {
		status: "unlocated",
		promisor: "unknown",
		ids: [],
		coverage: 0
	};
	const coverage = Math.round(covered / Math.max(1, total) * 100) / 100;
	const hasUser = hits.some((row) => row.role === "user");
	const hasAssistant = hits.some((row) => row.role === "assistant");
	const base = {
		ids: hits.map((row) => row.id),
		coverage
	};
	if (hasUser && hasAssistant) return {
		...base,
		status: "mixed",
		promisor: "unknown"
	};
	if (hasAssistant) return {
		...base,
		status: "assistant",
		promisor: "assistant"
	};
	if (coverage < PROMISOR_COVERAGE_FLOOR) return {
		...base,
		status: "partial",
		promisor: "unknown"
	};
	return {
		...base,
		status: "user",
		promisor: "user"
	};
}
/** What `locateSpeakers` decided about one quote. */
interface Located {
	status: string;
	promisor: string;
	ids: number[];
	coverage: number;
}
/**
* D1-F3-R1：`evidence` 里的归属半张脸。
*
* 抽出来只有一个目的：**写入和改写必须用同一份判据**。之前 `created` 分支手写
* 这五个键、`update` 分支整段继承旧 `evidence`，两处各写各的，改一处漏一处。
* @param located - output of `locateSpeakers` for the same quote.
* @returns the attribution keys to merge into `evidence`.
*/
function attributionOf(located: Located) {
	const evidence: {
		promisor: string;
		promisorBasis: string;
		promisorVersion: number;
		promisorRows?: number[];
		promisorCoverage?: number;
	} = {
		promisor: located.promisor,
		promisorBasis: located.status,
		promisorVersion: 1
	};
	if (located.ids.length > 0) {
		evidence.promisorRows = located.ids;
		evidence.promisorCoverage = located.coverage;
	}
	return evidence;
}
/**
* 把引文核对结果写进 `evidence`，并保证「没有引文」时不留旧值。
*
* `quoteVerified` 粘在 `quote` 上：留着上一版的 `quote` 却换成这一版的
* `verified`，两半就对不上了——那正是 D1-F3 报告里说的「结论和它判的那句话不是
* 同一个字符串」。`null`（没给引文/引文太短）不是 `false`，所以这里删键而不是写
* false。
* @param evidence - evidence object to mutate.
* @param excerpt - the clipped quote.
* @param verdict - result of `quoteMatches`.
* @returns the same object.
*/
function quoteEvidence(evidence: Record<string, unknown>, excerpt: unknown, verdict: boolean | null) {
	if (verdict === null) {
		delete evidence.quote;
		delete evidence.quoteVerified;
		return evidence;
	}
	evidence.quote = excerpt;
	evidence.quoteVerified = verdict;
	return evidence;
}
/** How much of `needle` is covered by `haystack`, in [0,1]. */
function containment(needle: string, haystack: string) {
	const small = tokenSet(needle);
	const large = tokenSet(haystack);
	if (small.size === 0) return 0;
	let shared = 0;
	for (const token of small) if (large.has(token)) shared++;
	return shared / small.size;
}
/**
* 这一行是不是靠别名被问句命中的。
*
* 覆盖率闸门是为字面巧合设的：一个「给我姐」只说明两句话都提到姐，不说明是同一
* 件事。别名不是巧合——它是**同义词**，写下来就是为了让换个说法的问题能找到这
* 一行（模型写的别名，或抽取时挂的称谓）。所以别名上的命中直接放行，不参与按
* 问句长度归一化的那套比例：问句有十七个二元组，一行只共享一个词，比例永远是
* 十六分之一，而那个词正是全部的证据。
*
* 只认非虚词：别名里撞上的若是「我的」「还是」，那就是巧合，还按闸门算。
*
* **整词出现在问句里就是命中，不再拆成二元组过虚词表**（§65）。
*
* 上面那句「只认非虚词」原来的实现是「把别名切成二元组，逐个数虚词」，
* 后果是「天阴」永远过不去——`THIN_CHARS` 收了「天」，「天阴」整词被拆成
* 一个含虚字的二元组，于是 `P16-CASE-batch-music` 那三行「只有落雨或者阴天」
* 的别名（下雨 雨天 地湿 淋雨 下过雨 **天阴** 阴起）一条也不算命中，闸门按
* 0.083 的覆盖率把它丢掉。可问句说的就是「今天天阴想放点歌」——两个字一字不差。
*
* 区别在于**别名的形状**：二元组是检索单元的碎片，撞上「我的」确实是巧合；
* 别名是写下来的整词同义词，「天阴」出现在问句里不是巧合，是这句话本身。
* 所以先按整词比一遍，整词里还要有一个非虚字（「我的」照旧不算），整词这一
* 轮不中再退回二元组。这不放宽任何阈值，只把「同义」这条通道修回它本来的
* 语义：比的是词，不是字。
* @param query - the question.
* @param aliases - the row's alias column, space-separated.
* @returns whether a content word is shared through the alias.
*/
function aliasHit(query: string, aliases: unknown) {
	if (typeof aliases !== "string" || aliases.trim().length === 0) return false;
	const flat = String(query);
	for (const word of aliases.split(/\s+/u)) {
		if (word.length < 2) continue;
		if (![...word].some((char) => !THIN_CHARS.has(char))) continue;
		if (flat.includes(word)) return true;
	}
	const asked = new Set(tokensOf(query));
	for (const token of tokensOf(aliases)) {
		if (isThinToken(token)) continue;
		if (asked.has(token)) return true;
	}
	return false;
}
/**
* 覆盖闸门的第二个旁路：共享的是**实词**，不是巧合。
*
* 闸门的本意是挡「一个词撞上就说同一件事」：问句十几个二元组，一行只共享一个，
* 比例永远过不了 0.25（§58.3 量过，这条分母本身就是错的——长问句永远过不了，
* 连金标原话也一样）。可旁路只给了别名一条，于是「共享两个实词」这种**比别名
* 更硬的证据**反而进不来。
*
* `P16-CASE-batch-whisky/d15` 就是这个形状：问句「店里落雨又在盘点周，帮我捋
* 一下我喝泥煤的规矩」与规矩句「我只有雨夜喝一小杯泥煤威士忌，最多两指，当周
* 有早班或者盘点就不碰」共享 `盘点`、`泥煤` 两个实词，比例只有 0.105，被丢掉。
* `P16-CASE-batch-music/d15` 更极端：只共享 `对味` 一个词，可那个词在整个人物
* 的对话里只出现过一次——一个词撞上是不是巧合，取决于那个词有多稀有，不取决
* 于问句有多长。
*
* 所以判据分两档：**两个以上实词**直接算硬证据；只有一个实词时查一次它的 DF，
* 稀有的（≤ `rareLimit` 次，见下）也算。查 DF 这一步只在这一档发生，且每条候选最多一次，
* 池子是 bm25 已经排好的那几条，不新增任何候选——与 §56/§58/§62 那批「往召回
* 表达式里加东西」是两件事。
* @param store - needs `searchL0` for the document frequency.
* @param identityId - whose turns the frequency is counted over.
* @param query - the question.
* @param row - the candidate (fact or event); `rowText` supplies its words.
* @returns whether the overlap is too solid to drop.
*/
/**
* 「这句话里有没有一个情景词」——比 `CONDITION_GROUPS` 多一个词（`雨夜`）、
* 少一组（时段）。
*
* 两个表分开是有意的，两次都是量出来的（§65.5）：
*
*   · `雨夜` 放进 `CONDITION_GROUPS`，写侧就会给所有雨组的行挂上它，于是问
*     「雨夜」的题被另一个人的 music 行抢走（d45 从全中掉成 0），净 +1/−1。
*     这里只用来判断「这一行是不是规矩句」，不产生任何别名，扩散面为零。
*   · 时段那一组（半夜/夜里/深夜/熬夜）反过来要拿掉。它挂在规矩句判据上时，
*     「今晚要是写到夜里，给自己泡点什么喝比较合适」会把一条带「夜里」的规矩
*     句放进来抢走名额，`P20-CASE-006` 的两个时点因此变坏。而这一格真正要修
*     的 whisky 那题靠的是 `雨夜`，不是「夜里」。
*/
const SITUATION_MARK = /(下雨|落雨|雨天|地湿|淋雨|下过雨|雨夜|阴天|天阴|阴起)/u;
/**
* 稀有判据的**绝对**次数：`RARE_DF = 3` 次。
*
* 这个数是在 714 那套语料上标定的，那里每个人物约 390 轮、l0 一行一条消息
* （一问一答两行），也就是**780 行**。3 / 780 = 0.38%——这才是这条阈值真正的
* 含义。换到 Benchmark 2.1（M01 3000 轮 = 6000 行），同一个 3 变成了 0.05%，
* 比标定时严格八倍：全卷只出现 8 次的「奶茶」（0.13%）被判成「不稀有」，
* 共享它的事实因此一个也进不了追加档。语料规模一变，阈值就悄悄换了含义，
* 这是 §66 那条「写死的常数配一条阈值 = 没有阈值」的同一个病。
*
* 所以按 l0 行数等比放大，并保留 3 作下限：`max(3, round(行数 × 3 / 780))`。
* 714 每个人物正好 780 行，算出来还是 3，行为逐字不变；2.1 的 M01 是 23、
* M02 是 19。
*/
const RARE_DF = 3;
/** 标定 `RARE_DF` 时的语料规模（l0 行数）。 */
const RARE_L0_REF = 780;
/**
* 把一个「在 780 行语料上标定的 DF 上限」换算到这个库的规模。
*
* §86.4 立的规矩是「凡拿 DF 当判据的地方都按比例写」，可当时只改了 `RARE_DF`
* 一处。`TOPIC_CAP`（话题锚点的 DF 上限）是同一个病：6 在 714 是 0.77%，
* 在 2.1 的 M01 上只有 0.1%——同一个判据严了近八倍，问句里够格当话题的词
* 因此在长语料上一个都挑不出来。§88 复查时把两处并成这一个换算。
* @param store - needs `countL0`.
* @param identityId - whose turns the frequency is counted over.
* @param base - the ceiling calibrated on a 780-row corpus.
* @returns the same proportion, rounded, never below `base`.
*/
function dfCeiling(store: InstanceType<typeof MemoryStore>, identityId: string, base: number) {
	try {
		const rows = store.countL0(identityId);
		/*
		* `max(base, ...)` 那个下限差点被 §90 撤掉，重跑 714 之后又装了回来。
		*
		* 撤掉的理由听起来很正当：780 行上「≤ 3 次」是 0.38%，28 行的库里同一个 3
		* 是 10.7%，那里几乎每个词都稀有，判据等于没有判据。可实测 714 是
		* 550→547、681→679、690→688（**0 好 3 坏**），坏的两道正是
		* `P17-CASE-007/d15`（稀有实词追档，那个「周哥」的 DF 正好是 3）与
		* `P14-CASE-batch-swimming/d15`（话题链）。714 的 d15/d45 切点只有 460–608 行，
		* 纯比例算出来是 2 / 4——**在标定语料的三分之二规模上，标定值本身还是对的那个值**。
		*
		* 所以这条阈值真正的形状是「比例，但以标定值为下限」：语料变大时放大，
		* 变小到基准的几分之一以内时不动。小库上「几乎每个词都稀有」这件事是真的，
		* 但它在探针里暴露出来的那一半另有原因（`df === 0` 被当成稀有，见下面两个判据里的守卫），
		* 不是这条公式。
		*/
		return Math.max(base, Math.round((rows * base) / RARE_L0_REF));
	} catch {
		/* 查不动就退回标定值：宁可少放一条，也不要把上限放到无限大。 */
		return base;
	}
}
/**
* 这个库里「稀有」相当于几次提及。
* @param store - needs `countL0`.
* @param identityId - whose turns the frequency is counted over.
* @returns the document-frequency ceiling for "rare".
*/
function rareLimit(store: InstanceType<typeof MemoryStore>, identityId: string) {
	return dfCeiling(store, identityId, RARE_DF);
}
function overlapHit(store: InstanceType<typeof MemoryStore>, identityId: string, query: string, row: { text: unknown; aliases?: unknown }) {
	/*
	* 只给**规矩句**开这个口子（§65.5 的第一版量到了为什么）。
	*
	* 无条件放行时 714 工具面 660→649（+6/−17），回退全在「约定和欠账」
	* 「第三方事实」「助手自己说过的话」——那几格的答案原本占着两条指针，
	* 被一个只共享两个泛词的事实挤掉。闸门放宽的老账（§58）又记了一笔。
	*
	* 差别在于：规矩句的答案是**它自己**，放进来就够；普通事实的答案常常
	* 在另一段话里，多一条候选只是多一个抢名额的。所以这里要求这一行同时
	* 有条件词和情景词，别的行一律还按比例算。
	*/
	const text = String(row.text ?? "");
	if (!RULE_MARK.test(text) || !SITUATION_MARK.test(text)) return false;
	/*
	* 「实词」按**整词**判，不按单字判（与 `aliasHit` 同一个修正）。
	*
	* `isThinToken` 是给单字与二元组交集用的：「盘点」因为含一个「点」被判薄，
	* 于是问句「又在盘点周」与规矩句「当周有…盘点就不碰」之间那个最硬的词不算数，
	* 只剩「泥煤」一个，DF 5 > 3，还是被丢。判据要的是「这个词是不是虚的」，
	* 而「盘点」整词里有一个实字就够实。
	*/
	const solid = (token: string) => [...token].some((char) => !THIN_CHARS.has(char));
	const asked = new Set(tokensOf(query).filter(solid));
	const own = new Set(tokensOf(rowText(row)).filter(solid));
	const shared = [...asked].filter((token) => own.has(token));
	if (shared.length === 0) return false;
	if (shared.length >= 2) return true;
	const limit = rareLimit(store, identityId);
	try {
		/*
		* 频率从词表读，不再跑一次排序检索（v9，§106）。原来那一次要取回六行正文
		* 才数得出个数，而闸门只问「有没有超过 limit 行」。
		*/
		const df = store.termDf(identityId, shared[0]);
		return df > 0 && df <= limit;
	} catch {
		return false;
	}
}
/**
* 与问句共享**一个稀有实词**——弱证据，但比「撞上一个泛词」硬得多。
*
* 闸门那 0.25 的比例判据本身就是坏的（分母是整句问句，§58.3），三条旁路各修
* 一小块：别名算同义、规矩句算整句、共享三个实词算硬证据。剩下最常见的一种
* 还没人管：**专名**。「周哥偏好浓茶」和「想顺路给周哥带杯喝的」只共享「周哥」
* 一个词，可那个词在整个人物的对话里只出现三次——它不是巧合，是这道题的主语。
* 同理「那回试读会谁来了」对着一条标题里带「试读」的事件行。
*
* 这一路不进排序、不占名额：命中就落到 `tailRows`，排完序之后有空位才出现
* （与 `solidHit` 同一条「有空位才追加」的规矩，§62 以来唯一不为零和的加行方式）。
* 无条件放行闸门量过是 660→649（§65.5），所以这里只放「稀有」这一种，且只追加。
* @param store - needs `searchL0` for the document frequency.
* @param identityId - whose turns the frequency is counted over.
* @param query - the question.
* @param text - the candidate's searchable text.
* @returns whether one shared content token is rare enough to count.
*/
function rareTokenHit(store: InstanceType<typeof MemoryStore>, identityId: string, query: string, text: string) {
	const own = new Set(tokensOf(String(text ?? "")).filter(solidToken));
	const shared: string[] = [];
	for (const token of new Set(tokensOf(query))) {
		if (!solidToken(token) || !own.has(token)) continue;
		shared.push(token);
		if (shared.length >= 2) break;
	}
	if (shared.length === 0) return false;
	const limit = rareLimit(store, identityId);
	for (const token of shared) try {
		/*
		* 与 `overlapHit` 同一条修正（v9）：这一路是**每个候选行**都问一次频率，
		* 一次检索里它就是那三十几次的主体。词表查找是 O(log n)，与库大小无关。
		*/
		const df = store.termDf(identityId, token);
		if (df > 0 && df <= limit) return true;
	} catch {
		/* 查不动就按「不稀有」处理：追加档，宁可少一条。 */
	}
	return false;
}
/**
* What a stored row can be found by: its own words plus the aliases the model
* wrote on it. Used wherever a decision compares a query against a row, so a
* paraphrase counts as the same words instead of as an unrelated sentence.
* @param row - a fact (with `text`) or anything already rendered to a line.
* @returns the searchable text.
*/
function rowText(row: { text: unknown; aliases?: unknown }): string {
	const aliases = typeof row.aliases === "string" ? row.aliases.trim() : "";
	return aliases.length === 0 ? String(row.text) : `${String(row.text)} ${aliases}`;
}
/**
* Compile a free-text query into an FTS5 MATCH expression. Every token is
* quoted so operators the model types are matched literally; tokens combine
* with implicit AND.
* @param query - raw query text.
* @param limit - maximum number of tokens kept.
* @returns the MATCH expression, or undefined when nothing usable remains.
*/
function compileMatch(query: string, limit = 24) {
	const unique = [...new Set(tokensOf(query))].slice(0, limit);
	if (unique.length === 0) return void 0;
	return unique.map((token) => `"${token.replaceAll("\"", "\"\"")}"`).join(" ");
}
/**
* The same tokens joined with OR instead of FTS5's implicit AND.
*
* `compileMatch` requires *every* bigram of the user's sentence to appear in the
* stored text, which is why a long question almost never recalled a standing
* preference. Recall uses this looser form for the preference zone, where a
* single overlapping bigram is already a useful signal; bm25 still ranks entries
* that match more of them first.
*/
function compileLooseMatch(query: string, limit = 12, contentOnly = false) {
	const all = [...new Set(tokensOf(query))];
	const unique = (contentOnly ? all.filter((token) => !isThinToken(token)) : all).slice(0, limit);
	if (unique.length === 0) return void 0;
	return unique.map((token) => `"${token.replaceAll("\"", "\"\"")}"`).join(" OR ");
}
/**
* 不携带话题的字。
*
* 中文按二元组切分，于是「怎么说的」会被切成 怎么/么说/说的，命中的是一整句
* 问答套话；「后天前交」会切出 后天/天前，命中的是任何提到日子的话。这些字
* 在原话里的密度远高于实词，bm25 于是把「晚上好，她怎么说的」排到「四十分钟
* 啊，他嫌排队」前面——两个都只命中三个二元组，可一个什么也没说，另一个答了
* 这道题。
*
* 判据取保守的一边：二元组里只要有**一个**这样的字就整条算虚。宁可把「我妈」
* 一起丢掉，也不要把「送的」「说的」当成内容词——虚词被当成内容词时，召回的
* 是一堆语法相同、话题无关的句子。
*/
const THIN_CHARS = /* @__PURE__ */ new Set([..."怎么什哪几谁啥呀吗呢吧啊嘛的了是在和与就也都还又再只才而且或不没我你他她它们这那个些后前当时今明昨天年月日号点早晚最初先次来"]);
/**
* 「这个词算不算内容词」——整词判，不按单字判。
*
* 与 `aliasHit`、`overlapHit` 是同一个修正：`isThinToken` 是给单字交集用的，
* 「盘点」因为含一个「点」被判薄，于是最硬的词不算数。判据要的是「这个词是不是
* 虚的」，整词里有一个实字就够实。
* @param token - 一个二元组或一个拉丁词。
* @returns 是否算内容词。
*/
function solidToken(token: string) {
	return [...token].some((char) => !THIN_CHARS.has(char));
}
/**
* 共享的**内容词**够不够多——闸门的第三条旁路。
*
* 前两条旁路各有一个适用范围：`aliasHit` 要求写下来的同义词，`overlapHit`
* 只给规矩句（要求同时有条件词和情景词）。于是普通事实、事件行没有任何旁路，
* 只剩「占问句二元组的四分之一」这一条比例判据。
*
* 而那条比例判据的分母是整句问句（§58.3 / §70.4 量过）：问句三十个二元组，
* 一行只共享三个，比例 0.1，永远过不了 0.25——哪怕共享的是「象棋」「送过去」
* 「周一」这种一个词就够定位的实词。Benchmark 2.1 上量过：79 道未命中题里
* **64 道（81%）库里存在共享 >=3 个实词的候选**，却一条也没进结果。
*
* 所以判据换成「共享的内容词个数」，不除以问句长度。个数门槛是配置项
* `retrieval.solidOverlap`（默认 3，设 0 关闭）——它要做的是把 0.25 那条比例判据
* 从「长问句永远过不了」里救出来，而不是把闸门整体关掉。
* @param query - the question.
* @param row - the candidate; `rowText` supplies its words.
* @param min - how many distinct content tokens must be shared.
* @returns whether the shared content is enough to call this the same matter.
*/
function solidHit(query: string, row: { text: unknown; aliases?: unknown }, min: number) {
	if (!(min > 0)) return false;
	const asked = new Set(tokensOf(query).filter(solidToken));
	if (asked.size < min) return false;
	const own = new Set(tokensOf(rowText(row)).filter(solidToken));
	let shared = 0;
	for (const token of asked) {
		if (!own.has(token)) continue;
		shared++;
		if (shared >= min) return true;
	}
	return false;
}
/**
* 「我这个人是谁」这类问题，问法和记法常常一个字都不重合。
*
* 「我全名咋写」「多大来着」对应的是「我叫沈知夏……24」：问的说全名、年龄，
* 记的说「叫」、说数字。同义不是二元组的活，检索层只能靠一张小小的对照表把
* 两边接上——和 `THIN_CHARS` 一样是手工先验，覆盖面只到最常见的那几组。
*
* 这张表按**属性**分组，且只收「记下来时一定长这样」的说法：
*
* - 名字和年龄共用一组。规则路径存的是整句原话，「我叫沈知夏，知了的知，
*   夏天的夏，24」一句话里两样都有，按属性拆开反而两边都够不着。
* - 生日单列：「生日7月12 公历 别记阴历」。
* - 职业**不收**，试过三轮都负。第一版收「入职/上班/公司/岗位」，职业题从 80%
*   掉到 52.5%；第三轮换成低密度的「全职/兼职/辞职/退休/开工」，仍把「我想更新
*   一下自己的介绍，现在在苏州是做什么工作的」的三条指针全换掉（定位 59/62 →
*   56/62）。原因不在词的密度，在这个属性本身：职业题要的那句话里通常**没有**
*   职业词（「我大学读的是土木工程」），加什么都只能把无关的行抬上来。
*/
const IDENTITY_SAY = [
	{
		/*
		* 「我该写什么名字」不算：问的是备货单上那款点心的名字，不是自己叫
		* 什么。所以「名字」必须带着「我的/我叫什么」一起出现，裸的「名字」
		* 不收——它在中文里太容易指向别的东西。
		*/
		ask: /(全名|我的名字|我叫什么|叫什么名字|姓名|多大|年纪|岁数|几岁|咋写|怎么写)/u,
		say: "我叫 叫我 名字 全名 岁"
	},
	{
		ask: /(生日|出生|哪年)/u,
		say: "生日 出生 公历 阴历"
	},
	/*
	* 下面三条是同一类：**问的人用属性名，记的人用值**。
	*
	* 「我住哪个城市来着」对着「住哈尔滨」，「有什么视力问题」对着「我有近视」，
	* 「我的专业」对着「我大学读的是土木工程」。三组二元组一个都不相交，排序怎
	* 么调都够不着——那句话压根没进候选集。这是 §52.5 说的「问句与原文用两套词」，
	* 而 RAG 能靠查询扩展绕过去，我们也能：把属性名映射回库里真实用过的说法。
	*
	* 收紧在三点上：
	*   1. 只收**具体**词。前两版收过「工作 / 上班 / 公司 / 岗位」，职业题从 80%
	*      掉到 52.5%——补充短语在排序里是独立的一档（`led`），命中就直接领先，
	*      而「上班」在日常对话里的密度高到能把任何一轮顶上来。这一版又试了一次
	*      「全职 / 兼职 / 辞职 / 退休 / 开工」，仍然负：「我想更新一下自己的介绍，
	*      现在在苏州是做什么工作的」是职业题，这三行把它的两条指针全换成了别的
	*      轮，定位从 59/62 掉到 56/62。职业题一律不收（同一条教训第三次）。
	*   2. `ask` 必须问得明确。「工作」单独出现不算（「我工作还没做完」）。
	*   3. 只在派生层空手时才挂（见 `identitySay` 的调用处），不是每条查询都挂。
	*
	* 「住哪个城市」这条**故意没加**：库里那句是「住哈尔滨」，二元组是「住哈」，
	* 补一个「住」字进 FTS 也是单字，跟任何索引都对不上。它要的是槽（城市→哈尔滨），
	* 不是查询扩展——加了只会骗自己。
	*/
	{
		ask: /(视力|近视|远视|散光|戴眼镜|眼睛好不好)/u,
		say: "近视 视力 眼镜 散光 度数"
	},
	{
		/*
		* `学校 / 毕业` 不收：「周六义卖和周日学校活动，小韦分别负责什么」会被
		* 这一行挂上补充短语，两条指针全换成不相干的轮（相似事件 90% → 80%）。
		* 「专业」本身已经够窄。
		*/
		ask: /(专业|大学读|读的什么|学历)/u,
		say: "大学 专业 毕业 系"
	}
];
/**
* 这句问的是哪几个属性，以及库里对应的说法。
* @param query - the question.
* @returns 空格分开的补充短语；没有对应属性时是空串。
*/
function identitySay(query: string) {
	const parts: string[] = [];
	for (const row of IDENTITY_SAY) if (row.ask.test(query)) parts.push(row.say);
	return parts.join(" ");
}
/**
* 问「称呼」时的补充短语。
*
* 与 `identitySay` 同一条思路、同一处挂载，只是换成称谓这一格。「我让你改口
* 那事从哪天开始，当时怎么说的」问的是**一次改动**，而原话里一个「改口」都没
* 有——它说的是「以后别叫谈女士了，听着像法院送达文书似的，只叫书宁」。两组二
* 元组零相交，池子里连候选都没有，排序怎么调都够不着（`P17-CASE-012` 四个时点
* 里三个是这样丢的）。
*
* 只收三种真正表达「改口」的写法，不收「叫我」「名字」：
*   · 「别叫」「只叫」——改口的动作本身；
*   · 「以后别叫」——同一件事的完整形状。中文里「叫我」密度极高（「叫我回苏州
*     带着」），挂上它就是给每一道带「称呼」字样的题塞一个磁铁。
*
* 只在派生层空手时挂（调用处那一段的前提），且命中即领先（`rankQuoteRows` 的
* `led` 那一档），与身份那几组完全同构。
* @param query - the question.
* @returns space-joined extra phrases, empty when the question is not about address.
*/
function addressSay(query: string) {
	/*
	* 只认「有一次改动」的问法，不收「叫我什么」「称呼」这种**问现状**的。
	*
	* 后者原话里本来就有「叫」字，字面通道已经够得着；挂上「别叫/只叫」反而
	* 把真正那句「平时叫卷卷，赶截稿叫卷卷老师」挤掉——714 上量到的是
	* `P20-CASE-020` 四个时点全退（`+1/−4`，那 4 个就是这道题）。
	*/
	if (!/(改口|改叫|改成什么|改成了什么|改成啥)/u.test(query)) return "";
	return "别叫 只叫 以后别叫";
}
/**
* 这个二元组算不算内容词。
*
* 数字与拉丁词一律算内容：`4月11号` 里真正有区分度的是 `4`、`11`，把它们当
* 虚词丢掉，日期题就只剩「月」「号」两个所有人都有的字。
*/
function isThinToken(token: string) {
	if (/\d/u.test(token) || /[A-Za-z]/u.test(token)) return false;
	/*
	* 「我爸」「我妈」不算虚词。
	*
	* 代词本身不携带话题，但它后面那个字常常是整道题唯一的锚点：「我爸明天要
	* 坐很久，路上要注意什么」与「腰不好，久坐得垫个小枕头」一个实词都不共享，
	* 能连起来的只有「我爸」这个指代。把它一起当虚词丢掉，答案就再也回不来。
	* 只放行「代词 + 一个字」这一种形状，`我们`、`你的`、`那段` 仍然是虚的。
	*/
	if ("我你他她它们".includes(token[0]) && !THIN_CHARS.has(token[1])) return false;
	return [...token].some((char) => THIN_CHARS.has(char));
}
/**
* 原话候选按「命中几个内容词」重排。
*
* bm25 的长度归一化让短句占便宜，而交付、结果、改动这些答案句天然更长——「写
* 好了，交稿。夜雾从樟树渡口的水面漫上来……」排在「4月11号前给你写……那段」
* 十几位之后，于是模型读到的永远是当初的约定，永远读不到后来的那一句。
*
 * 这里只做重排，不做过滤：一个内容词都不命中的行被压到队尾，但不清空。整句都
 * 由虚词组成的问句（「后来怎么样了」）本来就该退回 bm25 的原序。
 * @param rows - bm25 candidates, each with its `bm25`.
 * @param query - the user's question.
 * @param aux - 与问句 OR 在一起、单独把某一类行拉进候选池的补充短语。
 * @returns 按内容词命中数降序、同分按 bm25 升序的候选，附命中数。
 */
function rankQuoteRows(rows: { id: number; sessionId: string; turn: number; role: string; text: string; createdAt: number; bm25: number }[], query: string, aux = "") {
	/*
	* 排名的词表必须和召回的表达式是同一套。
	*
	* 「我全名你还记得怎么写吗」问句里的词一个也不在库里：答案是「我叫谈书宁，
	* 谈是谈话的谈……」。身份意图那一路把「我叫/生日」OR 进表达式之后，这一行
	* 确实进了候选池——然后被这里按**问句**的内容词重排，命中 0 个，排到最后，
	* 两个指针都花在「有个当事人的名字我到现在还记得」这种字面撞上的句子上。
	* 召回按 A∪B 拿、排序按 A 排，B 拿回来的东西等于白拿。
	*
	* 补充短语因此单列一档，不做词表合并：`我叫` 拆成二元组会被 `isThinToken`
	* 判成虚词（「我」在虚字表里），并进去等于没加。按短语字面命中，命中就直接
	* 领先——这一路只在问句自己的词在库里不存在时才会挂上，它命中的行就是这道题
	* 唯一可能答对的那一行。
	*/
	const phrases = String(aux).split(/\s+/u).filter((part) => part.length >= 2);
	/*
	* 引述框架不参与计数（见 `QUOTE_FRAME`）。它仍在召回表达式里，只是不再被
	* 当成「这一行答了这道题」的证据。
	*/
	const strong = [...new Set(tokensOf(query))].filter((token) => !isThinToken(token) && !QUOTE_FRAME.test(token));
	const scored = rows.map((row) => {
		const text = String(row.text);
		const own = new Set(tokensOf(text));
		let hits = 0;
		for (const token of strong) if (own.has(token)) hits += 1;
		const led = phrases.some((phrase) => text.includes(phrase));
		return {
			row,
			hits,
			own,
			led
		};
	});
	return {
		rows: scored.sort((a, b) => Number(b.led) - Number(a.led) || b.hits - a.hits || a.row.bm25 - b.row.bm25),
		strong
	};
}
/**
* 问句在问「后来」吗。
*
* 同一话题在时间轴上至少有两点是有用的：当初怎么说的，和后来成了什么样。中间
* 的过程可以省，这两点不能省。问句里出现这些词时，第二个指针就该落在更晚的那
* 一端，而不是第二条同样出自「当初」的句子。
*/
const LATER_INTENT = /(后来|之后|以后|最后|最终|结果|到底|交完|完后|成了|办完|弄完|送到|交齐|有没有|进展|还欠|还剩)/u;
/**
* 问句在问「这件事走到哪了」（§63）。
*
* 与 `LATER_INTENT` 不是一回事：那一张管的是**两个时间端里取哪一端**，前提是两端
* 都已经在候选池里。这一张管的是**第二端根本不在池里**——「上次聊灯箱时，事情
* 进行到哪一步了」和答案「师傅发来报价了」共享零个字：问句说「灯箱」，那句说
* 「师傅/报价」，中间靠的是同一个话题，不是同一批词。714 上量下来，问句二元组
* 与这些证据整轮零覆盖的 25 条只压 8 个题号，其中真正属于「这一轮没说是哪件事」
* 的只有 `P12-NEW-005` 一个（三个时点）；而且**没有一条**是靠加重某个词能召回的。
*
* 所以它不参与打分，只决定「要不要去话题链上取一条」。
*/
const PROGRESS_INTENT = /(?:进行到哪|到哪一步|到哪了|进展|办成|办完|讲完|讲到哪|接着|还算数)/u;
/**
* 「上次聊的**那个东西**」叫什么。
*
* 进度问句里，话题名几乎总是挂在「聊/说/讲/编/关于」后面，后面再跟一个「时/的/
* 那」，这一段就是被谈的那件事：「上次聊灯箱时」→ 灯箱，「我想接着编夜摊那段」→
* 夜摊。判据只收这四个动词 + 五个右边界，不猜语义；抓不到就返回 `null`，退回到
* 按文档频率挑（`topicAnchor`）。
*/
function topicPhrase(query: string | null | undefined) {
	const match = /(?:聊|说|讲|编|关于)([^，。！？；、\s]{2,6}?)(?=时|的时候|的|那|这|，|。|？|！|$)/u.exec(String(query ?? ""));
	return match === null ? null : match[1];
}
/**
* 引述框架：说的是「我引用你以前那句」，不是句子自己的内容。
*
* 「你之前说过提醒我收工会提前多久」里，真正的内容词是「提醒/收工/提前/多久」，
* 「你之/之前/前说/说过」只是在指路。可它们在原话里遍地都是——「你之前就说过
* 周哥喝浓茶…」整句靠这四个字就能排到候选池第二，把真正答了题的那句（「提前
* 半小时说一声」）挤掉。
*
* 这是 §45.4 那张虚词表的同类，区别在层级：那里剔的是「怎么/说的」这种语法词，
* 这里剔的是**引述框架**——它带着实词的样子，但对本题不提供任何信息。
*
* 只剔二元组，不动召回表达式：这些话仍然是召回要用的入口（库里那句承诺就是
* 用「之前说」写的），剔的是排序时把它们当成内容。
*/
const QUOTE_FRAME = /^(你之|之前|我之前|前说|前就|就说过|说过|跟我说|跟我讲|当时说|那时说|记得|还记|你说|你讲|跟他说)/u;
/**
* 完成态与未完成态的标记。
*
* 「后来交了吗」问的是一次状态变化，而话题线上至少有两句话都提到这件事：一句
* 说「还没交，逾期了」，一句说「写好了，交稿」。两句都与话题高度相关，谁分高
* 取决于措辞长短——这正是纯词面排序永远分不出来的那一层。记忆库里唯一不需要
* 理解的信号是时态：`交稿/送到/办完` 是完成态，`还没/逾期/欠着` 是未完成态。
* 问「后来」时，先取完成态的那一句。
*/
const DONE_MARK = /(好了|交稿|交了|交给|交齐|送到|送给|办完|弄完|做完|完成|已经|成了|收下|拿给|给了)/u;
const UNDONE_MARK = /(还没|没交|未交|逾期|欠着|拖着|没去|没做|没弄|没买|不去了|算了)/u;
/**
* 问句在要两件并列的事吗。
*
* 「耳机和围巾分别送到哪了」要的是两条不同的句子，两条常常写在同一晚；这时按
* 「跨天」挑第二条会把其中一件换成别的话题。反过来，「后来还有下文吗」要的正
* 是另一个日子。同一套排序服务不了两种问法，得先看问的是哪一种。
*/
const PAIRED_INTENT = /(分别|各自|各是|两件|两个|都送到|都放|都寄)/u;
/** 问句点名了时间轴的另一端，第二条就该往种子之前找。 */
const EARLIER_INTENT = /(最初|最早|一开始|原先|起初|当初|第一次|头一回)/u;
/*
* 原话通道「问量就优先挑带数值那句」试过一版，撤回（v0.2.44，design §52）。
*
* 动机很直接：`P17-CASE-025` 要的是「快一个钟头」和「四十分钟」两个量，而排在前
* 面的候选是「明天还得陪我爸去开药，他嫌排队」——去之前的计划句，一个量也没有。
* 于是加一条：问句在问量时，第二条优先给带时长的那句（中文数字一起收，语料里写
* 的是「四十分钟」「快一个钟头」，阿拉伯数字反而是少数）。
*
* 62 题读数四项一个没动（定位 95.2 · 前1/2/3 = 83.9/95.2/95.2 · 要点 77.8 ·
* 全中 67.7），逐题看是 4 好 3 差：
*   好  `P17-CASE-029` ×3，补上「提前半小时」那句，要点全中 false → true；
*       `P16 added-unknown_price`，多一条报价格的原话；
*   差  `P17-CASE-020` ×2，第二指针被换成「好，就提前半小时说一次」——那是**提醒**
*       的提前量，不是戒奶茶的解禁日期，属于另一件事，真答案 turn 168 因此掉队；
*       `P17-CASE-025` 判差是口径问题（它覆盖的证据 fact 分组少一组），语义上其实
*       比原来好：两个量都拿到了。
*
* 根因一句话：**「带数值」不等于「这件事的数值」。** 要分开这两者，得先知道这句
* 话在说哪件事——实体/属性绑定，抽取层的事。拿「有没有数字」去代理它，等于用一个
* 更粗的信号猜一个更细的判断，救一题的价钱是打坏另一题。这是第四次在排序层补抽
* 取层的洞（前三次见 §51.2），结论一致。
*
* 「丢掉一条之后从备选补位」也一并撤了。它确实救回了 `P17-CASE-020` 缺的那条，
* 但指针从 100 条涨到 124 条、有用率从 49% 掉到 41%——补回来的多是排名靠后的弱
* 候选。名额浪费是真的，那 24 条噪声更贵。
*/
/*
* 一句话是不是在许下一件事，以及另一句话是不是在交代它的结果。
*
* 这两件事的词面交集经常是零。「我欠你三件夜班见闻，三天内讲完」和「先还一件，
* 王琳吃关东煮要加两包辣油，还剩两件」共享的二元组一个也没有：前者说欠，后者说
* 还；前者说夜班，后者说人名。按词检索永远够不着，可它们明明是同一件事的两端，
* 而且中间只隔了一天。能连起来的只有「承诺 → 履约」这个结构。
*
* 两张表都不能收「完成词」。「送到」「办完」是结果不是承诺，混进来就会把一句
* 已经办完的话当成新许的愿，然后给它接一条根本不存在的链——「耳机送到前台了」
* 后面接上「先还一件」，两条都是真的，合起来是假的。
*/
const COMMIT_MARK = /(答应|说好|讲好|欠|记着|回头|改天|之前给|交给你|带给你)/u;
/*
* `l0` 行的到期日**不再放内存缓存**（v8）。
*
* 这里原来是一个挂在 store 上的 `WeakMap`，注释写的是「跨轮累积的内存状态不能在
* 回退后活下来」——那句话本身是对的，但它推导出的做法只对了一半：回退后缓存消失
* 确实安全，可代价是**每题第一次渲染块都要把整库重扫一遍**，而这件事一个字都不
* 改变输出。把解析结果落到 `l0_due` 表里，缓存跟着库一起回退，既满足那条约束，
* 又不必重算。`resolveDue` 仍要跑十几次正则加 `Intl`，所以写侧一次、读侧零次
* 依然是要的——只是「存哪儿」从进程内存换成了库。
*/
const SETTLE_MARK = /(还了|还一|还两|还三|还完|还剩|交了|交齐|交给|交稿|送到|送给|办完|弄完|做完|讲了|讲完|写完|已经|成了|收下|给了|没交|没去|没弄|没做|逾期|拖着|欠着)/u;
/**
* 问句在问「交代过的那些事」。
*
* 链指针是给「欠着的东西后来怎么了」用的。种子是不是承诺句只是一个必要条件：
* 任何一句话都可能顺手许下点什么，而问「我姐喝咖啡什么口味」时，把它后面第一句
* 「办完了」接上去是纯粹的噪音——真实数据上它替掉的正好是一条正确答案。
*/
const OWED_INTENT = /(欠|答应|说好|讲好|办完|办成|交齐|交完|交了|送到|还欠|还剩|还了|讲了|讲完)/u;
/** 履约句通常很短；长段是多件事混在一起，不该被整段当成「结果」。 */
const SETTLE_MAX_CHARS = 140;
/** 找履约句时往后翻多少轮、最多看多久——一段长对话里翻到底没有意义。 */
const CHAIN_SCAN = 200;
const CHAIN_WINDOW = 30 * 864e5;
/**
* 接上履约那句之后，原话通道最多给几条指针。
*
* 比 `rawHits`(2) 多一条，只在链真的接上时如此：这一步是加一条已经确认的结局，
* 不是放宽挑选门槛，所以不给它单独的可配置项——它只有「接上」和「没接上」两种。
*/
const CHAIN_SLOTS = 3;
/**
* 话题链：锚点用「问句里最稀的那个内容二元组」，不用 bm25 的种子（§63）。
*
* 种子是「和问句共享最多实词的那一行」，可问「上次聊灯箱时，事情进行到哪一步了」
* 时，抢到种子的是含「上次/事情」的闲话，真正提到灯箱的那一轮只有 1 个二元组
* 命中、排在后面。而 **DF 本身就是「这个词有多专指」**：灯箱全卷 1 行，上次几十行。
*
* 上限：DF 大于 `TOPIC_CAP` 的不算话题（「后来」这种词到处都有，用它当锚点等于
* 把整段历史拖进来）；DF 为 0 的也不算（问句用了库里没有的说法，比如「搬家」在
* 那个人的嘴里一直是「搬」——这一格 §63 量过，靠规则补不了）。
*/
const TOPIC_CAP = 6;
/**
* `TOPIC_CAP` 在这个库上相当于几次提及（§88）。
*
* 与 `RARE_DF` 同一把尺子（`dfCeiling`）：714 的 780 行算出来还是 6，行为逐字
* 不变；2.1 的 M01 是 46、M02 是 38。
*
* 读数上这几乎是一次零变化的改动（§89：2.1 的 212 题里 207 题检索文本一字未变，
* 命中一题未动）——留它的理由不是收益，是一致性：`topicAnchor` 取的是问句里 DF
* **最小**的那个二元组，长语料上专名照样稀疏，上限本来就没卡住；可同一个判据只在
* 短语料上成立这件事本身是错的，§86.4 那条规矩要落全。
* @param store - needs `countL0`.
* @param identityId - whose turns the frequency is counted over.
* @returns the document-frequency ceiling for a topic anchor in this corpus.
*/
function topicLimit(store: InstanceType<typeof MemoryStore>, identityId: string) {
	return dfCeiling(store, identityId, TOPIC_CAP);
}
/** 锚点那一轮之后最多翻多少轮找「接着说这件事的那一轮」。 */
const TOPIC_SCAN = 8;
/**
* 「最近几轮在谈这件事」的扫描深度（§77）。
*
* 判据换成「和整句问句共享两个内容词」之后，命中行不再是一次 FTS 的首位，而可能
* 排在几百行里任何一个位置；所以要按 `created_at DESC` 往回翻一段。60 行是量出来
* 的：M02 上每题平均 37–47 行共享 ≥2 个内容词（最多 465），翻 60 行总能拿到最新的
* 三条；M01 更小。
*/
const TOPIC_RECENT_SCAN = 60;
/** 话题链指针的时限：和承诺链同一个窗口。 */
const TOPIC_WINDOW = 30 * 864e5;
/**
* 把命中的那一轮扩成一小段对话。
*
* 一段话常常横跨几轮：用户先起个头，下一轮补细节，再下一轮补条件。命中第一句
* 时后面那两句才是答案，而它们跟第一句的词面交集经常是零——「想起来我爸」和
* 「腰不好，久坐得垫个小枕头」一个二元组都不共享，再好的词面重排也连不起来。
* 能连起来的只有时间：同一段对话里的相邻轮，间隔是分钟级，跨话题则往往是半天
* 以上。所以这里只按时间与篇幅扩，不看词。
* @param meta - `turnMeta` 的结果，包含命中轮在内的连续几轮。
* @param seedIndex - 命中轮在 `meta` 里的下标。
* @returns 扩展后的 l0 行区间。
*/
function widenTurn(meta: { turn: number; from: number; to: number; at: number; chars: number }[], seedIndex: number, opts: { maxTurns: number; maxChars: number; gapMs: number }) {
	const seed = meta[seedIndex];
	let first = seedIndex;
	let last = seedIndex;
	let chars = seed.chars;
	let turns = 1;
	for (let index = seedIndex + 1; index < meta.length && turns < opts.maxTurns; index++) {
		if (meta[index].at - meta[last].at > opts.gapMs) break;
		if (chars + meta[index].chars > opts.maxChars) break;
		chars += meta[index].chars;
		last = index;
		turns += 1;
	}
	for (let index = seedIndex - 1; index >= 0 && turns < opts.maxTurns; index--) {
		if (meta[first].at - meta[index].at > opts.gapMs) break;
		if (chars + meta[index].chars > opts.maxChars) break;
		chars += meta[index].chars;
		first = index;
		turns += 1;
	}
	return { from: meta[first].from, to: meta[last].to };
}
/** 一段对话的边界：3 轮、500 字、间隔不超过 10 分钟。 */
const QUOTE_FRAGMENT = {
	maxTurns: 3,
	maxChars: 500,
	gapMs: 6e5
};
/**
* Approximate token count for budgeting. CJK characters cost about 0.65
* tokens, Latin text about one token per four characters, and punctuation
* almost nothing; this errs on the generous side.
* @param text - the text to measure.
* @returns an estimated token count.
*/
function estimateTokens(text: string): number {
	let cjk = 0;
	let latin = 0;
	let other = 0;
	for (const char of text) if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) cjk++;
	else if (/[A-Za-z0-9]/u.test(char)) latin++;
	else other++;
	return Math.ceil(cjk * .65 + latin / 4 + other * .25);
}
/** Clip text to `maxChars`, appending an ellipsis when something was cut. */
function clip(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}
/**
* 从原话里挑一句**摘要没写进去**的话（§125）。
*
* 事件行的问题是摘要改写成第三人称，原话的字被洗掉了（M02 摘要覆盖原话
* 二元组 21.4%）。把原话开头直接贴上去不管用：M02 有一批事件的 `title` 就是
* 原话的第一句，贴上去只是把同一句话印两遍（实测 `#E151` 逐字重复）。
*
* 所以按句切开，算每个句子有多少已经出现在摘要里，取「重叠最少」的那一句。
* 全都重叠（摘要本来就是照抄的）就返回 `null`，一个字都不加。
*/
function lostSentence(head: string, summary: string, maxChars: number) {
	const norm = (text: string) => text.replace(/[^\u4e00-\u9fff0-9A-Za-z]/g, "");
	const flat = norm(summary);
	if (flat.length === 0) return null;
	const pieces = head.split(/[。！？!?\n]/).map((one) => one.trim()).filter((one) => norm(one).length >= 12);
	let best: string | null = null;
	let bestScore = 1;
	for (const piece of pieces) {
		const own = norm(piece);
		let seen = 0;
		let total = 0;
		for (let at = 0; at + 6 <= own.length; at += 2) {
			total += 1;
			if (flat.includes(own.slice(at, at + 6))) seen += 1;
		}
		const score = total === 0 ? 1 : seen / total;
		if (score < bestScore) {
			bestScore = score;
			best = piece;
		}
	}
	if (best === null || bestScore >= .5) return null;
	return clip(best, maxChars);
}
/** Note appended to a message that was cut before storage, so nobody assumes it is whole. */
const TRUNCATION_NOTE = (kept: number, total: number) => `\n…[已截断：原消息 ${total} 字，仅保留前 ${kept} 字。要留存全文请调大 l0.maxCharsPerMessage，或分段发送]`;
/**
* Prepare one message for L0.
*
* Redaction always runs on the whole message. The cap, when enabled, only drops
* the tail — and says so in the stored text: a silent cut makes the model read a
* partial log or code block as if it were complete.
* @param text - already-redacted message text.
* @param maxChars - storage cap in characters; `0` or negative stores verbatim.
* @returns the text to store.
*/
function storeText(text: string, maxChars: number) {
	if (!(maxChars > 0) || text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}${TRUNCATION_NOTE(maxChars, text.length)}`;
}
const SECRET_PATTERNS = [
	{
		pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
		mask: "[redacted private key]"
	},
	{
		pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gu,
		mask: "[redacted api key]"
	},
	{
		pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
		mask: "[redacted token]"
	},
	{
		pattern: /\bAKIA[0-9A-Z]{16}\b/gu,
		mask: "[redacted access key]"
	},
	{
		pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/giu,
		mask: "Bearer [redacted]"
	},
	{
		pattern: /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"',;]{4,}/giu,
		mask: "[redacted credential]"
	},
	{
		pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/gu,
		mask: "[redacted phone]"
	},
	{
		pattern: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/gu,
		mask: "[redacted id number]"
	},
	{
		pattern: /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/gu,
		mask: "[redacted card number]"
	}
];
/**
* Remove credential-shaped material before anything is written to disk.
* Detection is deliberately conservative: it protects obvious keys, phone
* numbers and identity numbers, and leaves ordinary prose alone.
* @param text - any text bound for storage.
* @returns the text with secrets masked.
*/
function redactSecrets(text: string) {
	let out = text;
	for (const { pattern, mask } of SECRET_PATTERNS) out = out.replace(pattern, mask);
	return out;
}
/** Whether the text looks like it carries a credential. */
function containsSecret(text: string) {
	return SECRET_PATTERNS.some(({ pattern }) => {
		pattern.lastIndex = 0;
		return pattern.test(text);
	});
}
const INSTRUCTION_MARKERS = [
	/记住/u,
	/别忘/u,
	/以后(?:都|要|不要|每次)/u,
	/每次(?:都|要)/u,
	/不许/u,
	/禁止/u,
	/务必/u,
	/一定要/u,
	/\b(?:always|never|remember to|from now on|must not|do not)\b/iu
];
/**
* 界线：这个人划下的「别提这件事」。
*
* 它和偏好不是同一类东西。偏好说「我喜欢什么」，只要在被问到时答对就行；界线说
* 「这件事你别开口」，它在**每一次**回复前都成立——而现在的规则路径把它当普通
* 事实存，靠相似度召回。于是「陪我说两句」这种问句（一个实词都没有）永远想不起
* 「退稿邮件别提」，模型拿到的是一份自洽的清单，说完才发现踩了线。
*
* 判据只认**对助手说的**那句话：
*   - 有你/您：「你别主动提」「你也别提」
*   - 「别主动」本身就是对听着的人说的
*   - 「先别问/先别说」，是把话头按住
*   - 「也/就别提」，是接着上一句再补一句禁令（「公开的时候也别提那位读者的名字」）
*
* 三条不收：
*   1. 故事里的引语——`老褚只说“别问夜船”`。先把成对引号整段剔掉再判，否则一
*      本小说能给这个人装上十条永远生效的禁令。
*   2. 「又一句别问夜船」——「别」字贴在别的字后面，不是在吩咐谁。
*   3. 「先别问那么细」这类——它确实是让助手打住，收进来只是多一行噪声，比漏掉
*      一条真界线便宜，所以收。
*/
const BOUNDARY_MARKERS = [
	/*
	* 「莫」和「别」并列。P16 那位说话带方言：「你莫主动问她成绩，也莫说考试
	* 考不上怎么办那种话」——只认「别」的话，这个人一条界线都抽不出来，而那道
	* 姐姐备考的题要的正是这一句。
	*/
	/(?:你|您)(?:就|也|都|先|千万)?(?:莫|别)(?:主动)?(?:再|老|总)?(?:提|问|追问|追着问|聊|说)/u,
	/(?:莫|别)主动(?:再)?(?:提|问|说|聊)/u,
	/先(?:莫|别)(?:提|问|说|聊)/u,
	/(?:也|就)(?:莫|别)(?:主动)?(?:再|老|总)?(?:提|问|说|聊)/u,
	/(?:这事|那事|这些|那些|那件事)[^。，！？]{0,10}(?:先)?搁着/u,
	/不想(?:提|聊|说)[^。]{0,8}(?:别|莫)/u,
	/*
	* 存不下来的界线：「都别记」。
	*
	* 前面的表全是「别**说**」——说话侧。P17 那位划的是**记账侧**：「工作里卷宗
	* 的当事人姓名、案号、未成年人信息都别记，只记我的情绪和流程」。一个「别记」
	* 都不收的话，他唯一一条明确界线在库里根本不存在（实测：这句话在 0.2.48 的
	* 偏好区里一条也没有），检索也就无从谈起。
	*
	* 只认「别」贴着记/录/存——「别忘了记着吃药」是提醒，不是禁令。
	*/
	/(?:都|也|就|先|千万)?(?:别|莫)(?:记|录|存档|存着|存下来|写进|写进去)/u,
	/*
	* 「先别在**她面前**提」——禁令和动词之间夹了一个「在谁面前」。
	*
	* 上面几条都要求「别」紧贴动词，于是 P14 那道礼物的界线一个字都抽不出来：
	* 「先别在她面前提，我怕惊喜没了」。这条界线的情形不是「我情绪低」，是
	* **她在场**——两句合起来才说得清：什么时候不能说（她旁边）、为什么（惊喜）。
	*
	* 夹字放宽到六个字，只认「在/当…面前/跟前」这一种形状，别的位置不放开：
	* 「别把这事想到明天」没有「面前」，不该算界线。
	*/
	/(?:先|千万|再)?(?:莫|别)(?:在|当)[^，。；！？]{0,6}?(?:面前|跟前)(?:再|又)?(?:提|说|问|聊)/u
];
/**
* 什么时候该把界线端出来。
*
* 界线的文本里没有一个字和「陪我坐一会儿」「我有点心烦」共享，任何按词召回的
* 通道都够不着它（0.2.48 的 714 里，`敏感的事` 12 行未覆盖的 `toolR10` 全是 0）。
* 但它服务的情形是固定的：**这个人情绪低的时候**。这不是同义词，是触发条件——
* 所以放在查询侧只做一件事：判断要不要把台账翻出来，不参与任何词的匹配。
*
* 表收得很窄。「累」「烦」单字不收：「倒也不烦」「不熬夜」都在正常叙述里出现，
* 收了会让每一轮闲谈都翻一遍台账。只收明确对着助手说的那几种说法。
*/
const BOUNDARY_SITUATION = /(?:心烦|心里堵|堵得慌|很卡|写得很卡|陪我|说两句|压力大|有压力|替他累|替她累|有点累|撑不住|难受)/u;
/**
* 第二种情形：**有第三方在场 / 产物要给别人看**。
*
* 界线的触发条件不止「我情绪低」一种。这两个说法在本语料里各对应一组界线：
*
*   周宁就在旁边，我想找画册，帮我问一句。
*     → 「先别在她面前提，我怕惊喜没了」
*   读者群想听近况，帮我写一句感谢支持的话。
*     → 「公开的时候也别提那位读者的名字」
*
* 它们的共同点不是情绪，也不是相似度，而是**这句话会被第三个人看到**。这正是
* `permission as runtime state` 的另一种取值：运行时状态不是「低落」，是「有
* 听众」。按相似度召回永远够不着——「发读者群」和「别提那位读者的名字」没有
* 一个实词共享。
*
* 表同样收窄。「发」单字不收（「头发」「发货」都会误触），只收明确的对外动作；
* 「在」不单独收，只认「旁边/在场/当面/当着」这几种真的有人站在那儿的说法。
*/
const BOUNDARY_WITNESS = /(?:公开|读者群|粉丝群|群里|公布|对外|发到|发给|就在旁边|在旁边|在边上|在场|当面|当着)/u;
/** 成对引号里的整段话，判断界线前先剔掉。 */
const QUOTED_SPAN = /[“「『][^”」』]{0,200}[”」』]/gu;
/**
* 这句话是不是在给助手划界。
* @param text - candidate statement.
* @returns whether the speaker told the assistant not to bring something up.
*/
function looksBoundary(text: string) {
	const bare = String(text).replace(QUOTED_SPAN, "");
	return BOUNDARY_MARKERS.some((pattern) => pattern.test(bare));
}
/**
* Whether a statement is an instruction about how to behave. Such statements
* are isolated into the preference zone instead of normal recall (Q44).
* @param text - candidate statement.
* @returns true for behavioural instructions and standing rules.
*/
function looksInstructional(text: string) {
	if (looksBoundary(text)) return true;
	return INSTRUCTION_MARKERS.some((pattern) => pattern.test(text));
}
const PREFERENCE_MARKERS = [
	/我(?:最)?(?:喜欢|偏好|爱|讨厌|不喜欢|习惯|想要|希望)/u,
	/我(?:的)?(?:生日|名字|住|在|是)/u,
	/\bI (?:like|love|prefer|hate|dislike|live in|work at|was born)\b/iu
];
/*
* Negative preferences. 「我不吃香菜」 is the canonical standing preference and
* the rule path has never been able to see it: `PREFERENCE_MARKERS` collects
* 不喜欢 but not 不吃, so the one sentence everyone tests memory with was the
* one it dropped.
*
* The reason it was left out is real — 「今天不吃早饭」 has the same shape and is
* a one-off. Writing that into the preference zone means every later meal gets
* vetoed by a Tuesday, and the user has no way to explain that it was never a
* taste. So the marker alone is not enough; `looksDietary` asks when as well.
*/
const DIET_MARKERS = [
	/(?:不吃|不喝|不碰|受不了|忌口|戒了|戒掉|过敏)/u,
	/\b(?:do not eat|don't eat|allergic to|can't stand|gave up)\b/iu
];
/**
* Whether a time word sits right before the marker, which turns a standing
* preference into a single meal.
*
* Deliberately narrow: only a same-day word counts. 「我下个月不吃辣」 is still a
* preference with a date on it, and dropping it would lose the only kind of
* statement that has both.
*/
const SAME_DAY_BEFORE = /(?:今天|昨天|昨晚|今晚|中午|早上|这顿|这两天)[^，。！？]{0,3}$/u;
/**
* Whether a statement carries a stable personal preference or profile fact.
* @param text - candidate statement.
* @returns true for preferences, profile rows and standing dietary limits.
*/
function looksPreference(text: string) {
	if (PREFERENCE_MARKERS.some((pattern) => pattern.test(text))) return true;
	for (const pattern of DIET_MARKERS) {
		const at = text.search(pattern);
		if (at < 0) continue;
		if (SAME_DAY_BEFORE.test(text.slice(Math.max(0, at - 12), at))) continue;
		return true;
	}
	return false;
}
/** Identity rows: name, home, employer, birthday, marital status. */
const PROFILE_MARKERS = [
	/(?:我叫|我的名字|我住|我在.{0,12}(?:工作|上班|上学)|我的生日|我(?:今年)?\d+岁|我(?:已经)?(?:结婚|离婚|毕业))/u,
	/\b(?:my name is|i live in|i work at|my birthday)\b/iu
];
/*
* What the user did, ran into, or got to. This group did not exist, and its
* absence is what a real store showed: 13 episodes, 10 with no facts at all,
* six of them technical. Those episodes were not empty — 「今天把迁移脚本改完了」
* carries the only sentence anyone would later search for. The rubric simply
* had no slot for "something he did", so the fallback returned nothing and the
* episode became a title-only block.
*
* The group is intentionally broad, because it only runs when there is no
* model, and the choice there is between a rough searchable row and silence.
* It cannot run away: at most six rows per segment, sentences over 220
* characters and anything credential-shaped are dropped first.
*/
const EXPERIENCE_MARKERS = [
	/我(?:今天|昨天|前天|上周|上个月|刚才|刚刚|昨晚|已经|终于|还是|又|刚)?[^，。！？]{0,8}(?:做|写|改|修|弄|跑|发|交|签|买|卖|换|搬|辞|退|报|考|约|见|开始|完成|搞定|上线|提交|部署|跑通|入职|离职)/u,
	/我(?:遇到|碰到|发现|卡在|正在|在弄|在改|在写|在跑|在等|试了|定了)/u,
	/*
	* 中文说话经常不带主语：「今天把迁移脚本改完了」没有「我」，而它恰恰是
	* 这段对话里唯一值得记的一句。上面的词表全要求「我」，于是这句话在降级
	* 路径上仍然一条也抽不出来 —— 补了「经历」这一组却漏掉最常见的句式，
	* 等于没补。这两条不需要主语，靠「完成态动词」站位。
	*/
	/把[^，。！？]{1,16}(?:改完|写完|做完|弄完|修好|搞定|交了|发了|跑通|删了|换成)/u,
	/(?:今天|昨天|前天|上午|下午|晚上|刚刚|刚才|昨晚)[^，。！？]{0,12}(?:做完|写完|改完|弄完|修好|搞定|弄明白|上线|提交|部署|交了|签了|跑通|发出去|回来了|出发了)/u,
	/(?:卡在|搞不定|弄不完|来不及|说好了|定下来了)/u,
	/\bI (?:finished|started|built|shipped|fixed|wrote|moved|quit|bought|booked|met|joined)\b/iu
];
/*
* 明确带值的陈述句。
*
* 上面几组认的都是「谁做了什么」——人的经历、计划、要求。这一组认的是
* 「什么是什么」——对象的属性、配置、命名。缺了它，规则路径对「依赖名
* 调整为 badger」「超时设成 30 秒」这类句子完全无感，而后者恰恰是几个月
* 后还会被问起的那类信息；在没有模型的机器上，等于这些事从未发生。
*
* 刻意不收「数字 + 单位」这个形状：它在闲聊里太密（「等了 3 分钟」
* 「花了 200 块」），收进来是把噪音写进记忆；而记忆里的噪音比没记更贵，
* 它会在此后每次检索里参与排序。
*/
const FACT_MARKERS = [
	/(?:改|换|调|设|升|降)(?:整|动)?(?:成|为|到)\s*[^，。！？；\s]{1,24}/u,
	/(?:默认值?|上限|下限|阈值|超时|端口|版本号?|依赖|配置项?|路径|地址|表名|字段名)[^，。！？；]{0,12}(?:是|为|改成|改成了|调整为|设成|设为|换成|换成了)/u,
	/(?:叫|名为|命名为|取名为|简称)\s*[^，。！？；\s]{1,24}/u,
	/*
	* The value verbs that are not 「改成」.
	*
	* Measured on a 853-assertion corpus, these four shapes were 44% of every
	* property statement in it and the rubric recognised none of them: 确立为
	* (stating a value for the first time), 转为 (switching), 移到了 (moving,
	* where the attribute is never written down), 被撤销 (withdrawing a value),
	* and 出现两种并存的取值 (two live values at once). A sentence the rubric
	* does not recognise is not a sentence ranked low — it is a sentence with no
	* row, and no query can reach it.
	*
	* Kept as narrow as the shapes allow: each one needs a value or a value
	* verb, never just the word alone.
	*/
	/(?:首次|此后|随后|再次|正式)?确立为\s*[^，。！？；\s]{1,24}/u,
	/(?:转|移|挪)(?:为|到|至)\s*[^，。！？；\s]{1,24}/u,
	/[^，。！？；]{2,12}被撤销/u,
	/出现两种并存的取值/u
];
/** Things the user said, scheduled or asked to be reminded of. */
const TEMPORAL_MARKERS = [
	/(?:明天|后天|下周|下个月|三天后|以后|打算|计划|准备)/u,
	/\b(?:next week|tomorrow)\b/iu
];
const REMINDER_MARKERS = [
	/(?:记住|记一下|别忘了|提醒我)/u,
	/\bremember\b/iu
];
/**
* Whether a sentence deserves a row on the model-free path.
*
* Kept in one place so that widening the rubric is a visible edit: the old
* version was a single 240-character `if` inside `extractWithRules`, where a
* missing category read as a regex detail and never as a decision.
* @param text - one sentence of user speech.
* @returns true if any group recognises it.
*/
function looksWorthKeeping(text: string) {
	if (looksPreference(text) || looksInstructional(text)) return true;
	return [...PROFILE_MARKERS, ...EXPERIENCE_MARKERS, ...FACT_MARKERS, ...TEMPORAL_MARKERS, ...REMINDER_MARKERS].some((pattern) => pattern.test(text));
}
/** Normalize a tag list to the lowercase, deduplicated, space-joined form stored in `tags`. */
function normalizeTags(tags: string[]) {
	const seen = /* @__PURE__ */ new Set();
	for (const tag of tags) {
		const normalized = tag.trim().toLowerCase().replaceAll(/\s+/gu, "-");
		if (normalized.length > 0) seen.add(normalized);
	}
	return [...seen].join(" ");
}
/** Split text into sentence-ish units without breaking on decimals or abbreviations. */
function sentences(text: string) {
	const parts = squeeze(text).split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+(?=[A-Z一-鿿])/u).map((part) => part.trim()).filter((part) => part.length > 0);
	return parts.length > 0 ? parts : [text];
}

