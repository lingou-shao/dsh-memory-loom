import type { ParameterSchemaSpec, ToolRunContext } from "@deepseek-ai/dsh-tools";
const KIND_CHOICES = [
	"fact",
	"preference",
	"instruction",
	"plan",
	"relationship"
];
const PERSONA_ACTIONS = [
	"view",
	"update",
	"lock",
	"unlock"
];
const IDENTITY_ACTIONS = [
	"show",
	"list",
	"claim",
	"approve",
	"reject",
	"erase",
	"export"
];
function sessionOf(exec: ToolRunContext): string {
	const agent = exec.agent;
	if (agent === void 0) throw new Error("memory-loom: this tool needs an agent session");
	return String(agent.id);
}
function actorOf(deps, exec) {
	const sessionId = sessionOf(exec);
	return {
		sessionId,
		actor: deps.engine.identityOf(sessionId)
	};
}
function requireMaster(actor) {
	if (actor.role !== "master") throw new Error("memory-loom: 只有主人可以做这个操作");
}
function dateOf(deps, sessionId, at) {
	return dayKey(at, deps.engine.timezoneOf(sessionId));
}
/**
* Rewrite the tool names inside a parameter spec's descriptions.
* @param parameters - the tool's parameter map.
* @param prefix - the configured prefix.
* @returns a copy with renamed descriptions.
*/
function renameParameters(parameters: ParameterSchemaSpec, prefix: string) {
	if (prefix === DEFAULT_TOOL_PREFIX) return parameters;
	const out: ParameterSchemaSpec = {};
	for (const [key, spec] of Object.entries(parameters)) out[key] = typeof spec.description === "string" ? {
		...spec,
		description: renameToolNames(spec.description, prefix)
	} : spec;
	return out;
}
/**
* One text-returning tool. Everything the model reads about a tool passes
* through here — its name, its description, its parameter docs, and its return
* value — so this is the single place a renamed prefix has to be applied.
* @param options - name, description, parameters, run, and optional prefix.
* @returns a ready tool definition.
*/
function textTool(options) {
	const prefix = options.prefix ?? DEFAULT_TOOL_PREFIX;
	const rename = (text) => renameToolNames(text, prefix);
	return defineTool({
		name: rename(options.name),
		description: rename(options.description),
		parameters: renameParameters(options.parameters, prefix),
		output: {
			schema: { type: "string" },
			render: (_args, value) => [{
				type: "text",
				text: value
			}]
		},
		execute: async (args, exec) => rename(String(await options.run(args, exec)))
	});
}
function personaLine(zone) {
	const flags = [zone.locked ? "已锁定" : null, `可编辑: ${zone.editableBy}`].filter((item) => item !== null).join("，");
	return `- ${zone.zone}（${flags}）：${zone.text}`;
}
/**
* Build the sixteen definitions. They are pure factories over the engine; the
* caller registers them on the plugin's context.
* @param deps - engine and config.
* @returns ready tool definitions.
*/
function buildTools(deps) {
	const { engine, config } = deps;
	/**
	* Local factory: every tool inherits the configured prefix, so a deployment
	* that renamed the tools for coexistence does not have to pass it 15 times.
	* The names below stay written as `memory_*` — that is the default spelling
	* and the one the suffixes in TOOL_SUFFIXES are derived from.
	*/
	const tool = (options) => textTool({
		prefix: config.toolPrefix,
		...options
	});
	return [
		tool({
			name: "memory_search",
			description: "在长期记忆里搜索关于当前用户的事实、共同经历与长期规矩（用户要求一直遵守的偏好）。每条结果带一个编号（#E12 共同经历 / #F7 事实 / #P3 长期规矩 / #L120-121 原话），可以直接交给 memory_expand 取回原文。事实和经历是整理过的摘要；标着「原话」的那几行是逐字摘录，编号指向那段对话本身。用户问「我有什么规矩 / 忌口 / 一直要我怎么做」这类问题时用这个工具，不要只凭记忆块里那几行回答。可选的 identity 只能由主人用于查询他人（受隐私开关限制，且不返回对方的长期规矩）。",
			parameters: {
				query: {
					type: "string",
					description: "要搜索的关键词或一句话",
					required: true
				},
				identity: {
					type: "string",
					description: "仅主人可用：目标用户 id"
				},
				limit: {
					type: "integer",
					description: "返回条数，默认 10，最多 50"
				}
			},
			run: (args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				const target = typeof args.identity === "string" && args.identity.trim().length > 0 ? args.identity.trim() : void 0;
				if (target !== void 0 && target !== actor.id) {
					requireMaster(actor);
					if (!config.privacy.masterCrossIdentity) throw new Error("memory-loom: 跨用户查询已在配置中关闭");
				}
				const hits = engine.searchFor({
					sessionId,
					actor,
					query: String(args.query),
					identityId: target,
					limit: args.limit
				});
				if (hits.length === 0) return "没有找到相关记忆。";
				const now = engine.now();
				const timezone = engine.timezoneOf(sessionId);
				const lines = hits.map((hit, index) => {
					const stale = hit.status === "pending_delete" ? "（用户要求忘记，即将删除）" : hit.status === "superseded" ? "（已被更新）" : "";
					/*
					* 收尾过的计划在搜索结果里也要说清楚。块里靠「计划区不含已收尾」
					* 这件事避免误解，搜索结果没有那个分区，只能靠这一句：
					* 「用户打算周五去看房」和「用户打算周五去看房（已取消）」是两件事，
					* 前者会让模型问「那你到底去没去」。
					*/
					const ended = hit.planEnd === null || hit.planEnd === void 0 ? "" : `（${PLAN_ENDINGS[hit.planEnd]?.zh ?? String(hit.planEnd)}）`;
					// `events.id`, `facts.id` and `preferences.id` are independent
					// counters, so a bare number is ambiguous: 1 may be all three of
					// E1, F1 and P1. Prefix it here so the ref can be handed to
					// `memory_expand` — and to `memory_forget`, which routes on the
					// letter — without guessing.
					const ref = hit.kind === "quote" ? hit.ref : `${hit.kind === "event" ? "E" : hit.kind === "preference" ? "P" : "F"}${hit.id}`;
					// Only events carry valence/arousal, so the tone hint is appended
					// there and facts are printed exactly as stored — except for the
					// relative time words, which are annotated with the date they
					// pointed at when the line was written (see `anchorRelativeTime`).
					/*
					* A fact also has the sentence it was read out of. Print that
					* first and the summary after it: evidence before the reading
					* of the evidence. The summary is what a query written in
					* other words still matches; the quote is what a question
					* about who said what, and under which condition, is answered
					* from. Dropping either one loses a whole family of questions.
					*/
					const quote = config.retrieval.quoteInSearch && hit.kind === "fact" && hit.quoteVerified === true ? hit.quote : null;
					/*
					* 事件行补一句原话（§125）。只在**渲染**这一步做：`eventText` 不动，
					* 所以闸门与排序读到的还是摘要，行为与打开前逐字相同，多出来的只有
					* 这一句字。
					*
					* 三个条件缺一不可：开关给了字数、这行有 `l0` 区间、并且这句话不
					* 是摘要里已经逐字带着的那一句——M02 有一批事件的 `title` 本来就是
					* 用户原话，再说一遍纯属重复计费。
					*/
					let eventQuoteText: string | null = null;
					if (config.retrieval.eventQuote > 0 && hit.kind === "event" && Array.isArray(hit.l0) && hit.l0.length === 2) {
						const rows = engine.store.l0ByIds(hit.l0);
						const head = rows.length > 0 ? String(rows[0].text ?? "") : "";
						if (head.length >= 24) eventQuoteText = lostSentence(head, String(hit.text ?? ""), config.retrieval.eventQuote);
					}
					const base = hit.kind === "event" ? withTone(hit.text, hit, engine.config, config.locale) : hit.text;
					/*
					* Anchor the summary, never the quote. 「明天」 written in the
					* summary becomes 「明天（11-05）」 so a fact read months
					* later still says which day it meant; the same word inside
					* a quote has to stay as it was said, or the line is no
					* longer verbatim and the 「逐字」 promise in the tool
					* description is a lie.
					*/
					const anchored = anchorRelativeTime(base, hit.createdAt, timezone, now, config.locale);
					/*
					* A raw-turn hit is already the record, so it is printed as one:
					* quoted, never anchored (rewriting a relative time inside a
					* verbatim line would make the 「逐字」 promise false), and
					* never marked as a summary. The preview is deliberately short —
					* the point of the line is the pointer, and `memory_expand`
					* hands over the whole exchange.
					*/
					const text = hit.kind === "quote" ? `「${base}」` : quote === null ? (eventQuoteText === null ? anchored : `「${eventQuoteText}」｜${anchored}`) : `「${quote}」｜${anchored}`;
					// A preference has no domain (it is a standing rule, not a topic), so
					// the column is dropped rather than printed as "null".
					const domain = typeof hit.domain === "string" && hit.domain.length > 0 ? ` · ${hit.domain}` : "";
					/*
					* Say out loud that the line is an index entry, not the record.
					* Three words stop the model from turning
					* 「按摩椅被同事评价为智商税」 into a first-person claim.
					*
					* The wording deliberately does not repeat the ref: the
					* `(#F12)` already on the line is the pointer, and printing
					* `#F12` twice makes every regex that harvests refs out of a
					* reply count each hit twice. Where to get the verbatim
					* exchange is the tool description's job.
					*
					* Only a line that has no quote needs the warning. A line
					* that already leads with 「原话」 says the same thing by
					* showing it, and printing both makes the line contradict
					* itself: `「…」｜摘要 · 要点，非原话` reads as if the quoted
					* part were the summary. A fact whose quote is missing
					* still gets the mark — `memory_expand` reads the source
					* turns from `source_ids`, not from `evidence`, so the
					* pointer is valid either way and the summary is all the
					* line shows.
					*
					* Gated by the same switch as the quote, because the switch
					* is a rollback gate: with it off the line has to match
					* 0.2.33 character for character, or an A/B cannot tell
					* which of the two changes moved the number.
					*/
					const mark = config.retrieval.quoteInSearch && hit.kind === "fact" && quote === null ? " · 要点，非原话" : "";
					// `quote` says what the line *is*; the other kinds already name
					// the table the row came from. Printing `quote` would name a table
					// the model has no concept of.
					/*
					* 行首那个日期是「他哪天说的」，原话里那个「明天」是「事情哪天发生
					* 的」。两者不同时把它算出来，写在括号里——这是 Zep / Graphiti 双
					* 时间轴里 valid time 对 transaction time 的那一栏。
					*
					* 只写在 `[ ]` 里，不碰引号内的字：引文必须还是逐字的，改一个字符
					* 「原话」这个承诺就假了。相对词原样留着，读者自己也能算出同一个
					* 日子——括号只是把这次减法替他做了，不替他把话改了。
					*
					* 算不出（「上次」「那天」）就不写，和 `anchorRelativeTime` 同一条
					* 规矩：不确定的日子宁可不提。
					*/
					const happenedOn = hit.kind === "quote" ? eventDayKey(hit.text, hit.createdAt, timezone) : null;
					const spokenOn = dayKey(hit.createdAt, timezone);
					const happened = happenedOn !== null && happenedOn !== spokenOn ? ` · 事件 ${happenedOn.slice(5)}` : "";
					const label = (hit.kind === "quote" ? config.locale === "en" ? "verbatim" : "原话" : hit.kind) + happened;
					return `${index + 1}. [${dateOf(deps, sessionId, hit.createdAt)} · ${label}${domain}] ${text}${ended}${stale}  (#${ref})${mark}`;
				});
				return `找到 ${hits.length} 条记忆：\n${lines.join("\n")}`;
			}
		}),
		tool({
			name: "memory_write",
			description: "把一件值得长期记住的事写进记忆。这个入口没有可核验的原话出处，写进去的内容责任主体一律记为「未确认」，不会进入偏好区、也不会被当成用户画像。重复内容会自动合并，与旧事实冲突时旧事实会被标记为已被取代。",
			parameters: {
				text: {
					type: "string",
					description: "要记住的内容，一句话，尽量包含人物、时间、结果",
					required: true
				},
				kind: {
					type: "string",
					enum: KIND_CHOICES,
					description: "记忆类型，默认 fact"
				},
				pinned: {
					type: "boolean",
					description: "置顶（几乎不会被遗忘）"
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "标签"
				},
				aliases: {
					type: "array",
					items: { type: "string" },
					description: "可选：用户下次可能用来找这条记忆的 2-3 个说法（口语、换说法、带具体对象名，每个 ≤6 字）。不要写「工作」「心情」这类泛词"
				}
			},
			run: (args, exec) => {
				const { actor, sessionId } = actorOf(deps, exec);
				const result = engine.writeFact({
					identity: actor,
					sessionId,
					text: String(args.text),
					kind: args.kind,
					pinned: args.pinned,
					tags: Array.isArray(args.tags) ? args.tags : void 0,
					aliases: Array.isArray(args.aliases) ? args.aliases : void 0
				});
				if (!result.created && result.action === "rejected") return `没有记住：${result.reason ?? "内容不合格"}`;
				if (result.action === "merged") return `已合并到既有记忆 #${String(result.id)}。`;
				if (result.action === "preference") return `已记入长期偏好 #${String(result.id)}。`;
				if (result.action === "superseded") return `已记住 #${String(result.id)}，并标记旧记忆为已被取代。`;
				return `已记住 #${String(result.id)}。`;
			}
		}),
		tool({
			name: "memory_forget",
			description: "忘记一条记忆。默认是软删除（可恢复），permanent=true 时立即彻底删除。事实用 id（搜索结果里的 #F7 就写 id=7），长期规矩用 ref（#P3 就写 ref=\"P3\"）——两张表的编号各自从 1 开始，拿规矩的编号去填 id 会删掉一条毫不相干的事实。",
			parameters: {
				id: {
					type: "integer",
					description: "要忘记的事实的编号：搜索结果里 #F7 的 7"
				},
				ref: {
					type: "string",
					description: "带类型字母的编号：长期规矩写 P3（写 F7 等同 id=7）。给了 ref 就不用 id"
				},
				permanent: {
					type: "boolean",
					description: "立即彻底删除，默认 false"
				}
			},
			run: (args, exec) => {
				const { actor } = actorOf(deps, exec);
				/*
				* One handle instead of two. A bare number means a fact (the shape
				* every earlier version of this tool accepted, and what `#F7` still
				* reduces to), anything else is read as a typed ref.
				*
				* `id` is declared as an integer, so the host rejects `id="P3"` before
				* this code runs (it answers "id must be an integer" and the model
				* retries with `ref`) — the `String(args.id)` below is only for hosts
				* that do not validate. `ref="12"` has no such guard, which is why the
				* normalisation happens after the merge rather than inside the `id`
				* branch: that mistake is ours to absorb, and it must land on F12
				* instead of costing a retry.
				*/
				let handle = String(args.ref ?? "").trim();
				if (handle.length === 0 && args.id !== void 0 && args.id !== null) handle = String(args.id).trim();
				if (handle.length === 0) return "没给编号：事实用 id=7，长期规矩用 ref=\"P3\"。";
				if (/^\d+$/u.test(handle)) handle = `F${handle}`;
				const target = parseRef(handle);
				if (target === null) return `编号看不懂：${handle}。事实用 id=7，长期规矩用 ref="P3"。`;
				if (target.kind === "tail" || target.kind === "doc") return `${normalizeRef(target)} 不是一条可以忘记的记忆：T 是还没整理的对话，D 是整理稿。`;
				if (target.kind === "turn") return `${normalizeRef(target)} 是一段原始对话，不是一条记忆：要清掉对话请用 memory_identity 的 erase。`;
				if (target.kind === "event") return `E${String(target.id)} 是一段共同经历，删它会连带动里面的对话和事实。要清掉整段请用 memory_identity 的 erase，或先忘记它关联的事实。`;
				if (target.kind === "preference") {
					const retired = engine.forgetPreference({
						identity: actor,
						id: target.id,
						permanent: args.permanent === true
					});
					if (!retired.forgotten) return `没有忘记 P${String(target.id)}：不存在，或你没有权限。`;
					/*
					* Name the sentence, not just the number. A wrong id is the one
					* failure mode this tool cannot detect on its own — the row exists
					* and the write succeeds — so the reply has to make the mistake
					* visible in the transcript.
					*/
					return args.permanent === true ? `已彻底删除长期规矩 P${String(target.id)}：「${clip(retired.text, 40)}」。` : `长期规矩 P${String(target.id)}「${clip(retired.text, 40)}」已移出，以后不再当作要求（行还在，不进常驻区也不再被搜到）。`;
				}
				const result = engine.forget({
					identity: actor,
					id: target.id,
					permanent: args.permanent
				});
				if (!result.forgotten) return `没有删除 #${String(target.id)}：不存在，或你没有权限。`;
				return args.permanent === true ? `已彻底删除 #${String(target.id)}：「${clip(result.fact.text, 40)}」。` : `已标记删除 #${String(target.id)}「${clip(result.fact.text, 40)}」，${config.roles.pendingDeleteDays} 天后彻底清除。`;
			}
		}),
		tool({
			name: "memory_settle",
			description: "落实一条「时间待确认」：记忆块里某行后面写着「时间待确认」时，先问用户，等用户明确表态后再调用。accept=true 改用新时间，accept=false 保留原来记的时间。不要自己替用户决定。",
			parameters: {
				id: {
					type: "integer",
					description: "那条记忆的编号（块里同一条计划后面写着的 memory_settle(id=…)）",
					required: true
				},
				accept: {
					type: "boolean",
					description: "true = 用新时间；false = 保留原时间",
					required: true
				}
			},
			run: (args, exec) => {
				const { actor } = actorOf(deps, exec);
				const result = engine.settle({
					identity: actor,
					id: Number(args.id),
					accept: args.accept === true
				});
				if (result.settled) return result.accepted === true ? `已把 #${String(args.id)} 的时间改成新时间。` : `#${String(args.id)} 保留原来的时间。`;
				/*
				* 报库里那个结局，不要按「办成 / 没办成」二选一。取消也走这条路，
				* 而对一条取消的计划说「没办成」正是这次要分开的那两件事。
				*/
				if (result.reason === "resolved") return `#${String(args.id)} 已经有结果了（${PLAN_ENDINGS[result.outcome]?.said ?? String(result.outcome)}），不用再确认时间；要重新做就记成一条新计划。`;
				if (result.reason === "unattributed") return `#${String(args.id)} 的责任主体没有确认（${result.promisor ?? "unknown"}），不改它的时间——没法确认这个期限是他自己定的，还是你替他定的。可以先用 memory_search 找到他的原话，确认后再调。`;
				if (result.reason === "none") return `#${String(args.id)} 没有待确认的时间。`;
				if (result.reason === "denied") return `没有权限修改 #${String(args.id)}。`;
				return `没有找到 #${String(args.id)}。`;
			}
		}),
		tool({
			name: "memory_resolve",
			description: "给一条计划收尾。用户说出结果就调，不用等日期。outcome 三选一：done = 办成了（去了、交了、弄完了）；missed = 到日子没办成（没去、没弄完）；cancelled = 不做了（不去了、算了、取消了）—— 取消是他的决定，不是失败，别记成 missed。两种时机：①记忆块里某行写着「后来成了吗」——先问用户，等他明确回答；②用户自己提到结果，哪怕日期还没到，也当场收尾，不必等到期。三种结果都会写一条新事实，计划原文不动，收尾后它不再出现在计划区。只是改了个日子（「改到下周了」）不是结果，不要调它。不要替他回答，也不要因为没提到就默认办成；只收他自己说出结果的事。",
			parameters: {
				id: {
					type: "integer",
					description: "计划编号（块里那行写着的 memory_resolve(id=…)）",
					required: true
				},
				outcome: {
					type: "string",
					enum: ["done", "missed", "cancelled"],
					description: "结局：done = 办成了；missed = 没办成；cancelled = 他不做了",
					required: true
				},
				note: {
					type: "string",
					description: "可选：用户原话里的补充，比如「那套没看上」「改天再说」"
				}
			},
			run: (args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				const result = engine.resolve({
					identity: actor,
					sessionId,
					id: Number(args.id),
					outcome: args.outcome,
					note: typeof args.note === "string" ? args.note : void 0
				});
				if (result.resolved) return `已记下：#${String(args.id)} ${PLAN_ENDINGS[result.outcome].said}（新事实 #${String(result.factId)}）。`;
				if (result.reason === "not-plan") return `#${String(args.id)} 不是计划，不用这样收尾。`;
				if (result.reason === "unattributed") return `#${String(args.id)} 的责任主体没有确认（${result.promisor ?? "unknown"}），不能收尾——这条计划没有可信证据证明是他自己说的。先问他本人，得到明确回答后再调；不要替他答。`;
				if (result.reason === "bad-outcome") return `结局只能是 done、missed、cancelled 之一；「改到下周了」不是结局，那是改期。`;
				if (result.reason === "already") return `#${String(args.id)} 之前已经收过尾了（${PLAN_ENDINGS[result.outcome]?.said ?? String(result.outcome)}）。`;
				if (result.reason === "denied") return `没有权限修改 #${String(args.id)}。`;
				return `没有找到 #${String(args.id)}。`;
			}
		}),
		tool({
			name: "memory_profile",
			description: "查看当前记忆概览：人设卡、自我叙述、对这个人的印象和各类记忆数量。",
			parameters: {},
			run: (_args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				const data = engine.profile(actor.id);
				const rows = [
					`用户：${data.name}（${data.role}）`,
					`事实 ${data.facts} 条 · 事件 ${data.events} 段 · 日记 ${data.diary} 篇`,
					"",
					data.persona.length > 0 ? data.persona : "（人设卡为空）"
				];
				if (data.narrative !== null) rows.push("", `【自我叙述】\n${clip(data.narrative, 600)}`);
				if (data.impression !== null) rows.push("", `【我对你的印象】\n${clip(data.impression, 400)}`);
				const mirror = engine.diaryMirror;
				if (mirror.root !== null) rows.push("", `日记目录：${mirror.root}（每天一个 .md，可直接用文件管理器打开）`);
				rows.push("", `（时区 ${engine.timezoneOf(sessionId) ?? "本机"}，今天 ${formatDateTime(engine.now(), engine.timezoneOf(sessionId))}）`);
				return rows.join("\n");
			}
		}),
		tool({
			name: "memory_persona",
			description: "查看或修改人设卡。只有主人可以修改；锁定区需要 confirm=true 才能改。",
			parameters: {
				action: {
					type: "string",
					enum: PERSONA_ACTIONS,
					description: "view（默认）/ update / lock / unlock",
					required: true
				},
				zone: {
					type: "string",
					description: "分区名：identity / voice / values / boundaries / relationship，update 时必填"
				},
				text: {
					type: "string",
					description: "update 时的新内容"
				},
				confirm: {
					type: "boolean",
					description: "修改或解锁锁定区时的二次确认"
				},
				overlay: {
					type: "boolean",
					description: "只对当前用户生效的覆写，而不是全局面板"
				}
			},
			run: (args, exec) => {
				const { actor } = actorOf(deps, exec);
				const action = args.action ?? "view";
				if (action === "view") {
					const zones = engine.store.personaZones();
					if (zones.length === 0) return "人设卡为空。";
					return `人设卡：\n${zones.map(personaLine).join("\n")}`;
				}
				requireMaster(actor);
				const zone = typeof args.zone === "string" ? args.zone.trim() : "";
				if (zone.length === 0) throw new Error("memory-loom: 需要指定 zone");
				if (action === "lock" || action === "unlock") {
					const result$1 = engine.lockPersona(zone, action === "lock", args.confirm === true);
					return result$1.ok ? `已${action === "lock" ? "锁定" : "解锁"} ${zone}。` : `没有修改：${result$1.reason ?? "未知原因"}`;
				}
				const text = typeof args.text === "string" ? args.text : "";
				if (text.trim().length === 0) throw new Error("memory-loom: update 需要 text");
				const result = engine.writePersona({
					zone,
					text,
					source: "master",
					identityId: actor.id,
					overlay: args.overlay === true,
					confirmUnlock: args.confirm === true
				});
				if (!result.ok) return `没有修改：${result.reason ?? "未知原因"}`;
				return `已更新 ${zone}。`;
			}
		}),
		tool({
			name: "memory_identity",
			description: "身份管理：查看当前身份（show）、导出记忆（export）、列出所有身份、认领身份、审批或拒绝认领、按用户要求清除记忆。claim 由需要被认出的那个人自己发起（主人不需要认领）；list/approve/reject/erase 只有主人可用；export 只能导出自己，主人可导出任何人。",
			parameters: {
				action: {
					type: "string",
					enum: IDENTITY_ACTIONS,
					description: "show / list / claim / approve / reject / erase",
					required: true
				},
				name: {
					type: "string",
					description: "claim 时的自称；approve/reject 时可作为备注"
				},
				evidence: {
					type: "string",
					description: "claim 时的自证材料"
				},
				claimId: {
					type: "integer",
					description: "approve / reject 的认领编号"
				},
				identityId: {
					type: "string",
					description: "erase 的目标用户 id"
				},
				keepFacts: {
					type: "boolean",
					description: "erase 时保留事实（只删原始对话）"
				}
			},
			run: (args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				const action = args.action ?? "show";
				if (action === "show") return [
					`身份：${actor.name}（${actor.role}，${actor.status}）`,
					`id：${actor.id}`,
					`会话：${sessionId}`,
					`时区：${engine.timezoneOf(sessionId) ?? "本机"}`
				].join("\n");
				if (action === "export") {
					const targetId$1 = typeof args.identityId === "string" && args.identityId.trim().length > 0 ? args.identityId.trim() : actor.id;
					if (targetId$1 !== actor.id && actor.role !== "master") throw new Error("memory-loom: 只能导出自己的记忆");
					return clip(JSON.stringify(engine.exportData(targetId$1), null, 2), 2e4);
				}
				/*
				* Claim sits before `requireMaster` on purpose. A claim is what the
				* person who wants to be recognised says about themselves; the master
				* is the one who reviews it, so requiring the master to be the claimant
				* made the whole flow unreachable — and worse, `reviewClaim` promotes
				* the claimant to `friend`, so a master who claimed would approve
				* themselves out of every permission.
				*/
				if (action === "claim") {
					if (actor.role === "master") throw new Error("memory-loom: 主人身份不需要认领");
					const name$1 = typeof args.name === "string" ? args.name.trim() : "";
					if (name$1.length === 0) throw new Error("memory-loom: claim 需要 name");
					const id = claimIdentity({
						store: engine.store,
						now: engine.now(),
						sessionId,
						claimant: actor,
						displayName: name$1,
						evidence: typeof args.evidence === "string" ? args.evidence : ""
					});
					return `已提交认领 #${String(id)}，等待主人确认。`;
				}
				requireMaster(actor);
				if (action === "list") {
					const rows = engine.store.listIdentities().map((item) => `- ${item.name}（${item.role}，${item.status}） ${item.id}`);
					return rows.length === 0 ? "没有任何身份。" : `身份列表：\n${rows.join("\n")}`;
				}
				if (action === "approve" || action === "reject") {
					const claimId = Number(args.claimId);
					if (!Number.isInteger(claimId)) throw new Error("memory-loom: approve/reject 需要 claimId");
					const result$1 = reviewClaim({
						store: engine.store,
						now: engine.now(),
						claimId,
						approve: action === "approve",
						note: typeof args.name === "string" ? args.name : void 0
					});
					return result$1.status === "approved" ? `已通过认领 #${String(claimId)}${result$1.identityId === void 0 ? "" : `（身份 ${result$1.identityId}）`}。` : `已拒绝认领 #${String(claimId)}。`;
				}
				const targetId = typeof args.identityId === "string" ? args.identityId.trim() : "";
				if (targetId.length === 0) throw new Error("memory-loom: erase 需要 identityId");
				const target = engine.store.getIdentity(targetId);
				if (target === void 0) throw new Error(`memory-loom: 没有身份 ${targetId}`);
				const result = engine.erase({
					identity: target,
					actor: actor.id,
					keepFacts: args.keepFacts === true
				});
				if (result.mode === "immediate") return `已立即清除 ${target.name}：原始对话 ${result.l0} 条，事实 ${result.facts} 条。`;
				return `已为 ${target.name} 安排清除：${config.roles.pendingDeleteDays} 天内可撤销，到期后彻底删除 ${result.facts} 条事实及其对话。`;
			}
		}),
		tool({
			name: "memory_expand",
			description: `按索引里的编号取回正文。E 开头是那几轮原始对话；F 开头是这条事实来源的原始对话（逐字，带说话人，不是摘要）；P 开头是一条长期规矩的原文；D 开头是一篇整理好的叙事；L 开头是搜索结果里那一段原话本身（L120 单独一句，L120-121 一整段问答）；A 开头是一段被压缩卸载的原文（A3 就是那条指针上写的编号）；T 是最近还没整理的对话。搜索结果里的 (#F12) 就是这个编号，需要原话时用它。一次最多返回约 ${config.index.expandBudgetTokens} token，长文会自动分页。`,
			parameters: {
				ref: {
					type: "string",
					description: "索引里的编号，例如 E37、F12、P3、D3、L120-121",
					required: true
				},
				offset: {
					type: "integer",
					description: "从第几个字开始读，默认 0；接续上次的返回值"
				}
			},
			run: (args, exec) => {
				const { sessionId } = actorOf(deps, exec);
				const identityId = deps.engine.identityOf(sessionId).id;
				const ref = String(args.ref ?? "").trim().toUpperCase();
				const offset = Math.max(0, Number(args.offset ?? 0) || 0);
				const found = /^#?\s*A\s*#?\d+$/iu.test(ref) ? arc02Body(deps.engine.store, identityId, ref) : deps.index.body(identityId, ref);
				if (!found.ok) return `没有取到：${found.reason}`;
				const sliced = sliceByTokens(found.text, offset, deps.config.index.expandBudgetTokens);
				if (sliced.piece.length === 0) return `第 ${offset + 1} 字之后没有内容了（全文 ${found.chars} 字）。`;
				/*
				* 评测里读正文也必须无副作用：noteAccess 会改 access_count，而它参与
				* 下一次 rebuild 的分数（钩子排序、驻留选择都会变）。正文照常返回，
				* 计数不记——读取不改变后续评测的起始状态。
				*/
				const readOnly = deps.config.testMode?.enabled === true && testModeOf(deps.config) === "eval";
				if (offset === 0 && !readOnly) deps.index.noteAccess(identityId, ref);
				return expandFooter(deps.config, ref, offset, { ...sliced, label: found.label, chars: found.chars });
			}
		}),
		tool({
			name: "memory_pack",
			description: "把一段叙述整理后单独存下来，并挂到某个钩子上（ref 可选）。之后 memory_expand 优先返回这份整理版，而不是原始对话。只在内容值得长期反复取回时使用——它会占一次写入，但不占上下文。",
			parameters: {
				title: {
					type: "string",
					description: "15 字以内的标题，会出现在索引行里",
					required: true
				},
				text: {
					type: "string",
					description: "整理后的正文：来龙去脉、当时的想法、结论",
					required: true
				},
				ref: {
					type: "string",
					description: "挂到哪个钩子上，例如 E37；留空则生成新的 D 编号"
				}
			},
			run: (args, exec) => {
				const { sessionId } = actorOf(deps, exec);
				const identityId = deps.engine.identityOf(sessionId).id;
				const packed = deps.index.pack({
					identityId,
					title: String(args.title ?? ""),
					text: String(args.text ?? ""),
					ref: args.ref
				});
				if (packed.droppedTail) return `已存下「${clip(String(args.title), 20)}」，${packed.chars} 字（约 ${packed.tokens} token），编号 D${packed.id}。T 是滚动的未整理区间，挂不住固定正文，所以单独生成了一篇。`;
				if (packed.missingRef !== null) return `已存下「${clip(String(args.title), 20)}」，${packed.chars} 字（约 ${packed.tokens} token），编号 D${packed.id}。索引里没有 ${packed.missingRef}（编号记错了），所以没有挂上去；正文仍然可用 memory_expand(ref="D${packed.id}") 取回。`;
				const where = packed.linked ? `已挂到 ${String(args.ref).toUpperCase()}` : `新编号 D${packed.id}`;
				return `已存下「${clip(String(args.title), 20)}」，${packed.chars} 字（约 ${packed.tokens} token），${where}。正文不进上下文，需要时用 memory_expand 取。`;
			}
		}),
		tool({
			name: "memory_index",
			description: "查看或调整记忆索引：view 看当前驻留的钩子，search 在全部钩子里找，promote 把一条提到索引顶部，rebuild 重建，gc 清掉「钩子已被删除」的孤儿正文。",
			parameters: {
				action: {
					type: "string",
					enum: ["view", "search", "promote", "rebuild", "gc"],
					description: "默认 view",
					required: true
				},
				query: {
					type: "string",
					description: "search 时的关键词"
				},
				ref: {
					type: "string",
					description: "promote 时的编号"
				}
			},
			run: (args, exec) => {
				/*
				* 只读评测在真正的执行入口按 action 拦：提示词与工具描述里写「只读」
				* 不算隔离。白名单之外的 action（缺失、未知、大小写不对）默认拒绝。
				*/
				const readOnly = deps.config.testMode?.enabled === true && testModeOf(deps.config) === "eval";
				if (readOnly && !testIndexActionAllowed(args.action)) return testIndexRefusal(args.action, deps.config.toolPrefix);
				const { sessionId } = actorOf(deps, exec);
				const identityId = deps.engine.identityOf(sessionId).id;
				const index = deps.index;
				if (args.action === "gc") {
					const removed = index.gc(identityId);
					if (removed.length === 0) return "没有需要清理的孤儿正文。";
					return `已清掉 ${removed.length} 篇挂钩已失效的正文：${removed.map((row) => `${row.ref}(${clip(row.title, 12)})`).join("、")}`;
				}
				if (args.action === "rebuild") {
					const report = index.rebuild(identityId);
					return `已重建：驻留 ${report.resident} 条 / 候选 ${report.candidates} 条，占 ${report.tokens} token。`;
				}
				if (args.action === "promote") {
					const ref = String(args.ref ?? "").trim().toUpperCase();
					const row = index.db.prepare("SELECT ref FROM loom_hooks WHERE identity_id = ? AND ref = ?").get(identityId, ref);
					if (row === void 0) return `索引里没有 ${ref}。`;
					index.db.prepare("UPDATE loom_hooks SET score = 9, cold_until = NULL WHERE identity_id = ? AND ref = ?").run(identityId, ref);
					index.rebuild(identityId);
					return `已把 ${ref} 提到顶部。`;
				}
				if (args.action === "search") {
					const query = String(args.query ?? "").trim();
					if (query.length === 0) return "search 需要 query。";
					// Escape LIKE wildcards so a literal `%` or `_` in the query
					// matches itself instead of widening the match.
					const pattern = `%${query.replace(/[\\%_]/gu, "\\$&")}%`;
					const rows = index.db.prepare(`
            SELECT ref, label, resident, score FROM loom_hooks
            WHERE identity_id = ? AND label LIKE ? ESCAPE '\\'
            ORDER BY score DESC LIMIT 20
          `).all(identityId, pattern);
					if (rows.length === 0) return `钩子里没有和「${query}」相关的。`;
					return rows.map((row) => `${row.resident === 1 ? "·" : " "} ${row.ref} ${row.label}`).join("\n");
				}
				/*
				* 评测里 view 必须保持纯读：没有驻留就自动 rebuild 会写 loom_hooks。
				* 闸门已经只放行 search / view，这里跳过那条写分支，view 只渲染现状。
				*/
				if (!readOnly && index.db.prepare("SELECT 1 AS hit FROM loom_hooks WHERE identity_id = ? AND resident = 1 LIMIT 1").get(identityId) === void 0) index.rebuild(identityId);
				const text = index.render(identityId);
				const total = index.db.prepare("SELECT COUNT(*) AS n FROM loom_hooks WHERE identity_id = ?").get(identityId).n;
				if (text.length === 0) return "索引为空。";
				return `${text}\n—\n驻留 ${text.split("\n").length - 1} 条，候选池 ${total} 条。`;
			}
		}),
		tool({
			name: "memory_doctor",
			description: "记忆自检：逐项检查库连接、库文件、WAL、journal 模式、完整性、各表数量、最近一次召回、prompt 三块的连续失败，指出记忆读不出来的具体位置。只读，不改任何数据。",
			parameters: {},
			run: (_args, exec) => {
				let sessionId = "";
				try {
					sessionId = sessionOf(exec);
				} catch {}
				return diagnose(deps, sessionId);
			}
		}),
		tool({
			name: "memory_attribution",
			description: "主体归属自检（只读）：统计库里每条记忆的主体是用户、助手还是未确认，按来源与类型分组给出数量与比例，并列出因主体未确认被拒绝的收尾/改期次数。用户问「你记的东西里有多少其实不知道是谁说的」时用它；不改任何数据。",
			parameters: {},
			run: (_args, exec) => {
				const { actor } = actorOf(deps, exec);
				return attributionSummary(engine.store.attributionReport(actor.id));
			}
		}),
		tool({
			name: "memory_demo",
			description: "三十秒演示：在一个一次性的内存库里走完「你说要做某事 → 到日子 → 它回来问 → 你答了 → 记成事实」，全程不读也不改真实记忆。用户问「这东西到底能干什么」「它真的会回来问我吗」时，先跑一遍给他看，比解释一段机制有用。",
			parameters: {},
			run: () => runDemo(deps)
		}),
		tool({
			name: "memory_import",
			description: "把别的记忆插件留下的记忆搬进本插件。用法四种：①不带参数——列出磁盘上检测到的别人的记忆文件；②带 source 或 path、不带 confirm——预览，说明会导入多少条、什么类型、哪些重复、补别名要调多少次模型；③confirm=true——真的写进来（偏好和要求进常驻区，事实进召回层，旧计划按事实存放、不会到期追问，原始日期保留）；④aliases=true——只补别名，给库里所有缺别名的事实批量重建（要调模型，有成本，计入今天的调用预算）。用户没明确说要导入时不要 confirm=true；用户说不用就 dismiss=true，以后不再提。导入只读源文件，不删不改。",
			parameters: {
				source: {
					type: "integer",
					description: "第几份（不带参数调用时返回的编号）。和 path 二选一"
				},
				path: {
					type: "string",
					description: "直接给文件路径，用户把记忆文件拖进聊天窗口时用这个。和 source 二选一"
				},
				confirm: {
					type: "boolean",
					description: "true = 真的导入。只能在这个用户明确同意之后传"
				},
				dismiss: {
					type: "boolean",
					description: "true = 用户不要这份记忆，记下来，以后不再提。不导入、不删文件"
				},
				aliases: {
					type: "boolean",
					description: "补检索别名（要调模型）。单独用是只补别名；和 confirm 一起用是导入完顺手补"
				},
				limit: {
					type: "integer",
					description: "补别名时这次最多看多少条，默认 60，最多 400"
				}
			},
			run: async (args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				requireMaster(actor);
				const now = engine.now();
				const timezone = engine.timezoneOf(sessionId);
				const hasSelector = args.source !== void 0 || (typeof args.path === "string" && args.path.trim().length > 0);
				/*
				* The periodic scan is throttled to six hours, which is right for a
				* block rendered every turn and wrong for a user who just asked 「还有吗」.
				* A bare call is an explicit request, so it rescans; a call about one
				* source does not, because the entry is already in hand.
				*/
				const pending = refreshIntake(config, engine.store, {
					now,
					force: !hasSelector
				});
				const selector = args.source !== void 0 ? `source=${Number(args.source)}` : `path="${String(args.path ?? "").trim()}"`;
				if (args.aliases === true && !hasSelector) return renderAliasReport(await engine.rebuildAliases({
					identityId: actor.id,
					sessionId,
					limit: args.limit,
					route: routeOf(engine, sessionId)
				}));
				if (!hasSelector) return renderIntakeList(pending, timezone);
				let entry;
				if (typeof args.path === "string" && args.path.trim().length > 0) {
					const path = resolve(args.path.trim());
					let stat;
					try {
						stat = statSync(path);
					} catch {
						return `读不到这个文件：${path}\n确认路径对不对；也可以把文件拖进聊天窗口再试。`;
					}
					if (!stat.isFile()) return `${path} 不是文件。`;
					entry = {
						path,
						plugin: intakePluginFor(path),
						format: intakeFormatOf(path),
						bytes: stat.size,
						mtime: Math.round(stat.mtimeMs),
						rows: null,
						note: ""
					};
				} else {
					const index = Number(args.source);
					if (!Number.isInteger(index) || index < 1 || index > pending.length) return `没有第 ${String(args.source)} 份。不带参数调一次 memory_import 可以看到现在的清单。`;
					entry = pending[index - 1];
				}
				if (args.dismiss === true) {
					const dismissed = intakeMeta(engine.store, "intake.dismissed", []);
					const list = Array.isArray(dismissed) ? [...new Set([...dismissed, entry.path])] : [entry.path];
					engine.store.setMeta("intake.dismissed", JSON.stringify(list));
					engine.store.audit(actor.id, "intake.dismiss", "file", entry.path, {}, now);
					return `记下了：不再提 ${intakeLabel(entry)}。\n文件没动，还在 ${entry.path}；哪天想导，memory_import(path="${entry.path}") 随时可以。`;
				}
				const read = readIntakeSource(entry, INTAKE_MAX_ROWS);
				if (!read.ok) return `这份现在读不出来：${intakeLabel(entry)}\n${read.note.length > 0 ? read.note : "原因不明"}\n\n文件没动，也不会被删。对方插件要是还开着，它可能正锁着这个文件——关掉再试一次；不导也不影响任何事。`;
				if (read.total === 0) {
					recordImported(engine, entry, {
						accept: [],
						duplicates: 0
					}, now);
					return `这份里没读出记忆：${intakeLabel(entry)}\n${read.note.length > 0 ? read.note : "文件在，但没有一行像记忆（可能是空的，或者格式不认）。以后不再提它。"}`;
				}
				const normalized = normalizeIntakeRows(read.records, entry.plugin, now);
				const plan = planIntake(engine.store, actor.id, normalized.rows);
				const aliasLimit = config.consolidation.aliasCount;
				if (args.confirm !== true) return renderIntakePreview({
					entry,
					read,
					plan,
					dropped: normalized.dropped,
					aliasLimit,
					timezone,
					budget: config.consolidation.enabled ? Math.max(0, config.consolidation.dailyLlmCalls - engine.dailyCalls(actor.id)) : null,
					selector
				});
				if (plan.accept.length === 0) {
					recordImported(engine, entry, plan, now);
					const why: string[] = [];
					if (plan.duplicates > 0) why.push(`${plan.duplicates} 条库里已经有一模一样的话`);
					if (normalized.dropped.short > 0) why.push(`${normalized.dropped.short} 条太短`);
					if (normalized.dropped.secret > 0) why.push(`${normalized.dropped.secret} 条疑似密钥`);
					if (normalized.dropped.long > 0) why.push(`${normalized.dropped.long} 条太长`);
					if (normalized.dropped.retired > 0) why.push(`${normalized.dropped.retired} 条在源里已收回`);
					return `没有新东西可导：${intakeLabel(entry)} 的 ${read.total} 条里，${why.length > 0 ? why.join("、") : "没有一条能用"}。\n这份以后不再提；文件本身没动。`;
				}
				const written = writeIntake(deps, plan, entry.plugin, now);
				recordImported(engine, entry, plan, now);
				const lines = [renderIntakeDone({
					entry,
					plan,
					written,
					aliasLimit
				})];
				if (args.aliases === true) lines.push("", renderAliasReport(await engine.rebuildAliases({
					identityId: actor.id,
					sessionId,
					limit: args.limit,
					route: routeOf(engine, sessionId)
				})));
				return lines.join("\n");
			}
		}),
		tool({
			name: "memory_handoff",
			description: "生成一张交接卡：我是谁、我们的关系、不能破的规矩、未完成的事，供换会话或换模型时快速接上。只读，不修改人设与记忆。",
			parameters: {},
			run: (_args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				return composeHandoff(deps, sessionId, actor);
			}
		}),
		tool({
			name: "memory_episodes",
			description: "列出记忆里的事件块：每块是一次相对完整的经历，带标题、摘要、时间、类型和关联事实数，按时间倒序。用来把同一件事、同一个项目的几段自己归拢，也可以检查某段经历到底被记成了什么。只读。",
			parameters: {
				query: {
					type: "string",
					description: "可选：关键词，按标题与摘要过滤"
				},
				days: {
					type: "integer",
					description: "可选：只看最近 N 天"
				},
				limit: {
					type: "integer",
					description: "返回条数，默认 20，最多 100"
				}
			},
			run: (args, exec) => {
				const { sessionId, actor } = actorOf(deps, exec);
				return listEpisodes(deps, sessionId, actor, args);
			}
		})
	];
}
/**
* Build the handoff card.
*
* Why not let it write the card back into memory: the identity and boundary
* zones are the part that must not drift, and anything the model summarises on
* its own will drift. So this tool only *reads* — the rule sections are quoted
* from the persona card and the standing preferences verbatim, and "next step"
* is left blank for a human to fill.
*
* @param deps - engine and config.
* @param sessionId - the session asking.
* @param actor - the identity resolved for that session.
* @returns the card as plain text.
*/
function composeHandoff(deps, sessionId, actor) {
	const { engine, config } = deps;
	const zh = config.locale !== "en";
	const now = engine.now();
	const zones = new Map<string, string>(engine.store.personaZones().map((zone): [string, string] => [zone.zone, zone.text.trim()]));
	const impression = engine.store.getImpression(actor.id);
	const preferences = engine.store.recentPreferences(actor.id, 5);
	const plans = engine.store.db.prepare("SELECT text FROM facts WHERE identity_id = ? AND kind = 'plan' AND status = 'active' ORDER BY updated_at DESC LIMIT 5").all(actor.id).map((row) => String(row["text"]));
	const events = engine.store.recentEvents(actor.id, 3);
	const when = formatDateTime(now, engine.timezoneOf(sessionId));
	const title = zh ? "交接卡" : "Handoff card";
	const blank = zh ? "（留空，由你或用户填）" : "(left blank on purpose)";
	const lines = [`【${title}】${when}`, ""];

	const section = (label, body) => {
		if (body.length === 0) return;
		lines.push(zh ? `■ ${label}` : `## ${label}`);
		for (const row of body) lines.push(row);
		lines.push("");
	};

	/*
	* Voice and values belong in "who I am" as much as identity does: after a
	* model switch they are what keeps the same character speaking. Leaving them
	* out made the card read like a job description.
	*/
	const self: string[] = [];
	for (const zone of ["identity", "voice", "values"]) {
		const text = zones.get(zone) ?? "";
		if (text.length > 0) self.push(`  ${text}`);
	}
	section(zh ? "我是谁" : "Who I am", self);

	const relation: string[] = [];
	if ((zones.get("relationship") ?? "").length > 0) relation.push(`  ${zones.get("relationship")}`);
	if (impression !== void 0 && impression.text.trim().length > 0) relation.push(`  ${zh ? "我对你的印象" : "My impression"}：${clip(impression.text.trim(), 300)}`);
	relation.push(`  ${zh ? "关系" : "Role"}：${actor.role}`);
	section(zh ? "我们是什么关系" : "What we are to each other", relation);

	const rules: string[] = [];
	if ((zones.get("boundaries") ?? "").length > 0) rules.push(`  ${zones.get("boundaries")}`);
	for (const preference of preferences) rules.push(`  - ${preference.text}`);
	if (rules.length > 0) rules.push(`  ${zh ? "（以上是原文引用，这张卡不改动它们；要改请用 memory_persona / memory_write）" : "(quoted verbatim; this card never edits them — use memory_persona / memory_write)"}`);
	section(zh ? "不能破的规矩" : "Rules that must not break", rules);

	const open: string[] = [];
	for (const plan of plans) open.push(`  - ${plan}`);
	for (const event of events) open.push(`  - [${shortDate(event.endedAt, engine.timezoneOf(sessionId), now, config.locale)}] ${event.title}`);
	section(zh ? "未完成" : "Left open", open);

	section(zh ? "下一步" : "Next step", [`  ${blank}`]);

	return lines.join("\n").trimEnd();
}

/**
* List episode blocks as an index a reader can group by hand.
*
* The plugin never models projects: it does not read a working directory, so it
* cannot know that two conversations are about the same repository. What it does
* have is one block per episode, each with its own title and summary — enough for
* the model, or the user, to build the grouping on top. That only works if the
* blocks can be *enumerated*; `memory_search` finds a block only when the query
* already names it, which is the case where you no longer need an index.
*
* @param deps - engine and config.
* @param sessionId - the session asking.
* @param actor - the identity resolved for that session.
* @param args - optional `query`, `days`, `limit`.
* @returns the blocks as plain text, newest first.
*/
/**
* 三十秒演完一整圈：说要做某事 → 到日子 → 它回来问 → 你答了 → 记成事实。
*
* 跑在 `:memory:` 上，用一根可以拨的假时钟推进日子，所以不写一个字节到磁盘，
* 也不读真实库。每一步走的都是生产代码：`writeFact` 负责解析「下周五」，
* `recall` 的计划通道负责挑出来，`renderMemoryBlock` 负责拼成行，`resolve`
* 负责收尾写新事实。这里没有为演示另写一套渲染 —— 那样演的就是另一套东西了，
* 而演示的全部价值在于「你看到的这行字，就是以后真会出现在提示词里的那行」。
* @param deps - engine and config.
* @returns the demo transcript.
*/
function runDemo(deps) {
	const { engine, config } = deps;
	const zh = config.locale !== "en";
	const timezone = engine.timezoneOf("");
	const start = engine.now();
	let cursor = start;
	/*
	* 演示库必须与真库完全隔离，且必须能拨表。`now` 是个函数，拨一次 cursor
	* 整个引擎的「现在」就跟着走 —— 这是 harness 之外唯一不需要等待就能让
	* 日子过去的地方。
	*/
	const demo = MemoryEngine.open({
		path: ":memory:",
		config,
		now: () => cursor,
		timezone
	});
	const out: string[] = [];
	const say = (line = "") => out.push(line);
	const sessionId = "demo";
	let identity: IdentityRow;
	/** 渲染一次记忆块，只挑出与这条计划相关的那一行。 */
	const lineFor = (at, needle) => {
		const result = recall({
			store: demo.store,
			config: demo.config,
			now: at,
			query: needle,
			identityId: identity.id,
			sessionId,
			timeZone: timezone
		});
		const block = renderMemoryBlock(result, demo.config, timezone, at);
		return block.split("\n").find((row) => row.includes(needle)) ?? (zh ? "（块里没有这一行）" : "(not in the block)");
	};
	try {
		demo.ensureSession(sessionId);
		identity = demo.identityOf(sessionId) as IdentityRow;
		const text = zh ? "下周五去体检" : "dentist next Friday";
		const written = demo.writeFact({
			identity,
			sessionId,
			text,
			kind: "plan"
		});
		const plan = typeof written.id === "number" ? demo.store.getFact(written.id) : void 0;
		if (plan === void 0) {
			say(zh ? "演示没跑起来：这条计划没能写进去。" : "The demo could not write its plan.");
			return out.join("\n");
		}
		const dueAt = plan.expiresAt ?? null;
		/*
		* D1-F3：演示是**脚本化**的一次性内存库，不是真实用户对话。
		*
		* 但演示要演的是「到日子它会回来问、你答了它记成事实」这一整条链路，
		* 而 `resolve` / 计划区现在只认有证据的 `promisor='user'`。所以这里给
		* 演示那条计划补一个 `demo_scripted` 标记：主体是脚本写死的，不是从
		* 任何真实入口推断来的。写入侧其他路径仍然只产出 unknown——这个标记
		* 只在演示库里存在，工具入口进不来。
		*/
		demo.store.updateFactState(plan.id, {
			evidence: {
				...plan.evidence,
				promisor: "user",
				promisorBasis: "demo_scripted",
				promisorVersion: 1
			},
			updatedAt: start
		});
		say(zh ? "记忆演示 —— 一次性的内存库，你的记忆和这个库没有任何关系。" : "Memory demo — a throwaway in-memory store. Nothing here touches your memory.");
		say();
		say(zh ? `【第 1 天 · ${formatDateTime(start, timezone)}】你说：${text}` : `[day 1 · ${formatDateTime(start, timezone)}] you say: ${text}`);
		say(
			zh
				? `它记成计划 #${String(plan.id)}，期限 ${dueAt === null ? "未定期限" : formatDateTime(dueAt, timezone)}。`
				: `Stored as plan #${String(plan.id)}, due ${dueAt === null ? "(none)" : formatDateTime(dueAt, timezone)}.`
		);
		say(zh ? "此刻记忆块里那一行是：" : "Right now that line in the block reads:");
		say(`  ${lineFor(start, text)}`);
		say();
		if (dueAt === null) {
			say(zh ? "（这句话里没解析出日期，所以不会有下文。换成「下周五」这类说法再试。）" : "(No date was parsed out of that sentence, so there is nothing to ask about.)");
			return out.join("\n");
		}
		/*
		* 拨到期限之后。这不是「等两周」，是把时钟推过去 —— 中间那一天里
		* 记忆块什么都不说，正是用户装完头两周看到的样子。
		*/
		cursor = dueAt + 36e5;
		say(zh ? `【第 N 天 · ${formatDateTime(cursor, timezone)}】期限过了，你照常聊天` : `[later · ${formatDateTime(cursor, timezone)}] the date has passed, you talk as usual`);
		say(zh ? "记忆块里那一行变成：" : "The line becomes:");
		say(`  ${lineFor(cursor, text)}`);
		say();
		const answered = demo.resolve({
			identity,
			sessionId,
			id: plan.id,
			outcome: "done"
		});
		if (!answered.resolved) {
			say(zh ? `（收尾没成功：${answered.reason ?? "未知原因"}）` : `(could not resolve: ${answered.reason ?? "unknown"})`);
			return out.join("\n");
		}
		say(zh ? `你答「去了」。它写一条新事实 #${String(answered.factId)}，原来那条计划不再出现：` : `You say "yes, I went". It writes new fact #${String(answered.factId)}, and the plan leaves the block:`);
		say(`  ${lineFor(cursor, zh ? "已办成" : "done")}`);
		say();
		say(
			zh
				? "演示到此结束。真实使用里唯一不同的是：上面这些日子是真的要等的 —— 你今天说的话，到日子之后它才会开口。"
				: "That is the whole loop. The only difference in real use is that those days are actually waited for."
		);
		return out.join("\n");
	} catch (error) {
		return zh ? `演示跑失败：${clip(String(error?.message ?? error), 200)}` : `demo failed: ${clip(String(error?.message ?? error), 200)}`;
	} finally {
		demo.close();
	}
}
function listEpisodes(deps, sessionId, actor, args) {
	const { engine, config } = deps;
	const zh = config.locale !== "en";
	const now = engine.now();
	const timezone = engine.timezoneOf(sessionId);
	const limit = Math.max(1, Math.min(100, Number.isInteger(args.limit) ? args.limit : 20));
	const days = Number.isInteger(args.days) && args.days > 0 ? args.days : 0;
	const since = days > 0 ? now - days * 864e5 : 0;
	const query = typeof args.query === "string" ? args.query.trim() : "";
	const pool: EventRow[] = [];
	const seen = /* @__PURE__ */ new Set();
	const push = (event) => {
		if (seen.has(event.id) || event.endedAt < since) return;
		seen.add(event.id);
		pool.push(event);
	};
	if (query.length > 0) {
		const match = compileMatch(query);
		if (match !== void 0) for (const hit of engine.store.searchEvents(actor.id, match, limit * 2, config.retrieval.eventBodyWeight)) push(hit);
		/*
		* FTS joins its bigrams with AND, so a natural sentence misses blocks it
		* obviously should match. One scan of the recent blocks covers the case
		* where the wanted word is already sitting in a title.
		*/
		const needle = query.toLowerCase();
		for (const event of engine.store.recentEvents(actor.id, 500)) {
			if (`${event.title} ${event.summary}`.toLowerCase().includes(needle)) push(event);
		}
	} else {
		for (const event of engine.store.recentEvents(actor.id, limit * 2)) push(event);
	}
	if (pool.length === 0) return zh ? "没有符合条件的事件块。记忆是一段对话聊完之后才分块写入的，刚装上时库是空的。" : "No episodes match. Blocks are written after a stretch of conversation, so a fresh library is empty.";
	pool.sort((left, right) => right.endedAt - left.endedAt);
	const chosen = pool.slice(0, limit);
	const lines = chosen.map((event, index) => {
		const facts = engine.store.eventFactIds(event.id).length;
		const when = formatDateTime(event.endedAt, timezone).slice(5);
		const tail = facts > 0 ? (zh ? ` · ${facts} 条事实` : ` · ${facts} facts`) : "";
		/*
		* On the rule path the title is cut from the same sentence the summary
		* keeps, so printing both repeats the line almost word for word. When the
		* two share a long enough opening, the title alone is printed.
		*/
		const bare = event.title.replace(/…$/u, "");
		const full = event.summary.trim();
		let common = 0;
		while (common < bare.length && common < full.length && bare[common] === full[common]) common++;
		const body = common >= Math.min(12, bare.length) ? "" : clip(full, 90);
		return `${index + 1}. [${when} · ${event.domain} · E${event.id}${tail}] ${event.title}${body.length > 0 ? ` —— ${anchorRelativeTime(body, event.endedAt, timezone, now, zh ? "zh" : "en")}` : ""}`;
	});
	const sessions = new Set(chosen.map((event) => event.sessionId));
	const footer = zh
		? `共 ${chosen.length} 块，来自 ${sessions.size} 个会话。想按项目看，照标题里的对象名分组即可；要某块的原文用 memory_expand。`
		: `${chosen.length} blocks across ${sessions.size} sessions. Group them by the object named in each title; use memory_expand for the raw turns.`;
	return [`【事件块】${formatDateTime(now, timezone)}`, ...lines, "", footer].join("\n");
}

/** Human-readable byte count for the doctor report. */
function humanSize(bytes) {
	if (!Number.isFinite(bytes) || bytes < 0) return "未知";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
* One read-only health report, one probe per line.
*
* Every probe is isolated: a dead connection must still produce a report about
* the dead connection, not an exception thrown into the tool layer. This is the
* counterpart of guardPrompt() — that one keeps the turn alive, this one tells
* the user (and the model) where it broke.
*
* @param deps - engine, config and the prompt-health registry.
* @param sessionId - session whose per-prompt failure counters to report.
*/
function attributionSummary(report: {
	total?: number;
	byPromisor?: { user?: number; assistant?: number; unknown?: number; missing?: number; unparsed?: number };
	byBasis?: Record<string, { total: number; user: number; unknown: number }>;
	byKind?: Record<string, { total: number; user: number; assistant: number; unknown: number }>;
	preferences?: { total?: number; withoutSource?: number };
	stateChanges?: Record<string, number>;
}) {
	const p = report.byPromisor ?? {};
	const total = report.total ?? 0;
	const pct = (n) => total === 0 ? "—" : `${(n / total * 100).toFixed(1)}%`;
	const lines: string[] = [];
	lines.push(`主体归属（${total} 条在库事实）`);
	lines.push(`  用户     ${String(p.user ?? 0).padStart(6)}  ${pct(p.user ?? 0)}`);
	lines.push(`  助手     ${String(p.assistant ?? 0).padStart(6)}  ${pct(p.assistant ?? 0)}`);
	const unknown = (p.unknown ?? 0) + (p.missing ?? 0) + (p.unparsed ?? 0);
	lines.push(`  未确认   ${String(unknown).padStart(6)}  ${pct(unknown)}${p.unparsed ? `（其中 evidence 损坏 ${p.unparsed}）` : ""}`);
	lines.push("");
	lines.push("按来源（判得出主体的才算第一列）");
	for (const [basis, row] of Object.entries(report.byBasis ?? {}).sort((a, b) => b[1].total - a[1].total)) {
		lines.push(`  ${basis.padEnd(16)} 共 ${String(row.total).padStart(5)}  用户 ${String(row.user).padStart(5)}  未确认 ${String(row.unknown).padStart(5)}`);
	}
	if (Object.keys(report.byKind ?? {}).length > 0) {
		lines.push("");
		lines.push("按类型");
		for (const [kind, row] of Object.entries(report.byKind ?? {})) {
			lines.push(`  ${kind.padEnd(12)} 共 ${String(row.total).padStart(5)}  用户 ${String(row.user).padStart(5)}  助手 ${String(row.assistant).padStart(5)}  未确认 ${String(row.unknown).padStart(5)}`);
		}
	}
	lines.push("");
	lines.push(`偏好区 ${report.preferences?.total ?? 0} 条，其中没有来源轮次的 ${report.preferences?.withoutSource ?? 0} 条`);
	const changes = report.stateChanges ?? {};
	lines.push(`计划收尾 ${changes["plan.resolve"] ?? 0} 次 · 改期确认 ${changes["due.accept"] ?? 0} 次 · 改期否决 ${changes["due.reject"] ?? 0} 次`);
	lines.push(`因主体未确认被拒绝：收尾 ${changes["attribution.refuse.resolve"] ?? 0} 次 · 改期 ${changes["attribution.refuse.settle"] ?? 0} 次`);
	lines.push(`因主体未确认被挡在偏好区外：${changes["attribution.defer.preference"] ?? 0} 次`);
	lines.push("");
	lines.push("口径：主体只认 `l0.role` 与引文定位，不认语气、第一人称或模型自述；判不出来一律 unknown。");
	return lines.join("\n");
}
function diagnose(deps, sessionId) {
	const { engine, config } = deps;
	const lines = [];
	const hints: string[] = [];
	let problems = 0;
	const ok = (label, detail) => lines.push(`✓ ${label}${detail === void 0 ? "" : `  ${detail}`}`);
	const info = (label, detail) => lines.push(`· ${label}${detail === void 0 ? "" : `  ${detail}`}`);
	const bad = (label, detail?, hint?) => {
		problems += 1;
		lines.push(`✗ ${label}${detail === void 0 ? "" : `  ${detail}`}`);
		if (hint !== void 0) hints.push(hint);
	};
	const when = (ms) => {
		const value = Number(ms);
		try {
			return formatDateTime(value, engine.timezoneOf(sessionId));
		} catch {
			// 引擎已关闭时 timezoneOf 也会抛：用本机时区兜底
			try {
				return new Date(value).toLocaleString("zh-CN", { hour12: false });
			} catch {
				return String(value);
			}
		}
	};
	/*
	* 第一行就报版本。升级后没重启时，用户看到的每个症状（工具少几个、库 schema 没升、
	* 新工具 unknown）都指向同一个原因，而这一行能把那个原因直接说出来。
	*/
	try {
		const dbVersion = Number(engine.store.db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
		const previous = engine.store.getMeta("runtime.previousVersion");
		const upgraded = previous !== void 0 && previous !== BUILD_VERSION ? ` · 库上次由 ${previous} 打开` : "";
		if (dbVersion === SCHEMA_VERSION) info("版本", `运行 ${BUILD_VERSION} · 库 schema v${dbVersion}${upgraded}`);
		else bad("版本", `运行 ${BUILD_VERSION} · 库 schema v${dbVersion}，代码要求 v${SCHEMA_VERSION}`, "库的 schema 比代码旧，说明迁移没跑完。先复制一份 loom.db 留底，再重启 DSH。");
	} catch (error) {
		info("版本", `运行 ${BUILD_VERSION}（库 schema 读不到：${clip(String(error?.message ?? error), 60)}）`);
	}
	/*
	* 测试模式必须自己报出来。它把库搬到了临时目录，而症状是「昨天说的话今天全没了」——
	* 如果 doctor 不说，唯一能被怀疑的就是「记忆坏了」。路径也报，跑完能去看那个文件。
	*/
	if (config.testMode?.enabled === true) {
		const mode = testModeOf(config);
		if (mode === "eval") info("测试模式", `评测（只读）· 源库 ${config.testMode.sourcePath ?? "?"} · 工作副本 ${config.testMode.resolvedPath ?? config.path} · 写入类工具已拒绝 · 整合已关闭`);
		else info("测试模式", `建库（可写）· 库 ${config.testMode.resolvedPath ?? config.path} · 产品的库不会被打开`);
	}
	/*
	* 时区和农历数据。这两条以前一条都不报，而它们的故障形态是**一句错话都没有**：
	* 容器里 `TZ=UTC` 时，「今天」的零点比北京时间晚八小时，所有「今天该做的事」和
	* 所有农历换算整体偏一天；`small-icu` 构建的 node 缺中文历法数据，农历月名会退化成
	* 公历月份，节日这一路静默失效。两种都不会抛异常，只能靠这一行说出来。
	*/
	try {
		const zone = engine.timezoneOf(sessionId);
		const configured = typeof config.timezone === "string" && config.timezone.trim().length > 0;
		/*
		* 判据是「历史行的时区与当前不一致」，不是「当前是不是 UTC」（0.2.75，§108）。
		*
		* 原来那条 `!configured && /^utc$/` 把「运行时解析成 UTC」直接当故障，文案是
		* 「日期判断会整体偏八小时」。这对**真的住在 UTC 的人**是纯误报：伦敦的冬天、
		* 冰岛、以及本来就该跑 UTC 的服务器，他们的「今天」就是 UTC 的今天，一个字都
		* 没偏。而真正会出错的情形——库从东八区搬到 UTC 之后，历史行仍按旧时区解析过
		* ——原判据一个字都没查。它还在 CI 上红了两轮（ubuntu runner 就是 UTC）。
		*
		* 于是「猜」降级成条件提示（不计数），「证据」升级成故障（计数）：
		*   未显式配置       → `·`，UTC 上补一句「如果你其实不在 UTC」（条件式，不是断言）
		*   历史行时区不一致 → `✗`，这才是跨零点的计划会整体错位的那种库
		*/
		const zones = engine.store.l0Timezones();
		const foreign = zones.filter((one) => one.zone !== zone);
		if (foreign.length > 0) {
			const detail = clip(foreign.map((one) => `${one.zone} ${one.n} 行`).join(" · "), 80);
			bad("时区", `库里 ${detail}，当前按 ${zone} 渲染`, "历史行的日期是写入当时按那个时区解析的：换机器或搬家之后，旧行里「今天」「明天」对应的那天会比现在早或晚一天，跨零点的计划与「今天该做的事」整体错位。把 timezone 配成与历史行一致的那个，或者把旧行当作按原时区解释。");
		} else if (configured) info("时区", `${zone} · 配置`);
		else info("时区", `${zone} · 运行时默认，建议显式配置${/^utc$/iu.test(zone) ? "（如果你其实不在 UTC 时区，日期会整体偏移）" : ""}`);
		/*
		* 选项必须和 `lunarTable` **逐字一致**：`zh-CN-u-ca-chinese` 下少写一个
		* `year`，月就从名字退成数字（「十月」→「10」），这条自检量的就不是产品用的
		* 那个格式化器了——它会报一个假的坏消息。实测过一次。
		*/
		const probe = new Intl.DateTimeFormat("zh-CN-u-ca-chinese", {
			timeZone: zone,
			year: "numeric",
			month: "numeric",
			day: "numeric"
		});
		const parts = probe.formatToParts(Date.now());
		const lunarName = parts.find((part) => part.type === "month")?.value ?? "";
		const lunarDay = parts.find((part) => part.type === "day")?.value ?? "";
		if (LUNAR_MONTH_NO[lunarName] === void 0) bad("农历", `月名读成「${lunarName}」，不是中文农历月名`, "运行时缺中文历法数据（node 的 small-icu 构建）：农历节日和农历生日这一路不会生效。换带 full-icu 的 node，或装 full-icu 包。");
		else info("农历", `今天是农历${lunarName}${lunarDay}日`);
	} catch (error) {
		info("时区", `读不到：${clip(String(error?.message ?? error), 80)}`);
	}
	let db = null;
	try {
		db = engine.store.db;
		db.prepare("SELECT 1 AS ok").get();
		ok("库连接", "SELECT 1 正常");
	} catch (error) {
		db = null;
		bad("库连接", clip(String(error?.message ?? error), 140), "库连不上：先确认没有第二个 DSH 实例占着它，再重启 DSH。不要删库。");
	}
	try {
		const stat = statSync(config.path);
		ok("库文件", `${humanSize(stat.size)} · 修改于 ${when(stat.mtimeMs)}`);
	} catch (error) {
		const missing = error?.code === "ENOENT";
		bad("库文件", missing ? `不存在：${config.path}` : clip(String(error?.message ?? error), 140), missing ? `路径 ${config.path} 下没有 loom.db：确认 config.path 没变、DSH_HOME 没被换过。` : void 0);
	}
	try {
		const wal = statSync(`${config.path}-wal`);
		info("WAL", `${humanSize(wal.size)} · 修改于 ${when(wal.mtimeMs)}`);
	} catch {
		info("WAL", "不存在（没有未落盘的写入，或库被正常关闭）");
	}
	if (db !== null) {
		try {
			const mode = String(Object.values(db.prepare("PRAGMA journal_mode").get())[0] ?? "");
			const level = String(Object.values(db.prepare("PRAGMA synchronous").get())[0] ?? "");
			if (mode.toLowerCase() === "wal") ok("日志模式", `journal=${mode} synchronous=${level}`);
			else bad("日志模式", `journal=${mode}（期望 wal）`, "库不是 WAL 模式：并发写入容易互相锁住。");
		} catch (error) {
			bad("日志模式", clip(String(error?.message ?? error), 140));
		}
		try {
			const verdict = String(Object.values(db.prepare("PRAGMA quick_check").get())[0] ?? "");
			if (verdict === "ok") ok("完整性", "quick_check ok");
			else bad("完整性", `quick_check 返回 ${clip(verdict, 140)}`, `库文件可能已损坏：先复制 ${config.path} 和 ${config.path}-wal 留底，再重建。`);
		} catch (error) {
			bad("完整性", clip(String(error?.message ?? error), 140));
		}
		const parts: string[] = [];
		const unreadable: string[] = [];
		for (const [table, label] of [
			["facts", "事实"],
			["events", "事件"],
			["diary", "日记"],
			["loom_hooks", "钩子"],
			["loom_docs", "正文"],
			["traces", "轨迹"]
		]) {
			try {
				parts.push(`${label} ${db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n}`);
			} catch {
				unreadable.push(table);
			}
		}
		if (unreadable.length === 0) info("数据", parts.join(" · "));
		else bad("数据", `读不出 ${unreadable.join("/")}`, "部分表读不出来：库结构可能不完整，先备份再重建。");
		/*
		* 抽取的校验位：模型每条事实都该带一句「原文摘抄」，代码在本地比一次
		* 子串就知道它有没有编。分母只数**带 quote 的行**——规则路径没有 quote，
		* v0.2.29 之前写进来的也没有，把它们算进分母会让这个比例永远是假的。
		*
		* 一行都不报比报 0/0 好：冷库里这行本来就没有意义，多出来的每一行都在
		* 教用户跳过医生的输出。
		*/
		try {
			/*
			* `live` is not decoration here. This line is the only place the
			* user is told which facts to look at, and its advice is to delete
			* the ones that turn out to be composed — so it has to stop counting
			* them afterwards, or following the advice leaves the ✗ on screen
			* forever and teaches the user the line means nothing.
			*/
			const live = "status IN ('active','disputed')";
			const row = db.prepare(`
        SELECT
          SUM(CASE WHEN evidence LIKE '%"quoteVerified":true%' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN evidence LIKE '%"quoteVerified":false%' THEN 1 ELSE 0 END) AS off
        FROM facts WHERE ${live}
      `).get();
			const off = Number(row?.["off"] ?? 0);
			const checked = Number(row?.["ok"] ?? 0) + off;
			if (off > 0) {
				/*
				* Name up to two of them. A count alone sends the user to search a
				* store they cannot query; naming the rows makes the next action
				* (`memory_expand`, then `memory_forget`) reachable in one step.
				*/
				const samples = db.prepare(`SELECT text FROM facts WHERE ${live} AND evidence LIKE '%"quoteVerified":false%' ORDER BY id DESC LIMIT 2`).all().map((hit) => `「${clip(String(hit["text"]), 18)}」`).join("");
				bad("引用核对", `${checked} 条带出处，${off} 条对不上原文`, `这 ${off} 条的「原文摘抄」在对话里找不到${samples === "" ? "" : `（${samples}）`}。多半是模型改写主语（原文说「我」，摘抄写成「用户」），也可能是它补出来的。用 memory_expand 打开那段的原话核对：确实是编的就 memory_forget，只是改写就不用管。`);
			} else if (checked > 0) info("引用核对", `${checked} 条带出处，全部对得上`);
		} catch {}
		/*
		* Aliases are written at the moment a fact is written, so a store that
		* predates them (or a stretch where the model ignored the field) is
		* perfectly healthy and still unreachable by paraphrase. Report the
		* coverage instead of pretending the feature exists.
		*/
		try {
			const live = "status IN ('active','disputed')";
			const total = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live}`).get()["n"]);
			const covered = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND aliases <> ''`).get()["n"]);
			if (config.consolidation.aliasCount === 0) info("检索别名", "已关闭");
			else if (total === 0) info("检索别名", "还没有事实");
			else info("检索别名", `${covered}/${total} 条带别名${covered < total ? `（${total - covered} 条没别名：换种说法就搜不到。memory_import(aliases=true) 可以批量补，要调模型）` : ""}`);
		} catch (error) {
			bad("检索别名", clip(String(error?.message ?? error), 140));
		}
		/*
		* 抽取出多少东西。这个数字别处看不到：事件数在「数据」行里有，
		* 但「几个事件挂着事实」决定了问起那些事时，能不能从标题走到内容。
		*
		* 真实库曾经是 3/13 —— 十段对话没留下任何一句可单独检索的话，而所有
		* 指标都是绿的。提示词口径这种东西改完没有当场反馈，就只能等用户抱怨
		* 「它不记得我说过什么」，所以把它放在这里，让下一次收紧或放宽有个数。
		*
		* 只在「一个都没挂上」时才多说一句。挂了一半不是异常：一段纯寒暄、
		* 一段只是在让助手干活，本来就抽不出东西，把它们报成问题会让真正的
		* 问题沉在噪音里。
		*/
		try {
			const events = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM events WHERE status = 'active'").get()["n"]);
			if (events > 0) {
				const attached = asNumber$1(db.prepare("SELECT COUNT(DISTINCT event_id) AS n FROM event_facts").get()["n"]);
				const facts = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE status IN ('active','disputed')").get()["n"]);
				info("抽取", `${events} 个事件 · ${facts} 条事实 · ${attached} 个事件挂着事实${attached === 0 ? "（一条都没挂上：整合可能没跑完，或抽取一直空手而归）" : ""}`);
			}
		} catch (error) {
			bad("抽取", clip(String(error?.message ?? error), 140));
		}
		/*
		* 批量抽取的痕迹。只在真的发生过时出现：一次整合常常只有一段（一句
		* 话就是一个段），批量根本不会启动，**这一行不存在才是正常的**。
		*
		* 报「省下几次」而不是只报「开了批量」，因为省几次是这项改动唯一
		* 真实的收益，回落几次是它唯一真实的风险，两个数字必须同框——只看
		* 前者会以为一切正常，而「每批都丢尾巴」在别处没有任何症状。
		*/
		try {
			const last = db.prepare("SELECT detail FROM audit WHERE action = 'memory.consolidate' ORDER BY id DESC LIMIT 1").get();
			const detail = JSON.parse(String(last?.["detail"] ?? "{}"));
			const calls = asNumber$1(detail?.batch?.calls);
			if (calls > 0) {
				const segments = asNumber$1(detail?.batch?.segments);
				const missing = asNumber$1(detail?.batch?.missing);
				info("批量抽取", `${calls} 次调用覆盖 ${segments} 段，省下 ${Math.max(0, segments - calls)} 次；${missing > 0 ? `${missing} 段模型没回，已逐段补` : "没有回落"}`);
			}
		} catch {}
		/*
		* 模型预算。这个数字以前在任何地方都看不到：配额用尽后 canUseLlm 返回
		* false，抽取静默退回规则路径，事实变少而所有指标还是绿的。用户能感知
		* 到的只有「它好像不太记得了」，而那种感知要过几天才形成。
		*
		* 报「今天用了几次」而不是只报「有没有用尽」，因为用尽是个瞬时状态：
		* 明天零点自己好，用户真正需要知道的是现在离那条线还有多远。
		*/
		try {
			const limit = config.consolidation.dailyLlmCalls;
			if (!config.consolidation.enabled) info("模型预算", "整合已关闭：只记原文，不抽取事实");
			else if (limit <= 0) info("模型预算", "配额设为 0：全部走规则抽取");
			else {
				const owner = db.prepare("SELECT identity_id FROM sessions WHERE session_id = ?").get(sessionId);
				const identityId = typeof owner?.["identity_id"] === "string" ? owner["identity_id"] : null;
				let tail = "";
				try {
					/*
					* Filter by the identity that owns this session, not "the last
					* consolidate anywhere": in a multi-identity store the newest row
					* may belong to someone else, and the doctor would report their
					* degradation on this person's budget line. Falls back to no line
					* when the session has no audit yet — silence beats a wrong number.
					*/
					const latest = identityId === null ? db.prepare("SELECT detail FROM audit WHERE action = 'memory.consolidate' ORDER BY at DESC LIMIT 1").get() : db.prepare(`SELECT a.detail AS detail FROM audit a JOIN sessions s ON s.session_id = a.entity_id
              WHERE a.action = 'memory.consolidate' AND a.entity = 'session' AND s.identity_id = ?
              ORDER BY a.at DESC LIMIT 1`).get(identityId);
					const detail = JSON.parse(String(latest?.["detail"] ?? ""));
					if (detail?.degraded === true) {
						/*
						* 「降级」这个词只留给真的没抽出事实的那两种。判断层走规则
						* 不算：事实已经在库里，只是四条判断改由规则给出，用户什么
						* 都不用做。混在一起说，一次完全正常的整合也会看起来像出了
						* 问题，而跟着提示去查配额又查不出东西。
						*/
						const hard = ["budget", "model"].filter((kind) => asNumber$1(detail.reasons?.[kind]) > 0).map((kind) => `${DEGRADE_LABEL[kind]} ${asNumber$1(detail.reasons[kind])} 段`).join("、");
						if (hard !== "") tail = ` · 最近一次整合降级（${hard}）`;
						else if (asNumber$1(detail.reasons?.["judge"]) > 0) tail = " · 最近一次整合：事实已抽出，判断改由规则给出";
					}
				} catch {}
				if (identityId === null) info("模型预算", `配额 ${limit} 次/天${tail}`);
				else {
					const used = asNumber$1(engine.dailyCalls(identityId));
					if (used >= limit) bad("模型预算", `今日已用 ${used}/${limit}，配额用尽：接下来只走规则抽取${tail}`, "配额用尽不是故障：原话仍然入库，只是抽不出压缩后的事实，之后更难被搜到。明天零点自动恢复，也可以调大 consolidation.dailyLlmCalls。一次性导入大量历史之前，先确认这个数够用。");
					else if (used >= limit * .9) info("模型预算", `今日已用 ${used}/${limit}，接近上限${tail}`);
					else info("模型预算", `今日已用 ${used}/${limit}${tail}`);
				}
			}
		} catch (error) {
			bad("模型预算", clip(String(error?.message ?? error), 140));
		}
		/*
		* Memory files left behind by another plugin, and whether anybody has
		* answered the offer yet.
		*
		* This line exists because the prompt notice goes quiet after a few turns
		* on purpose (a plugin that asks every turn is a plugin people uninstall),
		* and a person who remembers 「好像提过可以导入」 needs somewhere to look.
		* Read from meta, so it costs one row and never touches the disk.
		*/
		try {
			const pending = pendingIntake(engine.store);
			const scannedAt = Number(engine.store.getMeta("intake.scanAt") ?? 0);
			const tail = scannedAt > 0 ? ` · 上次扫描 ${when(scannedAt)}` : " · 还没扫描过";
			if (pending.length > 0) info("可导入", `${pending.map((entry, index) => `${index + 1}. ${intakeLabel(entry)}${entry.rows === null ? "" : ` ${entry.rows} 条`}`).join(" · ")}${tail}（memory_import 先看清单，不会自动写库）`);
			else info("可导入", `没有待导入的${tail}`);
		} catch (error) {
			bad("可导入", clip(String(error?.message ?? error), 140));
		}
		/*
		* Plans and disputed rows, in one line: they are the two states a fact can
		* be in without being either "current" or "gone". Printing the counts keeps
		* the conflict scanner honest — if it ever flags a large share of the store
		* the threshold is wrong, and that should be visible rather than inferred
		* from a block that suddenly marks everything stale.
		*/
		try {
			const live = "status IN ('active','disputed')";
			const total = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live}`).get()["n"]);
			const plans = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan'`).get()["n"]);
			const disputed = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE status = 'disputed'").get()["n"]);
			/*
			* 这里的 `overdue` 必须是「用户逾期计划」的条数，不是「库里有几条到期的行」：
			* 用户看到「3 条已到期」会去翻记忆块，而块里按主体口径只放用户自己的计划。
			* 两个数不同源，就会出现「说有 3 条、一条也看不到」——所以共用 `PLAN_PASS1`。
			*
			* 状态范围也必须一致（D1-F2 §四）：列表走 `status = 'active'`，旧计数走
			* `${live}`（含 `disputed`）。一条 disputed 的逾期计划会被数进去、却永远
			* 列不出来——正是上一句要避免的那种分裂，只是方向相反。
			*
			* 注意 `plans` / `asked` / `settled` 仍然是**库存**口径：它们答的是「库里
			* 存了多少条计划」，不是「你欠着几件事」。语义不同，没有一起改。
			*/
			const overdue = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE status = 'active' AND kind = 'plan' AND resolved_at IS NULL AND (expired_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?)) ${PLAN_PASS1}`).get(engine.now())["n"]);
			const asked = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND resolved_at IS NULL AND nudged_at IS NOT NULL`).get()["n"]);
			const settled = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND resolved_at IS NOT NULL`).get()["n"]);
			const extra = plans === 0 ? "" : `（${overdue} 条已到期${asked > 0 ? ` · ${asked} 条问过没结果` : ""}${settled > 0 ? ` · ${settled} 条已有结果` : ""}）`;
			info("计划与矛盾", `${plans} 条计划${extra} · ${disputed}/${total} 条待确认`);
			/*
			* 报出「下一步哪天动」。只说「1 条计划」等于什么都没说：用户装完看到的
			* 是一份静态清单，而这份清单的价值在于某个日子它会自己开口。等待一旦
			* 有了确切日期就变成可验证的承诺，没有日期就只是「好像记了点东西」。
			* 只报最近的一条，且只报还没收尾的 —— 已经办成或没办成的没什么要等。
			*/
			const next = db.prepare(`SELECT text, expires_at FROM facts WHERE ${live} AND kind = 'plan' AND resolved_at IS NULL AND expires_at IS NOT NULL ORDER BY expires_at ASC LIMIT 1`).get();
			if (next !== undefined) {
				const gap = engine.config.retrieval.planNudgeDays;
				const repeat = gap > 0 ? `，没回答就每 ${gap} 天再问一次` : "";
				info("下一步", `「${clip(String(next["text"]), 20)}」${when(next["expires_at"])} 到期，之后第一次对话就会问${repeat}`);
			}
		} catch (error) {
			bad("计划与矛盾", clip(String(error?.message ?? error), 140));
		}
		/*
		* Time coverage. The interesting number is not how many deadlines exist —
		* it is how many carry a phrase that the parser could not turn into a
		* window. Those render as "未定期限" while the user did say something, and
		* that gap is invisible everywhere else.
		*/
		try {
			const live = "status IN ('active','disputed')";
			/*
			* Plans only. Since v0.2.22 a deadline belongs to a promise, so a
			* non-plan row carrying a phrase is not a parsing gap — counting it as
			* one would report every 「今天我把车卖了」 as a failure.
			*/
			const total = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND expires_at IS NOT NULL`).get()["n"]);
			const ranged = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND expires_at IS NOT NULL AND due_from IS NOT NULL AND due_from < expires_at - 864e5`).get()["n"]);
			const pending = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND evidence LIKE '%pendingDue%'`).get()["n"]);
			const unparsed = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE ${live} AND kind = 'plan' AND expires_at IS NULL AND evidence LIKE '%ttlPhrase":"%'`).get()["n"]);
			if (total === 0 && unparsed === 0) info("时间", "还没有带期限的计划");
			else info("时间", `${total} 条计划有期限（${ranged} 条是区间）${pending > 0 ? ` · ${pending} 条时间待确认` : ""}${unparsed > 0 ? ` · ${unparsed} 条只记了原话没算出日期` : ""}`);
			/*
			* 上面几行只数计划，因为 v0.2.22 起窗口只挂计划（design §24.1）。
			* 「只数计划」的代价是看不见一个不该存在的状态：非计划行上还留着
			* `expires_at` / `expired_at`。它不是解析缺口，是口径变更前的存量行；
			* 而维护对 any TTL'd fact 都生效——到期会给它打上 `expired_at`，
			* `expiryFactor` 随后按半衰期减它的分，块里却照样印「(期限 …)」，
			* 它又不在计划区，永远不会来问。三处都看不见，所以这里单独数一次。
			*
			* 这一条刻意不加 `${live}`，也不只看 expires_at：它要的数就是清理语句
			* 会改的行数，多一个条件就会让「清完了还报」或「报 0 但块里还有」。
			*/
			const stray = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE kind <> 'plan' AND (expires_at IS NOT NULL OR due_from IS NOT NULL OR expired_at IS NOT NULL)`).get()["n"]);
			if (stray > 0) bad("时间", `${stray} 条非计划记忆仍带期限（应为 0）`, "口径变更前的存量行：清成 expires_at / due_from / expired_at = NULL、ttl = 'none' 即可，句子里那句时间原话留在 evidence.ttlPhrase");
		} catch (error) {
			bad("时间", clip(String(error?.message ?? error), 140));
		}
		try {
			const row = db.prepare("SELECT at FROM traces WHERE operation = 'recall' ORDER BY at DESC LIMIT 1").get();
			if (row === void 0) info("最近召回", "还没有召回记录（新库，或整合尚未触发）");
			else {
				const at = Number(row.at);
				const minutes = Math.round((engine.now() - at) / 6e4);
				info("最近召回", `${when(at)}（${minutes} 分钟前）`);
			}
		} catch (error) {
			bad("最近召回", clip(String(error?.message ?? error), 140));
		}
		/*
		* The block's real cost, next to the ceiling it is compared against.
		*
		* Without this row the only visible number is `retrieval.budgetTokens`, and
		* it reads like a promise: "I configured 2,000, so it carries 2,000". The
		* measured block is a third of that, and cutting the budget to 400 changes
		* it by two lines because `maxItems` is what actually bounds it. A number
		* that cannot move the behaviour should not be the only one on screen.
		*/
		try {
			const row = db.prepare("SELECT at, detail FROM traces WHERE operation = 'render' ORDER BY at DESC LIMIT 1").get();
			if (row === void 0) info("块用量", "还没有渲染记录（新库，或本轮尚未组装 prompt）");
			else {
				const detail = parseJson(asString$1(row["detail"], "{}"), {});
				const tokens = asNumber$1(detail["tokens"]);
				const budget = asNumber$1(detail["budget"]) || engine.config.retrieval.budgetTokens;
				const lines = asNumber$1(detail["lines"]);
				const share = budget > 0 ? Math.round((tokens / budget) * 100) : 0;
				const ceiling = `${tokens} / ${budget} token（${share}%），${lines} 行`;
				if (share >= 90) bad("块用量", `${ceiling} —— 触到预算上限，多出来的记忆进不了块`, "调大 retrieval.budgetTokens 或用 memory_search 取");
				else info("块用量", `${ceiling} —— 上限是 ${budget}，实际由 maxItems 与分区配额决定`);
			}
		} catch (error) {
			bad("块用量", clip(String(error?.message ?? error), 140));
		}
		/*
		* Whether the raw-turn index actually covers the raw turns.
		*
		* This is the one index whose absence is invisible: search falls back to a
		* shorter result, the model says 没有找到, and nothing in the log complains.
		* A store carried over from v5 gets its index filled by a `rebuild` in the
		* migration; if that rebuild ever fails silently, this row is where it
		* shows up. Two counts are enough to tell "indexed" from "empty".
		*/
		try {
			const turns = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM l0").get()["n"]);
			const indexed = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM l0_fts").get()["n"]);
			if (turns === 0) info("原话索引", "还没有对话");
			else if (indexed === 0) bad("原话索引", `0 / ${turns} 条 —— 原文在库里，但一条都没进索引`, "v5 升级到 v6 时重建索引没跑完。重启 DSH 会重试；仍然为 0 就复制一份 loom.db 留底后报问题。这期间 memory_search 搜不到原话。");
			else if (indexed < turns) info("原话索引", `${indexed} / ${turns} 条（有 ${turns - indexed} 条已被保留期清理）`);
			else info("原话索引", `${indexed} 条，与对话数一致`);
		} catch (error) {
			bad("原话索引", clip(String(error?.message ?? error), 140));
		}
	}
	const state = deps.health?.get(sessionId);
	const broken: string[] = [];
	let worstCount = 0;
	for (const label of ["persona", "hooks", "memory"]) {
		const entry = state?.[label];
		if (entry === void 0) continue;
		worstCount = Math.max(worstCount, entry.count);
		broken.push(`${label} 连续 ${entry.count} 次（${entry.error}）`);
	}
	if (broken.length === 0) ok("prompt 块", "本轮三块都读到了");
	else if (worstCount >= 3) bad("prompt 块", broken.join("；"), "库本身也许是好的：把上面 prompt 块的错误原文发给维护者。");
	else info("prompt 块", `${broken.join("；")}（未到 3 次，暂不告警）`);
	try {
		const root = engine.diaryMirror?.root;
		if (typeof root === "string" && root.length > 0) info("日记目录", root);
	} catch {}
	/*
	* 归档（v11）。只报计数、字节与区间，**不打印任何事件原文**：这份报告会
	* 进对话，贴一段原文进去等于绕过所有清除路径——归档是唯一保存原文的地方。
	* 缺口按「数据不在」报，无法归属按「数据在、但不知道是谁的」报，两件事不
	* 合并成一个数字。
	*/
	try {
		const archive = engine.archiveVerify({ digestCap: 500 });
		if (archive.events === 0) info("归档", config.archive.enabled ? "还没有事件" : "已关闭（archive.enabled=false）");
		else {
			const pairing = archive.tools.calls === 0 ? "—" : `${archive.tools.paired}/${archive.tools.calls}`;
			const detail = `${archive.events} 事件 · ${humanSize(archive.bytes)} · seq ${archive.seq.min}–${archive.seq.max} · 工具配对 ${pairing} · 无法归属 ${archive.unattributed}`;
			const lossy = archive.fidelity.truncated + archive.fidelity.unserializable;
			const thumb = lossy === 0 ? "" : ` · 非完整 ${lossy}（截断 ${archive.fidelity.truncated} / 无法序列化 ${archive.fidelity.unserializable}）`;
			if (archive.seq.count === 0 && archive.digest.mismatched.length === 0) info("归档", detail + thumb);
			else bad("归档", `${detail}${thumb} · 缺口 ${archive.seq.count} 处 · 摘要不符 ${archive.digest.mismatched.length} 条${archive.digest.capped ? "（只查了前 500 行）" : ""}`, "归档有缺口或摘要不符：缺口多半是 L0 被清理而归档没跟上，摘要不符说明行被改过。先复制一份 loom.db 留底再查。");
		}
	} catch (error) {
		info("归档", `读不到：${clip(String(error?.message ?? error), 120)}`);
	}
	/*
	* 压缩后端（ARC-02）。这一行必须**每次现查**，不能报「我们注册过」：插件
	* 被卸载、别人后来抢了槽位、或者我们压根没接管，用户看到的都必须是实际
	* 状态。`none` 不会被包装成 basic——没有压缩实现时，上下文满了就是满了。
	*/
	const compressor = arc02Report(engine.store, config, typeof deps.arc02 === "function" ? deps.arc02() : arc02StateOf(null));
	if (compressor.level === "bad") bad("压缩后端", compressor.detail, compressor.hint);
	else if (compressor.level === "ok") ok("压缩后端", compressor.detail);
	else info("压缩后端", compressor.detail);
	lines.push("", problems === 0 ? "结论：未发现故障 —— 库可读，三块 prompt 本轮都正常。" : `结论：发现 ${problems} 处问题。`);
	if (problems > 0) lines.push(`下一步：${hints.length > 0 ? [...new Set(hints)].slice(0, 2).map((hint) => hint.replace(/。$/u, "")).join("；") + "。" : "把这份报告整段发给维护者。"}`);
	return lines.join("\n");
}
/**
* Register the tools on the plugin context.
* @param ctx - plugin context providing `tools`.
* @param deps - engine and config.
*/
function registerTools(ctx, deps) {
	const readOnly = deps.config.testMode?.enabled === true && testModeOf(deps.config) === "eval";
	for (const definition of buildTools(deps)) {
		/*
		* Remember the exact object, not the name: the guard's `get()` returns
		* whatever the host stored, so identity is what separates "another
		* plugin took this name" from "we took it earlier in this process".
		*
		* 只读评测里注册的是包装后的对象，所以进 `OWN_TOOLS` 的必须是包装后的那个——
		* 放原对象进去，它会在冲突检查里被当成别人的工具。
		*/
		const registered = readOnly && !testReadAllowed(definition.name, deps.config.toolPrefix) ? testReadOnlyTool(definition, deps.config.toolPrefix) : definition;
		OWN_TOOLS.add(registered);
		ctx.tools.register(registered);
	}
}

