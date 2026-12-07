/** 一次模型调用的最小契约：consolidate 的调用点只消费 text；host 桥的实现还返回
 *  provider/model 用于记账，多出的键对消费方不可见。signal 可选——host 桥对
 *  `request.signal === void 0` 有专门分支。 */
interface LlmRequest {
	system: string;
	prompt: string;
	provider?: string;
	model?: string;
	maxTokens: number;
	signal?: AbortSignal;
}
interface LlmReply {
	text: string;
}
type LlmFn = (request: LlmRequest) => Promise<LlmReply>;
/** `HookIndex.body` 与 arc02 的 `arc02Body` 共用的取回信封（跨模块单一来源，#047）：
 *  前者产 tail/doc/event/turn/preference/fact 六种 kind，后者产 archive；
 *  summary 只在 event 分支出现。 */
type BodyEnvelope =
	| { ok: false; reason: string }
	| { ok: true; label: string; kind: "tail" | "doc" | "event" | "turn" | "preference" | "fact" | "archive"; text: string; chars: number; at: number | null; summary?: string };
/** 截止时间是一个区间，precision 表示两端的可信度。kind 与 precision 的权威来源是各构造点：
 *  time.ts 的 resolveDue 产出 absolute/relative × day/week/month/fuzzy；render.ts 的节日、
 *  农历、节气路径（quotesOnDay 专用）产出 kind:"festival" 与 precision:"window"。
 *  lib/index.d.ts 的联合不含这两值（冻结不改，分歧已挂账）；规则表 find() 的四种命中记录
 *  （lunar-literal / festival-before / solar-term / festival-day）是中间产物不是窗口，
 *  刻意不在本联合内——运行时由 store 的 due.kind !== "festival" 区分二者。 */
type DueWindow = {
	kind: "absolute" | "relative" | "festival";
	from: number;
	to: number;
	precision: "day" | "week" | "month" | "fuzzy" | "window";
	phrase: string;
};
/** `E37` / `F12` / `D3` / `P3` / `L120-123` / `T` 解出的引用。`T` 是未整合的尾部轮，
 *  只有 id；其余都是单行引用或 `L` 的区间引用，带 `to`。d.ts 的 Ref 缺 "turn" 与 `to`
 *  （冻结不改，分歧已挂账）。 */
type RefKind = "event" | "fact" | "doc" | "preference" | "turn";
type Ref =
	| { kind: "tail"; id: number }
	| { kind: RefKind; id: number; to: number };
/** 库内词汇的权威来源是 db.ts 的 CHECK 约束与 domain.ts 的 LEXICON，不是变量名。
 *  同名但取值不同的列（四处 status）各自命名，不合并成一个「状态」类型。 */
type IdentityRole = "master" | "friend" | "visitor";
type IdentityStatus = "active" | "pending_review" | "rejected" | "merged";
type L0Role = "user" | "assistant";
type FactKind = "fact" | "preference" | "instruction" | "plan" | "relationship";
type FactTtl = "none" | "absolute" | "relative";
type FactStatus = "active" | "superseded" | "disputed" | "pending_delete";
type EventStatus = "active" | "archived";
type EdgeType = "SUPERSEDES" | "CONTRADICTS" | "CORROBORATES";
type PersonaEditableBy = "master" | "ai" | "both" | "none";
type ClaimStatus = "pending" | "approved" | "rejected";
type JobStatus = "pending" | "running" | "done" | "dead";
/** detectDomain 无命中时回落 "other"，而 LEXICON 没有这个键。 */
type Domain = keyof typeof LEXICON | "other";
/** segment.ts 内产出的七个理由字面量；dynamicBound 的 reason 是模板串，不在此列。 */
type SegmentReason = "start" | "hard-gap" | "hard-topic" | "soft-emotion" | "absolute" | "secondary-topic" | "secondary-emotion";
/** Resolved defaults, mirroring the decision table; every field is overridable from the plugin config. */
function defaultEngineConfig() {
	return {
		locale: "zh" as const,
		/*
		* Raw event archive (v11). Separate from `capture`: that one only says
		* "don't write L0", and turning it off is not a request to throw the
		* original events away. On by default — the point of this layer is that
		* the default install can replay what happened.
		*/
		archive: {
			enabled: true,
			maxEventChars: 0
		},
		/*
		* Context compaction (ARC-02). On by default, and that is safe: the
		* backend only mounts when the `compaction` slot is *empty*. In a stock
		* profile `compaction-basic` holds it, so nothing changes until an
		* operator disables basic on purpose. `minNodes: 4` keeps one exchange
		* from being replaced by a pointer that costs the same tokens.
		*/
		arc02: {
			enabled: true,
			takeOver: true,
			minNodes: 4,
			maxNodes: 120
		},
		decay: {
			d: 1,
			sInitial: 30,
			sMaxMultiplier: 50,
			floor: .02,
			retrievalBoost: .25,
			expiryHalfLifeDays: 45
		},
		emotion: {
			l1Weight: .5,
			subjectiveWeight: 1,
			boost: .18
		},
		retrieval: {
			budgetTokens: 2e3,
			hardCapTokens: 3e3,
			subjectiveShare: .25,
			maxItems: 20,
			/**
			* How many of the most recent standing preferences ride along on every
			* turn regardless of the query. Zero restores the old query-only behaviour.
			*/
			residentPreferences: 3,
			/**
			* Plans offered on every turn. They do not compete with facts on
			* similarity: a plan the user stated is exactly the thing they will
			* not re-ask about, so lexical recall never brings it back.
			*/
			maxPlans: 3,
			/**
			* Days between two asks about the same overdue plan.
			*
			* The first ask is immediate — a plan is news the moment its date goes
			* by. After that the interval is this, because asking every turn turns
			* a plan zone into a reminder the user learns to skim, and asking once
			* makes silence permanent. Zero or below restores ask-once.
			*/
			planNudgeDays: 2,
			/**
			* The share of the subjective budget the diary keeps for itself, so a
			* long impression cannot crowd it out entirely.
			*/
			diaryShare: .4,
			layerPenalty: {
				fact: 0,
				event: .04,
				subjective: .02,
				l0: .15
			},
			conflictPenalty: .85,
			minScore: .05,
			/**
			* Facts below this confidence that were not written by hand are tagged
			* "unconfirmed" in the memory block.
			*/
			unconfirmedBelow: .6,
			/**
			* Strict match is an implicit AND over every CJK bigram of the sentence:
			* 「记得我不吃香菜吗」 is seven bigrams, and missing one returns nothing.
			* When the strict pass yields fewer than `relaxBelow` facts, a second
			* OR pass runs; its hits are multiplied by `relaxPenalty` so they can
			* never outrank a strict hit, and are dropped when they share less than
			* `relaxMinOverlap` of the query's bigrams (a single common bigram is
			* not a memory).
			*/
			relaxMatch: true,
			relaxBelow: 3,
			relaxPenalty: .55,
			relaxMinOverlap: .25,
			/**
			* 旁路的第三条：共享的内容词达到几个就放行，不管比例。
			*
			* `relaxMinOverlap` 的分母是整句问句（§70.4：七道题的共享比例中位
			* 0.125，离 0.25 差一倍，去掉框词只救回一题）。长问句因此永远过不了，
			* 而它共享的可能是「象棋」「送过去」「周一」这种一个词就够定位的实词。
			*
			* 0 关闭。做它不是为了把闸门放开，是把「共享几个实词」这条判据从
			* 「除以问句长度」里独立出来——`overlapHit` 已经在规矩句上这么做了，
			* 这里只把同一判据给普通事实和事件行。
			*
			* 默认 3，不是 0：三份逐题读数都是「只升不降」（714 卷搜索 463→478、
			* 62 题五个主读数逐位不动且排位一个不变、2.1 开发集 111→120 且 +9/−0）。
			* 判据是「变坏的题必须为 0」而不是净值为正——这条改动只该多加东西。
			* 2 和 4 没扫：2 会让 79 道未命中题 100% 都进候选，全靠追加顺序决定
			* 谁抢到空位；4 只覆盖 40.5%。3 是 81% 与每题 3–7 条指针预算的折中。
			*/
			solidOverlap: 3,
			/**
			* 话题链追加几条「最近在谈这件事」的原话（§77，设 0 关闭）。
			*
			* 只在问句在问「后来/最后/进行到哪」时启动，追加在检索列表末尾。3 是量出来
			* 的饱和点：M01 触发题上「最近三条」21/39、「最近五条」还是 21；M02 上
			* 11 对 12。再多只是多占行。
			*/
			topicTail: 3,
			/**
			* 话题链的入口判据：`always` 每次检索都跑，`intent` 只在问句问
			* 「后来/最后/进行到哪」时跑（§77.6 之前的形态）。
			*
			* 0.2.58 换成 `always`（§79）：714 上搜索 +39/−0、工具面 +5/−0，62 题五个
			* 主读数逐位不动，2.1 上锚点 +7/−1（那一条变差是 `limit = 10` 顶掉了尾巴，
			* 不是判据错）。代价是每题平均多 66（714）/ 100（2.1）个字符。
			*/
			topicTrigger: "always" as const,
			/**
			* 旁路行能不能撑破 `limit`（§79）。
			*
			* 关着的时候追加行要占「第 N 条」的位置，满了就把原来的最后一条顶掉——
			* 这在本项目一直叫「只追加不插队」，其实只对**顺序**成立，对**容量**不成立。
			* 打开后最多多出 `topicTail` 条尾巴，用来分辨这两种代价。
			*/
			tailBeyond: false,
			/**
			* 旁路行在 `limit` 之外**额外**留几个位置（§124，0 关闭）。
			*
			* `tailBeyond` 是开关，这里是一个数。差别在于「撑破多少」：
			* `tailBeyond` 把关着时的 0 直接换成「全部追加」，M02 上量到每题多
			* 8 条（引用条数中位 10 → 18）、记忆文本 +19.6%，换 +18/−0 题。
			* 那条曲线太贵，所以把它拆成一个可以停在中间的旋钮。
			*
			* 留位的理由不是「分低一点」，是这些行过的是**另一门**判据：
			* `solidHit` 要求共享三个实词，`rareTokenHit` 要求共享一个
			* `DF <= rareLimit` 的实词（M02 是 42，全库 10826 行的 0.39%）。
			* 这两门给出的是「这一行和问句撞上了同一个专名」，不是
			* 「覆盖率差一点」——后者被闸门挡住是对的（§124.2 的 C 桶）。
			*
			* 阈值来历：M02 全量 392 题上扫过 1/2/3/8（§124.5）。**四档按 C 折成分
			* 全是负的**，所以默认 0——这个旋钮留着是为了「成本口径变了」时不必
			* 重新实现，不是为了打开它。
			*/
			tailReserve: 0,
			/**
			* 追加档只收**稀有词命中**的行（§125，默认关）。
			*
			* `tailReserve` 的问题不在「多给几个位置」，在这几个位置里混着两种行：
			* 过了 `solidHit`（共享三个实词，可能是泛词）的和过了 `rareTokenHit`
			* （撞上一个专名）的。`§124.5` 量到 `tailReserve=1` 在 M02 是 +6/−0，
			* 在 M01 是 **0/−0 却贵 2.9%** —— M01 上花的字符一条题没换到，因为
			* 那个位置被 `solidHit` 的行占走了。把追加档按判据分品种，就是让贵的那
			* 一条只在确实换了覆盖时才付钱。
			*/
			tailRareOnly: false,
			/**
			* 稀有词命中的行**直接进正式席位**，而不是追加档（§124，默认关）。
			*
			* 与 `tailReserve` 是两条正交的路：那一条是「多给几个位置」，
			* 这一条是「不给新位置，让它按放宽档的分去抢现有的位置」。
			*
			* 为什么单拎 `rareTokenHit` 出来：§79.3 量到「旁路行参与排序是
			* +13/−5」，但那次量的是 `solidHit`（共享三个泛实词）——那种行确实
			* 弱，抢位就挤掉真答案。稀有词命中不是同一种东西：它撞上的是一个
			* `DF <= rareLimit` 的词（M02 是 42 / 10826 行 = 0.39%），等于一个
			* 专名。两者的精度差了一档，从没分开量过。量完是**零和**（M02 6 好 6 坏、
			* M01 4 好 5 坏，§124.6），但记忆文本少 3%——按 S 折算 +0.13/+0.17 分，
			* 覆盖率那一项打平。所以默认关：它换的是 token，不是覆盖。
			*/
			rareInHits: false,
			/**
			* The slot channel: how many (subject, attr) facts may ride in the
			* memory block, and how similar they are treated as being.
			*
			* The count is a cap on a *chain*, not on a list of guesses. A value
			* that changed sixty times cannot be listed sixty times inside one
			* block, so the newest win and the oldest fall off — the block is for
			* what must come to mind, and 「现在是多少」 is what people ask.
			* `memory_search` is not capped by this: it takes the caller's limit,
			* because asking for fifty entries is asking for the chain.
			*
			* The similarity is high because the match is structural rather than
			* statistical: the query named the entity and the attribute, and the
			* row is that exact pair. It still stays below 1 so a strict lexical
			* hit on the same question is not displaced by a sibling in the chain.
			* Zero turns the channel off.
			*/
			slotMax: 12,
			slotSimilarity: .85,
			/**
			* Print the tone an event was spoken in, when it was not neutral.
			* Q64: this is the whole feature — the tone rides along with the line
			* instead of a separate injection channel (see design.md §13).
			*/
			toneHint: true,
			/**
			* Lead a fact hit with the verbatim sentence it was extracted from.
			*
			* The quote is written by the extractor and checked against the
			* source turn (`quoteMatches`), so a hit can carry evidence instead
			* of only the normalised summary. A summary drops who said it and
			* under what condition — exactly the two things a question about a
			* past exchange asks for — and the model then answers from the
			* summary as if it were the record.
			*
			* Both strings are printed, never one instead of the other: the
			* quote is evidence, the summary is the index entry, and a question
			* phrased in words the source never used still needs the summary.
			* Unverified quotes are dropped here — they are a signal for the
			* health report, not something to put in front of the model.
			*/
			quoteInSearch: true,
			/**
			* 事件行也带一句原话，最多这么多个字（§125，0 关闭）。
			*
			* 事实行早就有这个待遇（`quoteInSearch`）：`「原话」｜摘要`，原话在前。
			* 事件行没有——`events` 表里根本没存 quote，只有 `l0_from/l0_to`。于是
			* 同一个提示词里两种行的含金量差一档：事实行能回答「谁在什么条件下说的」，
			* 事件行只剩一句第三人称改写。
			*
			* 量到的差距（`probe-body-input.py`）：M02 的摘要只覆盖原话二元组的
			* **21.4%**（M01 是 37.8%）。也就是说 M02 的事件行给模型看的，是一句
			* 把原话的字洗掉了的转述——而检索、闸门、覆盖率全部按「那一轮在不在」
			* 记账，看不见这件事（§125.1）。
			*
			* 与 `events.body`（§123）不是一件事：那一版把原文**塞进 FTS 索引**，
			* 于是排序和闸门全被推动（M01 稳定掉 3 题）；这一版只在**渲染**时补一句
			* 原话，`eventText` 不动，索引不动，`containment` / `solidHit` /
			* `rareTokenHit` 读到的还是摘要，所以它买不到新行，只能让已经在列表里的
			* 行变得能读。这也是它便宜的原因。
			*/
			eventQuote: 0,
			/**
			* Search the raw turns too, and hand back a pointer to the exchange.
			*
			* Everything else in this file searches what the extractor *made of*
			* a turn: a fact, an episode. That layer is lossy by construction —
			* under the rule path it is a handful of fragments per hundred turns —
			* so anything the extractor missed could not be reached by any tool,
			* even though the sentence was still sitting in `l0`. Measured on
			* chat-memory-bench (P01, 268 turns, 10 questions with a known
			* evidence turn): `memory_search` located the evidence turn for 5 of
			* them; ranking the raw turns located 9 at rank 1. The gap is not
			* ranking quality, it is that the channel did not exist.
			*
			* The hit is a pointer plus a preview, not the full exchange, so the
			* line stays cheap and the model reads the whole thing only when it
			* matters. It runs only when the item pass came back thin, and never
			* on a cross-identity query — raw turns are the one thing the cross
			* read is documented not to reach.
			*/
			rawSearch: true,
			/**
			* How many raw-turn hits one search may add. Two is enough to cover
			* "the question names one exchange" and small enough that a search
			* that already found facts does not turn into a transcript dump.
			*/
			rawHits: 2,
			/**
			* How much of the matched turn to show before the pointer. The point
			* of the line is to let the model decide whether to pull it; a preview
			* longer than this is paying for text the model may not need.
			*/
			rawPreview: 60,
			/**
			* 事件行索引里带多少字原话（§126，默认 0 = 不带）。
			*
			* `summary` 是抽取器的第三人称改写，字面被洗掉：M02 上摘要与原话的
			* 二元组覆盖 21.4%，M01 37.8%。于是问句的字面命中不到承载证据的行——
			* 它不是排在后面，是压根没进候选池（§125.1：67.8% 的题证据行缺席）。
			*
			* 这一列只给 `events_fts` 的第 4 列用，渲染仍是 `summary`：补的是
			* 「能不能被字面找到」，不是「提示词里多写几行」。所以它不花提示词的
			* 字符，只花索引的存储。
			*
			* **默认关**（连同下面三个一起，`0 / 0 / 0` 就是「这一版不存在」）。
			* 推荐打开的组合是 `eventBody: 300` + `eventBodyWeight: 1` +
			* `eventBodyMinGain: 150` + `eventBodyPenalty: 1`。
			*
			* 关掉的理由：它与 714 是严格零和——打开时 M02 满覆盖 +0.9 pt
			* （22.0% → 22.9%，净 +6 题 / 323），714 的 `P20-CASE-020` 两个 fact
			* 从前 10 全覆盖掉到 55.1%（并集 −2 / 714）。同一个机制在两边方向
			* 相反，原因只有一个——列表只有十个位置。曲线见 §126.2–126.6。
			*/
			eventBody: 0,
			/**
			* 原话列的 bm25 权重（默认 0 = 不计分）。
			*
			* 0 不是「没有这一列」：`|D|` 与 `avgdl` 是整行算的，空列贡献 0 个
			* token，所以这一列全空时与三列版的分数逐位相同（§123.5 那个坑的
			* 反面：这次不是靠权重 0，是靠**列是空的**）。
			*/
			eventBodyWeight: 0,
			/**
			* 摘要已经保留了多少原话字面时，不再补 body（默认 1 = 一律补）。
			*
			* 两套题库的摘要风格差 2.7 倍：M02 是模型改写的第三人称（二元组覆盖
			* 中位 0.23），M01 基本照抄原话（0.62）。给 M01 补 body 等于往索引里
			* 塞一份重复内容——行变长、`|D|` 变大、边缘行被挤掉（实测权重 1.0 时
			* M01 掉 1 题）。这条阈值把「补」限定在压缩真的洗掉字面的那些行上。
			*/
			eventBodyMaxCover: 1,
			/**
			* 原话比摘要至少多这么多字才补（默认 0 = 不限）。
			*
			* 这一条是 §126.3 的分离器：规则路径把原话的**首句**当摘要，所以
			* 「摘要 / 原话」这个比值量不出差别（两套都贴着 1），量得出差别的是
			* **补进去多少字**——M01 的事件原话中位 31 字、增量中位 21 字，M02 是
			* 300 字、增量 246 字。阈值 150 时 M01 只有 0.9% 的事件会补，M02 是
			* 71.5%。
			*
			* 它同时是这一版唯一让 M01 零位移的形态：给 31 字的行再补 31 字，
			* 只让行变长、`|D|` 变大、边缘行被挤下去（实测权重 1.0 时 M01 掉 1 题，
			* 掉的是 `M01-G149/f` 的 `#E3825`：第 10 名滑到第 11）。
			*/
			eventBodyMinGain: 0,
			/**
			* 只靠原话列命中的行，分数乘这个系数（默认 0.4 = 压到最末）。
			*
			* 实测这一格是**阶跃**，不是旋钮：0.4 与 0.7 下 bodyOnly 行全部落在
			* 第 10 名之外（两套读数逐位相同），1.0 下全部参与竞争。因为正文席位
			* 满员时只有「进」和「不进」两种结果，中间没有可调的位置（§126.6）。
			*/
			eventBodyPenalty: 0.4,
			/**
			* 「这个点正在生效的规矩」这一路开关。
			*
			* 有些规矩本身就是按钟点给的：「下午三点后就不喝了」「22 点到 6 点叫小夏」
			* 「工作日不吃辣」。问句从来不带这些字——用户不会说「三点后」这件事，他
			* 只说「这会儿想喝点提神的，咖啡合适吗」。于是这一行与问句的二元组交集
			* 是空的，任何按字面排序的通道都够不着它，而它恰恰是这道题唯一的答案。
			*
			* 所以它不是召回，是**判断**：把带钟点的规矩解出来，用 `now` 比一次，
			* 命中才追加一行「现在几点、已经过了哪条线」。一行而已，且有位置才追加，
			* 不占任何已有指针的名额。
			*/
			clockRules: true,
			/** 一次最多追加几条钟点规矩。一条就够答一道题，两条是给「上班时段 + 忌口」并存的说话方式留的。 */
			clockMax: 2,
			/**
			* 「今天到期」这一路：按日子找，端原话。
			*
			* 2.2 的 X4 是官方单列的一项诊断：问句「到单位了，先去泡杯茶」，该想起来
			* 的是「科目二下周二考」（说于周六）。两句零共享，共享的是**今天就是那个
			* 下周二**——这是 valid time 问题，字面通道再准也够不着。
			*
			* 第一版（§99）扫 `facts`，76 题 **0 好 0 坏**：X4 的证据几乎都是原话，而
			* 派生层对「打算月底那天下班去交电费」这种句子有损，闲聊反倒写成了待办。
			* 第二版改成扫 `l0`、以**原话指针**返回（和 §62 界线同一出口）。判据在
			* `Store.quotesOnDay`：分句取最晚、只要单个日子、指的那天必须晚于说的那天。
			*
			* 默认**打开**（§100.11 三套读数：714 块 132→135、+3/−0，并 690 不变，
			* 块 token 中位 +2.5；62 题逐位不变；2.2 自然榜 X4 1/13→9/13，+8/−0，
			* token +2.7% 而成本项仍在封顶内）。关掉它，`memory_search` 的行为与
			* 前一版逐字相同（开关短路在入口），所以这仍是一条可随时回退的通道。
			*/
			dueToday: true,
			/** 一次最多追加几条到期行。两条是给「今天要交费 + 今天该问一句」这种重叠的日子留的。 */
			dueTodayMax: 2,
			/**
			* 「今天到期」认不认**节日与农历**（「腊月初八」「春节前三天」）。
			*
			* 与 `dueToday` 分开是因为它单独出过一回净负：714 上有一批题的语料里
			* 提过节日，多出来的到期行吃掉了块的预算，把原本答得上的那行挤掉了
			* （块 135 → 132，三题全变差，检索结果逐字未变）。留着这个开关，
			* 那批题能单独对照，也不必为了赶一期把整条通道关掉。
			*/
			dueTodayFestive: true,
			/**
			* 「共享一个稀有实词的行，进追加档」这条旁路。
			*
			* 见 `rareTokenHit`：专名（周哥、试读会、翠苑路）是这类题唯一的锚点，
			* 而按问句比例算它永远过不了闸门。命中只追加，不占已有名额。
			*/
			rareTail: true,
			/**
			* 「计划 → 结局」这一路开关（见 `planOutcomeOf`）。
			*
			* 问「那件事后来办成了吗」时，锚点取过期未收尾的计划行，而不是问句的
			* 词——这类问句的动词（搬家、改口、办成）在原话里根本不出现。
			*/
			planOutcome: true
		},
		consolidation: {
			triggerTokens: 2e4,
			idleMinutes: 5,
			maxRunSeconds: 180,
			itemTimeoutSeconds: 30,
			retries: 2,
			dlqItems: 20,
			dlqDays: 7,
			coldStartFacts: 50,
			diaryPerDay: 3,
			narrativeEvidence: 12,
			sampleK: 20,
			sampleM: 100,
			dailyLlmCalls: 200,
			/**
			* How many retrieval aliases the model may hang on one fact — the
			* words the user might search it by next time. Zero turns the
			* feature off and leaves the old prompt untouched.
			*/
			aliasCount: 3,
			/**
			* How many episodes one model call may carry, as JSON Lines.
			*
			* Eight, not twenty. External evidence brackets it: theneuralbase
			* recommends 5–10 per call and warns that 50+ makes token use
			* unpredictable; Pipal et al. (8 models, b = 1..1000) saw six of
			* eight lose under 2 points at b = 100, while two reasoning models
			* lost 27–36 points at b ≥ 250 and emitted unparseable output.
			*
			* What makes it worth doing at all is the prompt-side cost: the
			* rules block is 2,171 characters and is written once per call
			* instead of once per episode.
			*
			* `1` turns batching off and restores the per-episode prompt
			* byte for byte — the shape the benchmark suites are pinned to.
			*/
			batchSize: 8
		},
		segmentation: {
			gapMinutes: 30,
			hardTopicJaccard: .12,
			softSalience: .7,
			softDelta: .25,
			microTopicJaccard: .3,
			microSalience: .55,
			minSecondary: 5
		},
		roles: {
			visitorPurgeHours: 48,
			pendingDeleteDays: 7,
			/**
			* Reserved. Nothing reads it: promotion is the master's `approve` call,
			* never a visit counter, because who gets a friend's read access is not a
			* threshold. Kept in the schema so an existing deployment does not fail
			* validation; do not promise it in user-facing text.
			*/
			promotionVisits: 3,
			demotionDays: 5
		},
		backup: {
			enabled: true,
			keep: 7,
			everyHours: 24,
			dir: ""
		},
		privacy: {
			masterCrossIdentity: true,
			crossIdentityRaw: false
		}
	};
}
/** The stable identity id of the owner. */
const MASTER_ID = "master";

