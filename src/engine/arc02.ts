/** arc02 的压缩后端状态。权威来源是 arc02StateOf 的记录初值与 arc02Describe 的
 *  四个出口；state 四值由 ARC02_* 常量承载。认不出第三方实现报 other，不猜成
 *  official-basic（把第三方说成官方和把 none 说成 basic 是同一种谎）。 */
type Arc02State = "official-basic" | "loom-arc02" | "none" | "other";
interface Arc02ProbeResult {
	state: Arc02State;
	occupant: string;
}
/** 每个插件上下文一条的记录。reason 是叙述字符串（含模板分支），刻意不闭合；
 *  backend / dispose / probe 是宿主对象的三个可空槽位。 */
interface Arc02Record {
	state: Arc02State;
	occupant: string;
	reason: string;
	since: number;
	backend: unknown;
	dispose: (() => void) | null;
	lastRefusal: string;
	/** 是否真的去抢过槽位；`probe` 是注册时绑的实时查询。 */
	attempted: boolean;
	probe: (() => Arc02ProbeResult) | null;
}
/**
* ARC-02：受限接管 `ctx.compaction`。
*
* 为什么是「接管」而不是「并排」：`ctx.compaction` 是单例服务，官方只允许
* 一个实现（`dsh-compaction` 的 `Load one implementation per context`）。
* 并排的第二条路是 `compaction/prune` + `surfaceOp`，但那条路要求我们自己
* 找时机调用，等于自带一个触发策略——本批明确不做。
*
* 为什么是「受限」：官方 basic 会压缩任何它认为够长的区间，包括归档里没有的、
* 被截断的、工具调用配了一半的。我们只压**能逐字取回**的区间：整段已进
* `arc_event`、`seq` 连续、`fidelity=exact`、工具调用与结果成对且都在段内、
* 删除状态明确、不跨当前 turn、不碰 surface 第 0 个节点。任一条件不满足就
* 停在那一条之前，把前缀交给它——没有安全前缀就返回 `null`，**不动 surface**。
*
* 代价写在明处：上下文真的溢出时，如果找不到安全区间，就没有任何压缩发生，
* 宿主会按上下文超限报错。这是「宁可少压，也不留下取不回来的洞」的代价，
* 不是 bug。`memory_doctor` 的「压缩后端」一行就是为了让这个状态可见。
*/
/** 官方 `compaction-basic` 占着槽位的状态。 */
const ARC02_OFFICIAL = "official-basic";
/** 本插件独占槽位的状态。 */
const ARC02_LOOM = "loom-arc02";
/** 槽位空着：没有任何压缩实现。 */
const ARC02_NONE = "none";
/** 槽位被别的实现占着（既不是 basic 也不是本插件）。 */
const ARC02_OTHER = "other";
/**
* 允许被卸载的事件类型。
*
* `system/message` 永远不在里面：surface 第 0 个节点是系统提示词，官方明确
* 只允许它被另一个 `system/message` 原地改写，不允许被压缩区间盖住。
* `request/header` 之类的日志事件本来就不在 surface 上。
*/
const ARC02_UNLOADABLE = /* @__PURE__ */ new Set(["user/message", "assistant/message", "tool/call", "tool/result"]);
/**
* 官方压缩指针的标记值，与 `@deepseek-ai/dsh-compaction` 的
* `COMPACT_CHECKPOINT_MARKER` 逐字相同。
*
* 不为这一个字符串加一条依赖：本产物对外只 import `schemastery` 与 `dsh-tools`，
* 多一条 peer 依赖就多一种装配失败；官方判定函数本身也只是
* `source.kind === "compact-checkpoint"`，没有别的逻辑。
*/
const ARC02_CHECKPOINT_KIND = "compact-checkpoint";
/**
* 这条 surface 事件是不是压缩指针。
*
* 指针是**派生物**：正文只是「这一段被换成了哪条引用」，不是谁说过的话。因此
* 它既不能成为下一次卸载的对象，也不能在取回时被当成历史内容重新展开——否则
* 每压一次就多一层 `A3 → A2 → A1`：原文都还在，但要跳好几次才取得到。
*
* 只认官方标记，不认文本：用户手打一句一模一样的「〔此处 … 已归档卸载：ref=A1〕」
* 仍是用户消息，仍可被卸载。层级按真实宿主取 `data.source`，同时兼容
* `data.message.source`（与 `arc02ToolDelta` 的口径一致）。
* @param event - one surface event.
* @returns whether it is a compaction checkpoint.
*/
function arc02IsCheckpoint(event) {
	if (event?.type !== "user/message") return false;
	return arc02IsCheckpointSource(event.data?.source ?? event.data?.message?.source);
}
/**
* 标记判定本身：只给 source 对象，用在取回时（那里只有解析出来的 data）。
* @param source - message source.
* @returns whether it carries the checkpoint marker.
*/
function arc02IsCheckpointSource(source) {
	return asString$1(source?.kind) === ARC02_CHECKPOINT_KIND;
}
/**
* 每个 context 的注册状态。
*
* 按 ctx 隔离而不是放模块级单例：一个进程里可能有多个 context（测试、
* 多 profile），共享一个状态会让 A 的 doctor 报 B 的后端。`WeakMap` 也保证
* 插件卸载后这份记录跟着 context 一起走。
*
* `memory_doctor` 报的是**实际**槽位状态，不是「我们以为自己注册了」：每次
* 报告都会重新 `ctx.get("compaction")` 看一眼。插件被卸载、或另一个插件在我们
* 之后抢了槽位，这一行必须跟着变，否则它就是一句假话。
*/
const ARC02_STATES = /* @__PURE__ */ new WeakMap();
/** The record for one context, created on first use. */
function arc02StateOf(ctx: unknown): Arc02Record {
	let record = typeof ctx === "object" && ctx !== null ? ARC02_STATES.get(ctx) : void 0;
	if (record === void 0) {
		record = {
			state: ARC02_NONE,
			occupant: "",
			reason: "not-registered",
			since: 0,
			backend: null,
			dispose: null,
			lastRefusal: "",
			/* 是否真的去抢过槽位；`probe` 是注册时绑的实时查询。 */
			attempted: false,
			probe: null
		};
		if (typeof ctx === "object" && ctx !== null) ARC02_STATES.set(ctx, record);
	}
	return record;
}
/**
* 槽位里现在是谁。
* @param ctx - plugin context.
* @returns the state name and the occupant's class name.
*/
function arc02Describe(ctx, record: Arc02Record): Arc02ProbeResult {
	let current;
	try {
		current = typeof ctx?.get === "function" ? ctx.get("compaction", false) : void 0;
	} catch {
		current = void 0;
	}
	if (current === void 0) return {
		state: ARC02_NONE,
		occupant: ""
	};
	const name = asString$1(current?.constructor?.name);
	if (record.backend !== null && current === record.backend) return {
		state: ARC02_LOOM,
		occupant: name.length > 0 ? name : "loom-arc02"
	};
	/*
	* 只认类名里的 `Basic`。认不出来就报 `other`，不猜成 `official-basic`：
	* 把第三方实现说成官方 basic，和把 `none` 说成 basic 是同一种谎。
	*/
	if (/basic/iu.test(name)) return {
		state: ARC02_OFFICIAL,
		occupant: name
	};
	return {
		state: ARC02_OTHER,
		occupant: name.length > 0 ? name : "anonymous"
	};
}
/** Record one state transition; `since` only moves when the state does. */
function arc02SetState(record: Arc02Record, state: Arc02State, occupant: string, reason: string): void {
	if (record.state !== state) record.since = Date.now();
	record.state = state;
	record.occupant = occupant;
	record.reason = reason;
}
/**
* 扫一遍日志，取三个和压缩相关的位置。
*
* `lock` 是未闭合的 `compaction/start`：官方用它当压缩锁，一次只允许一个事务。
* 失败的 close 会**故意**留下未配对的 start 把后续压缩锁住，所以这里只报告、
* 不自动清——替官方开锁比自己加锁更危险。
* @param session - harness session.
* @returns unmatched start seq (-1 when free), open turn seq and its number.
*/
function arc02Scan(session) {
	const state: { lock: number; turnSeq: number | null; turn: number | null } = {
		lock: -1,
		turnSeq: null,
		turn: null
	};
	if (typeof session?.snapshotEvents !== "function") return state;
	for (const event of session.snapshotEvents()) {
		if (event.type === "compaction/start") state.lock = event.seq;
		else if (event.type === "compaction/end") {
			if (state.lock >= 0) state.lock = -1;
		} else if (event.type === "turn/start") {
			state.turnSeq = event.seq;
			state.turn = asNumber$1(event.data?.turn, 0);
		} else if (event.type === "turn/end") {
			state.turnSeq = null;
			state.turn = null;
		}
	}
	return state;
}
/**
* 一条 surface 事件对「未闭合工具调用」的增减。
*
* 口径照官方 `toolPairingBalancedBefore/After`：调用数来自助手消息里的
* `tool-call` 内容块，`tool/result` 减一。不看 `tool/call` 事件——那是日志
* 事件，不在 surface 上，而且宿主不一定发。两种数据形状都认：真宿主把消息
* 包在 `data.message` 里，测试与旧数据可能直接放在 `data`。
* @param event - one surface event.
* @returns how many open calls it adds (or removes).
*/
function arc02ToolDelta(event) {
	if (event?.type !== "assistant/message") return 0;
	const content = event.data?.message?.content ?? event.data?.content;
	if (!Array.isArray(content)) return 0;
	return content.filter((block) => block?.type === "tool-call").length;
}
/**
* 切点之前已经有多少个未闭合调用。
* @param session - harness session.
* @param nodes - surface seqs.
* @param upto - exclusive index of the cut.
* @returns the open-call count, or -1 when a result has no call (corrupt).
*/
function arc02BalanceBefore(session, nodes, upto) {
	let pending = 0;
	for (let index = 0; index < upto; index++) {
		const event = session.eventAt(nodes[index]);
		if (event?.type === "tool/result") {
			pending -= 1;
			if (pending < 0) return -1;
		} else pending += arc02ToolDelta(event);
	}
	return pending;
}
/** Surface seqs in model-visible order. */
function arc02Nodes(session) {
	const nodes = session?.surface?.nodes;
	return Array.isArray(nodes) ? [...nodes] : [];
}
/**
* 一段事件的可读文本（取回时用，也用来估 token）。
*
* 只渲染模型真正看过的东西：用户/助手的正文、工具调用与结果。日志类事件
* （`turn/start`、`compaction/*`）不进正文——它们不是对话内容。
* @param type - event type.
* @param data - event payload.
* @returns one line, or "" when the event carries no readable content.
*/
function arc02Rendered(type, data) {
	if (type === "user/message") {
		/*
		* 指针不进正文：它是压缩的产物，不是谁说过的话。展开它只会让取回结果
		* 里多一句「上一段在 A4」，而 A4 一旦被删，那句话就是死链。
		* 指针行仍算进区间行数（完整性按行数核验），只是不渲染。
		*/
		if (arc02IsCheckpointSource(data?.source ?? data?.message?.source)) return "";
		const text = archiveTextOf(data?.content ?? data?.message?.content);
		return text.length === 0 ? "" : `用户：${text}`;
	}
	if (type === "assistant/message") {
		const content = data?.content ?? data?.message?.content;
		const text = archiveTextOf(content);
		/*
		* 工具调用块也要还原：它不在文本里，但它是助手这一轮实际做过的事。
		* 只留正文会让「取回」看起来像一句空话，而原文里明明有一次调用。
		*/
		const calls = Array.isArray(content) ? content.filter((block) => block?.type === "tool-call").map((block) => `〔工具调用 ${asString$1(block.toolName ?? block.name)}：${clip(asString$1(typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? null)), 300)}〕`) : [];
		const parts = [text, ...calls].filter((part) => part.length > 0);
		return parts.length === 0 ? "" : `助手：${parts.join("\n")}`;
	}
	if (type === "tool/call") {
		const args = typeof data?.arguments === "string" ? data["arguments"] : JSON.stringify(data?.arguments ?? null);
		return `〔工具调用 ${asString$1(data?.name)}：${clip(asString$1(args), 400)}〕`;
	}
	if (type === "tool/result") {
		const content = data?.message?.content;
		const text = archiveTextOf(content);
		return `〔工具结果：${clip(text.length > 0 ? text : asString$1(JSON.stringify(content ?? null)), 400)}〕`;
	}
	return "";
}
/**
* 选一段可以无损卸载的区间。
*
* 以 surface 位置为单位，从可卸载的第一条往后走，**遇到第一条不合格的就停**：
* 那样得到的永远是一个前缀，天然的「连续」，不需要在错误里再判一次连续性。
* 然后从尾部回退到一个完整的单位（助手回复或工具结果），避免把一问一答切开。
* @param session - harness session.
* @param store - the store (archive lives here).
* @param config - plugin config (`arc02` + `archive`).
* @param now - clock.
* @returns a plan, or `{ok:false, reason}`.
*/
function arc02Plan(session, store, config, now) {
	const refuse = (reason) => ({
		ok: false as const,
		reason
	});
	if (session === void 0 || store === void 0) return refuse("no-session");
	const nodes = arc02Nodes(session);
	if (nodes.length === 0) return refuse("no-surface");
	const scan = arc02Scan(session);
	if (scan.lock >= 0) return refuse("compaction-locked");
	const db = store.db;
	const sessionId = String(session.id);
	/*
	* 当前请求（最后一条 user/message）及其之后的一切都不动：那是宿主正在
	* 回答的这一轮，压掉它等于把问题删了。
	*/
	let boundary = -1;
	for (let index = nodes.length - 1; index >= 0; index--) if (session.eventAt(nodes[index])?.type === "user/message") {
		boundary = index;
		break;
	}
	if (boundary <= 0) return refuse("no-request");
	/*
	* 未闭合的 turn 同样整段保护。压缩是在 turn 里被调用的，单看「最后一条
	* user/message」不够：工具之间可能插了 assistant/message，那些也在进行中。
	*/
	if (scan.turnSeq !== null) for (let index = 0; index < nodes.length; index++) if (nodes[index] >= scan.turnSeq) {
		boundary = Math.min(boundary, index);
		break;
	}
	let start = session.eventAt(nodes[0])?.type === "system/message" ? 1 : 0;
	/*
	* 开头的指针直接跳过：它是上一次压缩留下的派生物，坐在位置 0、seq 却最新。
	* 不跳的话它会成为区间的第一个节点——而新的起点往往比它更老，于是
	* `[seqMin, seqMax]` 必然把指针圈进去，取回时又把它当历史内容吐出来，
	* 形成 A3→A2→A1 的套娃。跳过的只是**位置**，指针本身仍留在 surface 上。
	*/
	while (start < boundary && arc02IsCheckpoint(session.eventAt(nodes[start]))) start++;
	if (start >= boundary) return refuse("nothing-before-request");
	if (session.eventAt(nodes[start])?.type !== "user/message") return refuse("not-a-turn-start");
	/*
	* 一条一条按 seq 取，不按 `BETWEEN` 扫：surface 被替换过之后 seq 不再单调
	* （指针是新 seq，却坐在老位置），`BETWEEN nodes[start] AND nodes[boundary-1]`
	* 会漏掉夹在中间的老节点，把一段好区间报成「归档缺行」。
	*/
	const lookup = db.prepare("SELECT type, fidelity, identity_id, purge_at, body_bytes, body FROM arc_event WHERE session_id = ? AND seq = ?");
	const span = [];
	let refusal = "";
	for (let index = start; index < boundary; index++) {
		const seq = nodes[index];
		const event = session.eventAt(seq);
		if (event === void 0) {
			refusal = "surface-event-missing";
			break;
		}
		if (arc02IsCheckpoint(event)) {
			/*
			* 区间中途撞上指针就停：绝不跨越它继续卸载。
			* 正常流程里指针只出现在开头（每次压缩都把一段前缀换成一条指针），
			* 但别的后端留下的、或人工构造的指针可能落在中间；跨过去就意味着
			* 新引用把旧指针又归档了一次，正是本轮要断掉的链。
			*/
			refusal = "checkpoint-in-range";
			break;
		}
		if (!ARC02_UNLOADABLE.has(event.type)) {
			refusal = `not-unloadable:${event.type}`;
			break;
		}
		const row = lookup.get(sessionId, seq);
		if (row === void 0) {
			refusal = "archive-missing";
			break;
		}
		const fidelity = asString$1(row["fidelity"], ARCHIVE_EXACT);
		if (fidelity !== ARCHIVE_EXACT) {
			refusal = `fidelity:${fidelity}`;
			break;
		}
		if (asString$1(row["identity_id"]).length === 0) {
			refusal = "unowned";
			break;
		}
		const purgeAt = row["purge_at"];
		if (purgeAt !== null && asNumber$1(purgeAt) <= now) {
			refusal = "purge-due";
			break;
		}
		span.push(seq);
	}
	if (span.length === 0) return refuse(refusal.length > 0 ? refusal : "no-candidate");
	/*
	* 上限只截到完整单位：截在 user/message 或 tool/call 上会把一对拆开，
	* 那正是 DC-02 之后最容易被忽略的坏区间。
	*/
	const take = span.slice(0, Math.max(2, config.arc02.maxNodes));
	while (take.length > 0) {
		const type = session.eventAt(take[take.length - 1])?.type;
		if (type === "assistant/message" || type === "tool/result") break;
		take.pop();
	}
	if (take.length < Math.max(2, config.arc02.minNodes)) return refuse(take.length === 0 && refusal.length > 0 ? refusal : `below-min:${take.length}`);
	const first = take[0];
	const last = take[take.length - 1];
	/*
	* 日志区间用最小/最大 seq 表示，不用 surface 首尾：替换过的 surface 首尾
	* 可能一大一小。区间内 arc_event 必须**一条不少**——surface 上是模型看过的
	* 节点，日志里还有 turn/start 之类的非 surface 事件；少一条就意味着回放会
	* 断层，而断层在报告里和「这行被删了」长得一模一样。
	*/
	const seqMin = Math.min(...take);
	const seqMax = Math.max(...take);
	const covered = asNumber$1(db.prepare("SELECT COUNT(*) AS n FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ?").get(sessionId, seqMin, seqMax)["n"]);
	if (covered !== seqMax - seqMin + 1) return refuse(`seq-gap:${covered}/${seqMax - seqMin + 1}`);
	const damaged = db.prepare(`
    SELECT seq, fidelity, identity_id, purge_at FROM arc_event
    WHERE session_id = ? AND seq BETWEEN ? AND ?
      AND (fidelity <> 'exact' OR identity_id = '' OR (purge_at IS NOT NULL AND purge_at <= ?))
    LIMIT 1
  `).get(sessionId, seqMin, seqMax, now);
	if (damaged !== void 0) {
		const fidelity = asString$1(damaged["fidelity"], ARCHIVE_EXACT);
		return refuse(fidelity !== ARCHIVE_EXACT ? `fidelity:${fidelity}@${asNumber$1(damaged["seq"])}` : `damaged@${asNumber$1(damaged["seq"])}`);
	}
	/*
	* 工具配对，口径与官方一致：按 surface 顺序数未闭合调用，起点前必须是 0，
	* 终点后也必须是 0，中途不能出现负数（结果找不到调用）。
	*
	* 为什么不看 `arc_tool` 就够：`tool/call` 是日志事件、不在 surface 上，
	* 宿主不一定发；而 `tool/result` 是 surface 节点。只查 `arc_tool` 会在
	* 没有 call 事件的宿主上把每条结果都当成孤儿，把整段历史判成不可压。
	* `arc_tool` 只在它确实有行时做交叉核对（下面那段），是第二道闸，不是唯一依据。
	*/
	const openBefore = arc02BalanceBefore(session, nodes, start);
	if (openBefore !== 0) return refuse(openBefore < 0 ? "tool-result-without-call-before" : `tool-open-before:${openBefore}`);
	let pending = 0;
	for (const seq of take) {
		const event = session.eventAt(seq);
		if (event?.type === "tool/result") {
			pending -= 1;
			if (pending < 0) return refuse(`tool-result-without-call:${seq}`);
		} else pending += arc02ToolDelta(event);
	}
	if (pending !== 0) return refuse(`tool-open-after:${pending}`);
	for (const tool of db.prepare("SELECT call_seq, result_seq FROM arc_tool WHERE session_id = ? AND (call_seq BETWEEN ? AND ? OR result_seq BETWEEN ? AND ?)").all(sessionId, seqMin, seqMax, seqMin, seqMax)) {
		const callSeq = asNumber$1(tool["call_seq"]);
		const resultSeq = tool["result_seq"];
		if (resultSeq === null || resultSeq === void 0) return refuse(`tool-unpaired:${callSeq}`);
		if (callSeq < seqMin || asNumber$1(resultSeq) > seqMax) return refuse(`tool-split:${callSeq}-${asNumber$1(resultSeq)}`);
	}
	let bytes = 0;
	let tokens = 0;
	let identityId = "";
	for (const seq of take) {
		const row = lookup.get(sessionId, seq);
		/*
		* 指针行算进 `events`（完整性按区间行数核验，少一条就要报残缺），但不算
		* 体积：它没有被卸载，报进「已卸载约 N KB」就是虚报。
		*/
		if (!arc02IsCheckpoint(session.eventAt(seq))) {
			bytes += asNumber$1(row?.["body_bytes"]);
			tokens += estimateTokens(asString$1(row?.["body"]));
		}
		if (identityId.length === 0) identityId = asString$1(row?.["identity_id"]);
	}
	/*
	* 区间整段必须属于同一个身份：跨身份的区间一旦卸载，取回时按谁的权限判？
	* 归档里出现两个 identity 只可能是会话换了绑定，这时候宁可不压。
	*/
	if (asNumber$1(db.prepare("SELECT COUNT(DISTINCT identity_id) AS n FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ?").get(sessionId, seqMin, seqMax)["n"]) !== 1) return refuse("identity-mixed");
	return {
		ok: true as const,
		reason: "",
		sessionId,
		identityId,
		start: first,
		end: last,
		seqMin,
		seqMax,
		seqs: take,
		/*
		* `events` 是**日志事件数**，不是 surface 节点数：`tool/call` 这类
		* 非 surface 事件也在区间里，取回时要一起算。指针上写的、引用上记的、
		* 取回时校验的必须是同一个数，否则「5/4 条」会把一段好区间报成残缺。
		*/
		events: covered,
		bytes,
		tokens
	};
}
/** Fingerprint of a range: session, edges and every row's own digest. */
function arc02Digest(db, plan) {
	const parts = [plan.sessionId, String(plan.seqMin), String(plan.seqMax)];
	for (const row of db.prepare("SELECT digest FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq").all(plan.sessionId, plan.seqMin, plan.seqMax)) parts.push(asString$1(row["digest"]));
	return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}
/**
* 指针文本，会作为 checkpoint 消息进上下文。
*
* 两行，第一行说清「这里少了什么、怎么拿回来」，第二行给恢复引用。不写
* 摘要——本批不做摘要，写一段没把握的概述比不写更糟。
* @param refId - `arc_ref` row id.
* @param plan - the unloaded range.
* @returns the model-facing text.
*/
function arc02PointerText(refId, plan) {
	return `〔此处 ${plan.events} 条事件（约 ${Math.max(1, Math.round(plan.bytes / 1024))} KB）已归档卸载：ref=A${refId}〕\n原文没有删除，需要逐字核对时用 memory_expand(ref="A${refId}") 取回。`;
}
/** The checkpoint user message; `compact-checkpoint` is the official marker. */
function arc02PointerMessage(text, compactionId) {
	return {
		content: [{
			type: "text",
			text
		}],
		source: {
			kind: "compact-checkpoint",
			compactionId
		}
	};
}
/**
* 写恢复引用，再把区间换成一条指针。
*
* 顺序不能换：**引用必须先落库**。反过来的话，`surfaceOp` 提交成功、引用写失败
* 的那一刻，上下文里就有一个谁都打不开的洞——归档还在，但没人知道它对应哪一段。
* 引用写了而指针没写只是多一行孤儿，doctor 报得出来，也删得掉。
* @param session - harness session.
* @param store - the store.
* @param config - plugin config.
* @param plan - eligible range.
* @param now - clock.
* @param turn - owning turn number, or null for a standalone transaction.
* @returns the reference id and the official-shaped result.
*/
function arc02Unload(session, store, config, plan, now, turn) {
	const db = store.db;
	const digest = arc02Digest(db, plan);
	const previous = db.prepare("SELECT id FROM arc_ref WHERE session_id = ? AND start_seq = ? AND end_seq = ?").get(plan.sessionId, plan.seqMin, plan.seqMax);
	let refId;
	if (previous !== void 0) {
		refId = asNumber$1(previous["id"]);
		db.prepare(`
      UPDATE arc_ref SET identity_id = ?, state = 'active', events = ?, bytes = ?, digest = ?,
        created_at = ?, last_read_at = NULL, reason = ''
      WHERE id = ?
    `).run(plan.identityId, plan.events, plan.bytes, digest, now, refId);
	} else refId = asNumber$1(db.prepare(`
      INSERT INTO arc_ref (session_id, identity_id, start_seq, end_seq, events, bytes, digest, state, reason, created_at, last_read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '', ?, NULL)
      RETURNING id
    `).get(plan.sessionId, plan.identityId, plan.seqMin, plan.seqMax, plan.events, plan.bytes, digest, now)["id"]);
	const compactionId = randomUUID();
	const text = arc02PointerText(refId, plan);
	let startEvent;
	let summaryEvent;
	let pointer;
	try {
		startEvent = session.append("compaction/start", {
			compactionId,
			turn
		});
		summaryEvent = session.append("compaction/summary", {
			compactionId,
			summary: [{
				type: "text",
				text
			}],
			shadowedRange: {
				start: plan.start,
				end: plan.end
			},
			shadowedSeqs: [...plan.seqs],
			shadowedTokenCount: plan.tokens,
			provider: "",
			model: ""
		});
		pointer = session.append("user/message", arc02PointerMessage(text, compactionId), {
			surfaceOp: {
				op: "replace",
				startSeq: plan.start,
				endSeq: plan.end
			},
			sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...plan.seqs]
		});
	} catch (error) {
		/*
		* 官方没有回滚：已经 append 的事件收不回来。能做的只有两件——把引用标成
		* 失效（否则它指向一段根本没卸下的区间），以及尽力补一个带 error 的
		* close，不让这个事务把后续压缩永远锁住。
		*/
		const reason = clip(String(error?.message ?? error), 160);
		try {
			db.prepare("UPDATE arc_ref SET state = 'invalid', reason = ? WHERE id = ?").run(`commit-failed:${reason}`, refId);
		} catch {}
		try {
			session.append("compaction/end", {
				compactionId,
				turn,
				error: reason
			});
		} catch {}
		throw error;
	}
	const result = {
		compactionId,
		startSeq: startEvent.seq,
		summarySeq: summaryEvent.seq,
		endSeq: -1,
		summary: [{
			type: "text",
			text
		}],
		shadowedRange: {
			start: plan.start,
			end: plan.end
		},
		shadowedSeqs: [...plan.seqs],
		shadowedTokenCount: plan.tokens
	};
	try {
		const endEvent = session.append("compaction/end", {
			compactionId,
			turn
		});
		result.endSeq = endEvent.seq;
	} catch (error) {
		/*
		* 到这里 surface 已经换了，报「失败」是假话，报「成功」也假——锁没关。
		* 抛出去，让 /compact 显示 commit 阶段失败，同时 doctor 的锁检查会
		* 看到未配对的 start，下一次压缩会被拒（官方语义）。
		*/
		throw new Error(`memory-loom: 区间已卸载（ref=A${refId}），但关闭事务失败：${clip(String(error?.message ?? error), 120)}`);
	}
	return {
		refId,
		result
	};
}
/**
* 按引用取回原文。
*
* 只读。官方没有「把一条指针展开回 N 个节点」的操作，`replace` 是 N→1；
* 想在 turn 中途把原文 append 回 surface，等于往对话里插一轮新的用户消息，
* 风险高于收益（见 docs/arc02.md）。所以恢复的产品形态是「按引用原样取回」，
* 重复取回是幂等的——不会重复注入，也不会第二次改 surface。
* @param store - the store.
* @param identityId - who is asking; another identity's ref is reported as absent.
* @param ref - `A<id>`.
* @returns body shaped like `HookIndex.body`.
*/
function arc02Body(store, identityId: string, ref: unknown): BodyEnvelope {
	if (typeof store?.db?.prepare !== "function") return {
		ok: false,
		reason: `无法识别的编号：${ref}`
	};
	const match = /^#?\s*A\s*#?(\d+)$/iu.exec(String(ref ?? ""));
	if (match === null) return {
		ok: false,
		reason: `无法识别的编号：${ref}`
	};
	const id = Number(match[1]);
	const row = store.db.prepare("SELECT * FROM arc_ref WHERE id = ?").get(id);
	/*
	* 不是自己的引用，报「没有」而不是「无权」：后一句等于承认这段对话存在。
	*/
	if (row === void 0 || asString$1(row["identity_id"]) !== identityId) return {
		ok: false,
		reason: `没有这个引用：${ref}（可能已被删除）`
	};
	if (asString$1(row["state"]) === "invalid") return {
		ok: false,
		reason: `A${id} 已失效：${asString$1(row["reason"], "区间不可逐字恢复")}`
	};
	const sessionId = asString$1(row["session_id"]);
	const from = asNumber$1(row["start_seq"]);
	const to = asNumber$1(row["end_seq"]);
	const rows = store.db.prepare("SELECT seq, type, body, fidelity FROM arc_event WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq").all(sessionId, from, to);
	const expected = asNumber$1(row["events"]);
	if (rows.length !== expected) return {
		ok: false,
		reason: `A${id} 的原文不完整（${rows.length}/${expected} 条），不再返回`
	};
	const parts: string[] = [];
	let pointers = 0;
	for (const event of rows) {
		if (asString$1(event["fidelity"], ARCHIVE_EXACT) !== ARCHIVE_EXACT) return {
			ok: false,
			reason: `A${id} 里有无法逐字恢复的事件（fidelity=${asString$1(event["fidelity"])}）`
		};
		let data;
		try {
			data = JSON.parse(asString$1(event["body"]));
		} catch {
			return {
				ok: false,
				reason: `A${id} 的第 ${asNumber$1(event["seq"])} 条读不出来（body 不是合法 JSON）`
			};
		}
		/*
		* 指针行照旧参与完整性核对（`rows.length` 已与 `events` 对上），但不展开：
		* 它指向的是一段更早的归档，展开只会得到一句「上一段在 A4」，而 A4 可能
		* 已经被删。这里只数一下，好在标题里说清少了几条、为什么少。
		*/
		if (asString$1(event["type"]) === "user/message" && arc02IsCheckpointSource(data?.source ?? data?.message?.source)) {
			pointers++;
			continue;
		}
		const line = arc02Rendered(asString$1(event["type"]), data);
		if (line.length > 0) parts.push(line);
	}
	if (parts.length === 0) return {
		ok: false,
		reason: pointers > 0 ? `A${id} 里只有归档指针，没有可读的对话内容` : `A${id} 里没有可读的对话内容（只有日志事件）`
	};
	const text = parts.join("\n\n");
	try {
		store.db.prepare("UPDATE arc_ref SET last_read_at = ? WHERE id = ?").run(Date.now(), id);
	} catch {}
	return {
		ok: true,
		kind: "archive",
		label: pointers === 0 ? `已卸载区间 A${id}（${rows.length} 条事件）` : `已卸载区间 A${id}（${rows.length} 条事件，其中 ${pointers} 条归档指针未展开）`,
		text,
		chars: text.length,
		at: null
	};
}
/** Count refs by state; never throws (doctor must degrade, not explode). */
function arc02RefStats(store) {
	const stats = {
		active: 0,
		invalid: 0,
		total: 0
	};
	try {
		for (const row of store.db.prepare("SELECT state, COUNT(*) AS n FROM arc_ref GROUP BY state").all()) {
			const n = asNumber$1(row["n"]);
			const state = asString$1(row["state"]);
			stats.total += n;
			if (state === "active") stats.active += n;
			else if (state === "invalid") stats.invalid += n;
		}
	} catch {}
	return stats;
}
/**
* 归档被清理之后，把不再完整的引用标成失效。
*
* 不删行：doctor 要能说「这里曾经有一段取不回来了」。真正的删除只发生在
* 按身份清除（`purgeArchiveForIdentity`）——那是用户的删除请求，引用跟着走。
* @param db - connection.
*/
function arc02InvalidateStaleRefs(db) {
	try {
		db.prepare(`
      UPDATE arc_ref SET state = 'invalid', reason = 'archive-cleared'
      WHERE state = 'active'
        AND (SELECT COUNT(*) FROM arc_event e
             WHERE e.session_id = arc_ref.session_id
               AND e.seq BETWEEN arc_ref.start_seq AND arc_ref.end_seq) <> arc_ref.events
    `).run();
	} catch {}
}
/** One line saying why there is no backend, in words an operator can act on. */
function arc02ReasonText(reason) {
	if (reason === "disabled") return "arc02.enabled=false";
	if (reason === "take-over-off") return "arc02.takeOver=false";
	if (reason === "archive-off") return "归档关闭，没有可逐字取回的原文";
	if (reason === "unsupported-host") return "宿主没有 provide/effect，接不上服务";
	if (reason === "pending-register") return "注册已排期，下一拍生效";
	if (reason === "plugin-disposed") return "插件已卸载";
	return reason.length > 0 ? reason : "未注册";
}
/**
* 报告用的实时状态。
*
* `record` 是「我们做过什么」，`ctx.get("compaction")` 是「槽位里现在是谁」。
* 注册是延后一拍完成的，这两者在一段时间里天然不一致：这一拍还没跑、注册
* 失败、插件刚被卸载、别的实现抢先落座。doctor 只能报后者——报前者等于把
* 「打算注册」说成「已经接管」。
* @param record - per-context record.
* @returns the live state, or null when no registration was ever attempted.
*/
function arc02Live(record: Arc02Record): Arc02ProbeResult | null {
	if (record.attempted !== true || typeof record.probe !== "function") return null;
	try {
		return record.probe();
	} catch {
		return null;
	}
}
/** The doctor's line about the backend and the refs. */
function arc02Report(store, config, record: Arc02Record) {
	const live = arc02Live(record);
	const state = live === null ? record.state : live.state;
	const occupant = live === null ? record.occupant : live.occupant;
	/*
	* 登记与实际不一致时说出来，但不重写状态：状态永远跟随槽位，这半句只是
	* 告诉运维「记录里曾经是另一个值」，免得日志和 doctor 对不上时没人解释。
	* 待注册那一拍不算漂移——那时候记录本来就还没有结果可报。
	*/
	const drift = live !== null && live.state !== record.state && record.reason !== "pending-register" ? ` · 登记值=${record.state}` : "";
	const refs = arc02RefStats(store);
	const counted = refs.total === 0 ? "还没有卸载记录" : `已卸载 ${refs.active} 段${refs.invalid > 0 ? ` · 失效 ${refs.invalid} 段（原文不完整，取不回来）` : ""}`;
	/*
	* 我们记着「已接管」，槽位里却不是我们了：被别的实现顶掉，或者被注销。
	* 这两种都不是「说好不提供」，而是压缩在我们以为有的时候静默消失；而且
	* 不能因为「另外有人在做」就降成 info——那是别人的压缩，不是我们这套
	* 「只卸载可逐字取回区间」的。所以单独报坏，不并进下面几条。
	*/
	if (record.state === ARC02_LOOM && state !== ARC02_LOOM) return {
		level: "bad",
		detail: `登记值是 loom-arc02，槽位里现在是 ${state === ARC02_NONE ? "空" : occupant.length > 0 ? occupant : state} —— 接管已失效，此刻起按当前实现压缩`,
		hint: "注册不是永久的：后加载的插件会顶掉槽位。重载本插件，或把压缩配置排在同一 profile 的后面，再跑一次 memory_doctor。"
	};
	if (state === ARC02_LOOM) {
		const why = asString$1(record.lastRefusal).length === 0 ? "" : ` · 上次拒绝：${record.lastRefusal}`;
		return {
			level: "ok",
			detail: `loom-arc02（本插件接管，只卸载已完整归档的区间）· ${counted}${why}${drift}`
		};
	}
	if (state === ARC02_OFFICIAL) return {
		level: "info",
		detail: `official-basic（${occupant} 占用槽位，本插件未接管）${drift}`
	};
	if (state === ARC02_OTHER) return {
		level: "info",
		detail: `其他实现（${occupant} 占用槽位，本插件未接管）${drift}`
	};
	/*
	* 注册排在下一拍、还没跑：此刻槽位确实是空的，但这不是故障，也不该报成
	* 「已接管」。正常启动只在这个窗口里看到它。
	*/
	if (record.reason === "pending-register") return {
		level: "info",
		detail: `none（注册已排期，下一拍生效；此刻槽位是空的）${drift}`
	};
	/*
	* `none` 分三种：说好不提供（配置 / 归档关掉）、宿主根本没有这套接口、
	* 以及**打算提供却没成**（注册抛错、被别人抢先）。
	*
	* 第二种归 info。`unsupported-host` 的来源只有一个：`typeof ctx.provide`
	* 不是函数——也就是宿主没有这套服务，测试替身就是这样。插件没有任何可补
	* 救的动作，把它报成 `✗`，一个健康库就会带着「发现 1 处问题」交付，真正的
	* 注册失败反而沉在这行噪声里。
	*
	* 这条降级**只给「能力不存在」，不给「能力在但没成」**：`pending-register`
	* 走上面那条自己的分支（槽位空是正常的，但也不能说成已接管）；
	* `register-failed:` 仍是 bad——宿主给了接口，我们调用了，调用失败。
	*/
	const hostGap = record.reason === "unsupported-host";
	const deliberate = !config.arc02.enabled || record.reason === "take-over-off" || record.reason === "archive-off" || record.reason === "disabled";
	if (hostGap) return {
		level: "info",
		detail: "none —— 宿主没有提供 provide/effect 接口，本插件无法注册压缩后端（这不是插件故障）；上下文满时不会有压缩发生"
	};
	if (deliberate) return {
		level: "info",
		detail: `none（${arc02ReasonText(record.reason)}；本插件不提供压缩）`
	};
	const failed = record.reason.startsWith("register-failed:");
	return {
		level: "bad",
		detail: `none —— 没有任何压缩实现（${arc02ReasonText(record.reason)}），上下文满时不会有压缩发生${drift}`,
		hint: failed ? "宿主接口在，但注册调用抛错：先确认槽位里是不是已经有另一个压缩实现，再按 docs/arc02.md 第 5 节处理。" : "先看 profile 里 compaction-basic 是不是被 disabled 了却也没让本插件接管；按 docs/arc02.md 第 5 节恢复，或把 arc02.enabled 设为 true。"
	};
}
/**
* 后端本体。
*
* 三个入口语义与官方一致，唯一区别是选区间：官方按长度/压力选，我们按
* 「能不能逐字取回」选。选不出就 `null`，一个字节都不写。
* @param engine - memory engine.
* @param config - plugin config.
* @param logger - plugin logger.
* @returns a `CompactionEngine`-shaped service (structurally, not by subclass).
*/
function arc02Backend(engine, config, logger, record) {
	const attempt = (session, turn, label) => {
		const plan = arc02Plan(session, engine.store, config, engine.now());
		if (!plan.ok) {
			/*
			* 只在**原因变了**的时候记一行。自动路径每一步都可能被问一次，
			* 不做事还每步刷一条日志，等于把真正有用的那一条淹掉。
			*/
			if (record.lastRefusal !== plan.reason) {
				record.lastRefusal = plan.reason;
				logger.info(`memory-loom: ${label} 不压缩（${plan.reason}）`);
			}
			return null;
		}
		record.lastRefusal = "";
		return arc02Unload(session, engine.store, config, plan, engine.now(), turn);
	};
	return {
		/**
		* 宿主的自动路径。不自建触发策略：只在宿主已经决定要压的时候，压一段
		* 我们确定取得回来的前缀；没有就返回 null，让宿主按上下文超限处理。
		*/
		async compactIfNeeded(agent, _trigger, signal) {
			const session = agent?.session;
			const scan = arc02Scan(session);
			if (scan.turnSeq === null) return null;
			signal?.throwIfAborted?.();
			const done = attempt(session, scan.turn, "自动压缩");
			return done === null ? null : done.result;
		},
		/**
		* `/compact` 的显式路径。官方要求这里在没有打开 turn 时用 `turn: null`，
		* 有打开 turn 时按 busy 处理——照做，不自己发明宽容。
		*/
		async compactNow(agent, signal) {
			const session = agent?.session;
			const scan = arc02Scan(session);
			if (scan.turnSeq !== null) throw new Error("manual compaction: the session already has an open turn");
			signal?.throwIfAborted?.();
			const done = attempt(session, null, "手动压缩");
			return done === null ? null : done.result;
		},
		/**
		* 指定区间。只接受与自动选择**完全一致**的区间：调用方给的范围如果
		* 不是我们算出来的那一段，说明它想压一段我们没把握恢复的历史，拒绝。
		*/
		async compactRegion(start, end, agent, signal) {
			const session = agent?.session;
			const scan = arc02Scan(session);
			const nodes = arc02Nodes(session);
			const startIdx = nodes.indexOf(start);
			const endIdx = nodes.indexOf(end);
			if (startIdx === -1 || endIdx === -1) throw new Error(`compactRegion: range ${start}–${end} is not on the surface`);
			if (startIdx > endIdx) throw new Error(`compactRegion: start seq ${start} is after end seq ${end} on the surface`);
			signal?.throwIfAborted?.();
			const plan = arc02Plan(session, engine.store, config, engine.now());
			if (!plan.ok) throw new Error(`compactRegion: refusing to compact (${plan.reason})`);
			if (plan.start !== start || plan.end !== end) throw new Error(`compactRegion: only the leading recoverable range can be unloaded (asked ${start}–${end}, safe range ${plan.start}–${plan.end})`);
			const done = arc02Unload(session, engine.store, config, plan, engine.now(), scan.turnSeq === null ? null : scan.turn);
			return done.result;
		}
	};
}
/**
* 注册后端。
*
* 在下一个宏任务里注册，不在 `apply` 里同步注册：加载顺序不该决定谁拿到槽位。
* 官方 `compaction-basic` 和本插件谁先 apply 取决于 profile 里的顺序，如果同步
* 抢注，先加载的那一方会让后加载的抛错——那正是「靠加载顺序抢占服务」，明确禁止。
* 延后一拍之后，槽位里已经有谁就是谁；空着才轮到我们。
* @param ctx - plugin context.
* @param deps - engine and config.
* @param logger - plugin logger.
*/
function arc02Register(ctx, deps, logger) {
	const { engine, config } = deps;
	const settings = config.arc02;
	const record = arc02StateOf(ctx);
	/*
	* 绑一个「现在槽位里是谁」的探针给 doctor 用。它不是私有 API：`ctx.get` 是
	* 公开的服务查询，和注册用同一个名字，不需要知道任何实现细节。没走到注册
	* 那一步（配置关闭）时 `attempted` 保持 false，doctor 用记录值，不会因为
	* 槽位里恰好有 basic 就把「我们不提供」说成「已被占用」。
	*/
	record.probe = () => arc02Describe(ctx, record);
	// 已经拿过槽位就不再抢：重复 apply 时第二次 `provide` 必然抛错，而错误信息
	// 会被误读成「注册失败」。
	if (typeof record.dispose === "function") return;
	if (!settings.enabled) {
		arc02SetState(record, ARC02_NONE, "", "disabled");
		return;
	}
	if (!settings.takeOver) {
		const found = arc02Describe(ctx, record);
		arc02SetState(record, found.state, found.occupant, "take-over-off");
		return;
	}
	if (!config.archive.enabled) {
		const found = arc02Describe(ctx, record);
		arc02SetState(record, found.state, found.occupant, "archive-off");
		return;
	}
	if (typeof ctx.provide !== "function" || typeof ctx.get !== "function" || typeof ctx.effect !== "function") {
		arc02SetState(record, ARC02_NONE, "", "unsupported-host");
		return;
	}
	const backend = arc02Backend(engine, config, logger, record);
	record.attempted = true;
	arc02SetState(record, ARC02_NONE, "", "pending-register");
	let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
		timer = null;
		const found = arc02Describe(ctx, record);
		if (found.state !== ARC02_NONE) {
			arc02SetState(record, found.state, found.occupant, "occupied");
			logger.info(`memory-loom: 压缩后端已被 ${found.occupant.length > 0 ? found.occupant : found.state} 占用，ARC-02 不接管`);
			return;
		}
		try {
			const dispose = ctx.provide("compaction", backend);
			/*
			* 身份只在 `provide` 返回之后才写进记录：先写的话，`provide` 抛错时
			* `arc02Describe` 会把这个**没坐上去**的对象当成自己，从而把别人的
			* 槽位（或空槽位）报成 `loom-arc02`。
			*/
			record.backend = backend;
			record.dispose = typeof dispose === "function" ? dispose : null;
			arc02SetState(record, ARC02_LOOM, "loom-arc02", "registered");
			logger.info("memory-loom: ARC-02 接管压缩后端（只卸载已完整归档、可逐字取回的区间）");
		} catch (error) {
			const after = arc02Describe(ctx, record);
			arc02SetState(record, after.state, after.occupant, `register-failed:${clip(String(error?.message ?? error), 120)}`);
			logger.warn(`memory-loom: ARC-02 注册压缩后端失败，保持 ${after.state}：${clip(String(error?.message ?? error), 160)}`);
		}
	}, 0);
	timer.unref?.();
	ctx.effect(() => () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		if (typeof record.dispose === "function") try {
			record.dispose();
		} catch {}
		record.dispose = null;
		record.backend = null;
		arc02SetState(record, ARC02_NONE, "", "plugin-disposed");
	}, "memory-loom:arc02");
}
