/**
* Raw session events, kept for replay (v11).
*
* Why this is a separate set of tables instead of a column on `l0`: L0 holds
* two roles only (`user` / `assistant`), has no slot for a tool call's id or
* arguments, stores text after `redactSecrets` and the per-message cap, and is
* consumed by consolidation. An archive that reuses it inherits all four
* limits, and the first one alone makes tool traffic unstorable.
*
* The contract is narrower than "lossless", and the difference matters:
* `JSON.stringify` / `JSON.parse` round-trips the *structure* of plain JSON
* values (same keys, same nesting, same array order), not the bytes — not
* whitespace, not key order, not `1e3` vs `1000`. But "stringify didn't throw"
* is **not** proof of that: it silently turns `Map`/`Set` into `{}`, drops
* object members whose value is `undefined`, turns array holes and
* `NaN`/`Infinity` into `null`, `Date` into a string and `-0` into `0`, and it
* throws on `BigInt` and cycles. So `exact` is only written after
* `archiveSerialize` has verified the round trip value by value; everything
* else is stored as `unserializable` with the reason instead of pretending.
* `exportSession` is the only reader that emits original text.
*/

/** `fidelity` values. Only `exact` rows take part in the round-trip check. */
const ARCHIVE_EXACT = "exact";
const ARCHIVE_TRUNCATED = "truncated";
const ARCHIVE_UNSERIALIZABLE = "unserializable";

/**
* The speaker a type belongs to.
*
* Derived from the type, never from the content: content can say anything
* ("I am the user"), the event type is protocol. Unknown types get `null`
* rather than a guess — a wrong role here is the exact failure D1-F3 spent
* three rounds removing from the fact path.
* @param type - event type.
* @returns role name, or null.
*/
function archiveRoleOf(type: string) {
	if (type === "user/message") return "user";
	if (type === "assistant/message") return "assistant";
	if (type === "tool/call" || type === "tool/result") return "tool";
	if (type === "system/message") return "system";
	if (type === "developer/message") return "developer";
	return null;
}
/**
* The tool call id an event carries.
*
* `tool/call` uses `data.callId`; `tool/result` carries it inside the model
* message (`data.message.toolCallId`). Reading `data.callId` on a result is the
* mistake that produces "every result is an orphan".
* @param type - event type.
* @param data - event payload.
* @returns the call id, or null.
*/
function archiveCallIdOf(type: string, data: { callId?: unknown; message?: { toolCallId?: unknown } }) {
	if (type === "tool/call") return typeof data?.callId === "string" ? data.callId : null;
	if (type === "tool/result") return typeof data?.message?.toolCallId === "string" ? data.message.toolCallId : null;
	return null;
}
/**
* Text of a model-visible content array, for comparing L0 against the archive.
* @param content - content blocks.
* @returns concatenated text.
*/
function archiveTextOf(content: unknown) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => block?.type === "text" ? asString$1(block["text"]) : "").join("");
}
/**
* Which identity a session's events belong to, and when they expire.
*
* Rules, in this order:
* 1. The session's own binding wins and is never replaced by `master`. If the
*    identity row is gone, the binding is still what the log says — writing
*    someone else's turns under `master` is worse than leaving a dangling id.
* 2. A session with no binding yet uses `master` and does **not** create the
*    binding here: that stays `recordMessage`'s job, so capture does not change
*    when `sessions` rows appear.
* 3. No `master` row at all (corrupt store) → `''`, which every reader treats
*    as "present, owner unknown" instead of inventing an owner.
*
* `purge_at` takes the earliest non-null candidate: the visitor deadline counted
* from the event's own time (not from now — a replay of an old event must land
* on the same deadline), and the identity's own scheduled deletion.
* @param store - the store.
* @param sessionId - harness session id.
* @param at - event time.
* @param config - engine config.
* @returns identity id (possibly empty) and purge deadline.
*/
function archiveIdentityFor(store: InstanceType<typeof MemoryStore>, sessionId: string, at: number, config: EngineConfig) {
	const session = store.getSession(sessionId);
	const identity = session === void 0 ? store.getIdentity(MASTER_ID) : store.getIdentity(session.identityId);
	const identityId = session === void 0 ? identity?.id ?? "" : session.identityId;
	const visitorDeadline = identity?.role === "visitor" ? at + config.roles.visitorPurgeHours * 36e5 : null;
	const ownDeadline = typeof identity?.purgeAt === "number" ? identity.purgeAt : null;
	const deadlines = [visitorDeadline, ownDeadline].filter((value) => typeof value === "number");
	return {
		identityId,
		purgeAt: deadlines.length === 0 ? null : Math.min(...deadlines)
	};
}
/** sha256 over the fields that define an event's identity. */
function archiveDigestOf(type: string, seq: number, time: number, ignorable: number, body: string) {
	return createHash("sha256").update(`${type}\u0000${seq}\u0000${time}\u0000${ignorable}\u0000${body}`).digest("hex");
}
/** One-line reason for a serialization failure, safe to log and to store. */
function archiveReasonOf(error) {
	return clip(String(error?.message ?? error), 160);
}
/** Depth limit for the two structural walks: beyond it nothing is provable. */
const ARCHIVE_JSON_MAX_DEPTH = 64;
/**
* The first place JSON would change the value, as a short reason; `""` means
* the value survives a round trip unchanged.
*
* This is not defensive coding, it is the definition of `exact`. None of these
* cases throw: `Map`/`Set` become `{}`, an object member holding `undefined`
* disappears, `NaN`/`Infinity` become `null`, `Date` becomes a string, `-0`
* becomes `0`. Any one of them means `body` cannot rebuild the original value,
* so labelling the row `exact` would be a lie — and ARC-02 would unload a range
* whose text it cannot reproduce.
* @param value - the value about to be serialized.
* @param seen - objects on the current path (cycle detection, not a global set:
*   the same object appearing twice is not a cycle).
* @param depth - current depth.
* @returns empty string, or a short reason safe to store in the audit log.
*/
function archiveJsonLossOf(value, seen = new Set(), depth = 0): string {
	if (depth > ARCHIVE_JSON_MAX_DEPTH) return "depth";
	const kind = typeof value;
	if (kind === "string" || kind === "boolean") return "";
	if (kind === "number") {
		if (!Number.isFinite(value)) return "number:non-finite";
		return Object.is(value, -0) ? "number:-0" : "";
	}
	if (kind !== "object") return kind;
	if (value === null) return "";
	if (seen.has(value)) return "cycle";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			// 空位（`[,1]` 的第一个元素）会被写成 `null`，长度却不变。
			for (let index = 0; index < value.length; index++) {
				if (!(index in value)) return "array:hole";
				const loss = archiveJsonLossOf(value[index], seen, depth + 1);
				if (loss.length > 0) return loss;
			}
			// 数组上的非下标属性 JSON 一个都不写。
			if (Object.keys(value).length !== value.length) return "array:extra";
			return "";
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) {
			if (value instanceof Map) return "map";
			if (value instanceof Set) return "set";
			if (value instanceof Date) return "date";
			if (value instanceof RegExp) return "regexp";
			if (value instanceof Error) return "error";
			if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "binary";
			const name = value?.constructor?.name;
			return `class:${typeof name === "string" && name.length > 0 ? name : "anonymous"}`;
		}
		if (typeof value.toJSON === "function") return "toJSON";
		for (const key of Object.keys(value)) {
			const loss = archiveJsonLossOf(value[key], seen, depth + 1);
			if (loss.length > 0) return loss;
		}
		for (const symbol of Object.getOwnPropertySymbols(value)) if (Object.prototype.propertyIsEnumerable.call(value, symbol)) return "symbol-key";
		return "";
	} finally {
		seen.delete(value);
	}
}
/**
* Whether two values have the same JSON structure.
*
* The second half of the proof: the loss scan knows the known traps, this
* compares what actually came back out of `JSON.parse` with what went in. A
* future transform (a `toJSON` on a prototype from another realm, a Proxy that
* lies to `Object.keys`) is caught here even though no rule above knows it.
* @param left - original value.
* @param right - parsed value.
* @param depth - current depth.
* @returns whether they are structurally identical.
*/
function archiveSameStructure(left, right, depth = 0) {
	if (depth > ARCHIVE_JSON_MAX_DEPTH) return false;
	if (left === null || right === null) return left === right;
	if (typeof left !== typeof right) return false;
	if (typeof left !== "object") return left === right;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Array.isArray(left)) {
		if (left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) if (!archiveSameStructure(left[index], right[index], depth + 1)) return false;
		return true;
	}
	const leftKeys = Object.keys(left).sort();
	const rightKeys = Object.keys(right).sort();
	if (leftKeys.length !== rightKeys.length) return false;
	for (let index = 0; index < leftKeys.length; index++) {
		if (leftKeys[index] !== rightKeys[index]) return false;
		if (!archiveSameStructure(left[leftKeys[index]], right[leftKeys[index]], depth + 1)) return false;
	}
	return true;
}
/**
* Serialize one payload, and say honestly whether it can be rebuilt.
*
* The negative branch still returns valid JSON: the row must exist (dropping
* the event leaves a `seq` gap, and a gap is indistinguishable from "deleted"
* in every report we have), and no reader should have to handle a half-written
* string.
* @param value - payload.
* @returns body text, fidelity, and the reason when it is not `exact`.
*/
function archiveSerialize(value: unknown) {
	const loss = archiveJsonLossOf(value);
	if (loss.length > 0) {
		const reason = `JSON 无法无损表示：${loss}`;
		return {
			body: JSON.stringify({
				__unserializable: true,
				reason
			}),
			fidelity: ARCHIVE_UNSERIALIZABLE,
			reason
		};
	}
	let json;
	try {
		json = JSON.stringify(value);
	} catch (error) {
		return {
			body: JSON.stringify({
				__unserializable: true,
				reason: archiveReasonOf(error)
			}),
			fidelity: ARCHIVE_UNSERIALIZABLE,
			reason: archiveReasonOf(error)
		};
	}
	// `JSON.stringify(undefined)` is `undefined`, not a string.
	let shape;
	let parsed = typeof json === "string";
	if (parsed) try {
		shape = JSON.parse(json);
	} catch {
		parsed = false;
	}
	if (!parsed || !archiveSameStructure(value, shape)) {
		const reason = "JSON 无法无损表示：round-trip";
		return {
			body: JSON.stringify({
				__unserializable: true,
				reason
			}),
			fidelity: ARCHIVE_UNSERIALIZABLE,
			reason
		};
	}
	return {
		body: json,
		fidelity: ARCHIVE_EXACT,
		reason: ""
	};
}
/**
* Serialize one event payload, applying the per-event cap.
*
* A failed serialization still stores a row: dropping the event would leave a
* `seq` gap, and a gap is indistinguishable from "this row was deleted" in
* every report we have. The wrapper keeps `body` valid JSON so no reader has to
* handle a half-written string.
* @param data - event payload.
* @param maxChars - truncation cap, 0 = none.
* @returns body text and its fidelity.
*/
function archiveBodyOf(data: unknown, maxChars: number): { body: string; fidelity: string; reason?: string } {
	const serialized = archiveSerialize(data);
	if (serialized.fidelity !== ARCHIVE_EXACT) return serialized;
	if (maxChars > 0 && serialized.body.length > maxChars) return {
		body: JSON.stringify({
			__truncated: true,
			chars: serialized.body.length,
			head: serialized.body.slice(0, maxChars)
		}),
		fidelity: ARCHIVE_TRUNCATED
	};
	return serialized;
}
/**
* Insert or update the tool call half of a `tool/call`.
* @param db - connection.
* @param sessionId - session.
* @param seq - the event's seq.
* @param time - the event's time.
* @param data - `tool/call` payload.
*/
function archiveToolCall(db: DatabaseSync, sessionId: string, seq: number, time: number, data: {
	callId?: unknown;
	[key: string]: unknown;
}) {
	if (typeof data?.callId !== "string" || data.callId.length === 0) return;
	/*
	* 参数这一格以前写死 `'exact'`。它和事件行是两份序列化，可能一份成一份败
	* （`arguments` 里带 `Map` 时事件行已经会被判非 exact，这一格却还说自己完整），
	* 所以走同一个判定，不再靠常量宣称。
	*/
	const args = typeof data["arguments"] === "string" ? {
		body: data["arguments"],
		fidelity: ARCHIVE_EXACT
	} : archiveSerialize(data["arguments"] ?? null);
	db.prepare(`
    INSERT INTO arc_tool (
      session_id, call_id, turn, step, name, args, call_seq, call_time,
      result_seq, result_time, result, is_error, error_name, error_code, error_reason, meta, fidelity
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, ?)
    ON CONFLICT (session_id, call_id) DO UPDATE SET
      turn = COALESCE(excluded.turn, arc_tool.turn),
      step = COALESCE(excluded.step, arc_tool.step),
      name = excluded.name,
      args = excluded.args,
      fidelity = excluded.fidelity,
      call_seq = excluded.call_seq,
      call_time = excluded.call_time
    WHERE arc_tool.result_seq IS NULL
  `).run(sessionId, data.callId, typeof data["turn"] === "number" ? data["turn"] : null, typeof data["step"] === "number" ? data["step"] : null, asString$1(data["name"]), args.body, seq, time, args.fidelity);
}
/**
* Attach the result half of a `tool/result` to an existing call row.
*
* A result with no call does **not** create a row: fabricating a call named ""
* would make the orphan disappear from the report that exists to show it. The
* event itself is still archived, so nothing is lost.
* @param db - connection.
* @param sessionId - session.
* @param seq - the event's seq.
* @param time - the event's time.
* @param data - `tool/result` payload.
* @returns whether a call row was updated.
*/
function archiveToolResult(db: DatabaseSync, sessionId: string, seq: number, time: number, data: {
	message?: { toolCallId?: unknown; content?: unknown; isError?: unknown };
	error?: { name?: unknown; code?: unknown; reason?: unknown };
	meta?: unknown;
	[key: string]: unknown;
}) {
	const callId = typeof data?.message?.toolCallId === "string" ? data.message.toolCallId : "";
	if (callId.length === 0) return false;
	const message = data.message ?? {};
	const error = data.error ?? null;
	return db.prepare(`
    UPDATE arc_tool SET
      result_seq = ?, result_time = ?, result = ?, is_error = ?,
      error_name = ?, error_code = ?, error_reason = ?, meta = ?
    WHERE session_id = ? AND call_id = ? AND result_seq IS NULL
  `).run(seq, time, JSON.stringify(message["content"] ?? null), message["isError"] === true ? 1 : 0, typeof error?.name === "string" ? error.name : null, typeof error?.code === "string" ? error.code : null, typeof error?.reason === "string" ? error.reason : null, data.meta === void 0 ? null : JSON.stringify(data.meta), sessionId, callId).changes > 0;
}
/** Delete `arc_tool` rows whose session no longer has any event. */
function collectOrphanTools(db: DatabaseSync) {
	db.prepare("DELETE FROM arc_tool WHERE session_id NOT IN (SELECT DISTINCT session_id FROM arc_event)").run();
}
/**
* Archive one raw session event.
*
* Both writes (the event and its tool row) happen inside one `SAVEPOINT`, not
* two statements: an event without its tool row is permanently unrepairable,
* because the replay hits `ON CONFLICT DO NOTHING` and skips the repair. A
* savepoint rather than `BEGIN` because the caller may already be in a
* transaction; a nested `BEGIN` throws.
*
* @param store - the store.
* @param config - engine config.
* @param sessionId - session.
* @param event - the SessionEvent.
* @param now - capture clock.
* @returns the new row id, or 0 when the event was already present.
*/
function captureEvent(store: InstanceType<typeof MemoryStore>, config, sessionId: string, event: {
	type?: unknown;
	seq?: unknown;
	time?: unknown;
	ignorable?: unknown;
	data: {
		callId?: unknown;
		message?: { toolCallId?: unknown; content?: unknown; isError?: unknown };
		error?: { name?: unknown; code?: unknown; reason?: unknown };
		arguments?: unknown;
		turn?: unknown;
		step?: unknown;
		name?: unknown;
		meta?: unknown;
		content?: unknown;
		[key: string]: unknown;
	};
}, now: number) {
	const type = typeof event?.type === "string" ? event.type : "";
	const seq = asNumber$1(event?.seq, -1);
	if (type.length === 0 || !Number.isInteger(seq) || seq < 0) return 0;
	const time = asNumber$1(event?.time, now);
	const ignorable = event?.ignorable === true ? 1 : 0;
	const data = event?.data;
	const identity = archiveIdentityFor(store, sessionId, time, config);
	const { body, fidelity, reason } = archiveBodyOf(data, config.archive?.maxEventChars ?? 0);
	const digest = archiveDigestOf(type, seq, time, ignorable, body);
	const db = store.db;
	db.exec("SAVEPOINT arc_capture");
	try {
		const inserted = db.prepare(`
      INSERT INTO arc_event (
        session_id, identity_id, seq, type, time, turn, step, role, call_id,
        body, body_bytes, fidelity, ignorable, digest, purge_at, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, seq) DO NOTHING
      RETURNING id
    `).get(sessionId, identity.identityId, seq, type, time, typeof data?.turn === "number" ? data.turn : null, typeof data?.step === "number" ? data.step : null, archiveRoleOf(type), archiveCallIdOf(type, data), body, Buffer.byteLength(body, "utf8"), fidelity, ignorable, digest, identity.purgeAt, now);
		if (inserted === void 0) {
			const previous = db.prepare("SELECT digest FROM arc_event WHERE session_id = ? AND seq = ?").get(sessionId, seq);
			db.exec("RELEASE arc_capture");
			/*
			* A replayed event is normal (DSH re-sends on resume), so only a
			* *different* body at the same seq is worth an audit line. Detail keeps
			* digests only — never the body, which is the whole point of §4.6.
			*/
			if (previous !== void 0 && asString$1(previous["digest"]) !== digest) store.audit("system", "archive.conflict", "session", sessionId, {
				seq,
				type,
				before: asString$1(previous["digest"]).slice(0, 8),
				after: digest.slice(0, 8)
			}, now);
			return 0;
		}
		/*
		* 序列化失败要显式落账：行还在（sequence 不断），但「这条读不回来」必须
		* 在审计里说得出来，否则 export 少一条 data 就成了无声的丢数据。只记
		* type/seq/reason，不记事件体。
		*/
		if (fidelity === ARCHIVE_UNSERIALIZABLE) store.audit("system", "archive.unserializable", "session", sessionId, {
			seq,
			type,
			reason
		}, now);
		if (type === "tool/call") archiveToolCall(db, sessionId, seq, time, data);
		else if (type === "tool/result") archiveToolResult(db, sessionId, seq, time, data);
		db.exec("RELEASE arc_capture");
		return asNumber$1(inserted["id"]);
	} catch (error) {
		try {
			db.exec("ROLLBACK TO arc_capture");
		} catch {}
		try {
			db.exec("RELEASE arc_capture");
		} catch {}
		throw error;
	}
}
/**
* Link one archived event to the L0 row it produced.
* @param store - the store.
* @param sessionId - session.
* @param seq - the event's seq.
* @param l0Id - the L0 row id.
* @returns whether a new link was written.
*/
function linkArchive(store: InstanceType<typeof MemoryStore>, sessionId: string, seq: number, l0Id: number) {
	if (!Number.isInteger(seq) || !Number.isFinite(l0Id) || l0Id <= 0) return false;
	/*
	* `WHERE EXISTS` 是必须的，不是防御性写法：归档写失败时这个函数仍会被调用
	* （它跟 `recordMessage` 走），没有这一句就会留下一条指向不存在事件的链接，
	* 而 `verify.links` 会把 linked 报得比 messageEvents 还大——一个只在故障时
	* 出现的、看起来像「归档比对话还全」的假象。
	*/
	return store.db.prepare(`
    INSERT INTO arc_l0 (session_id, seq, l0_id)
    SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM arc_event WHERE session_id = ? AND seq = ?)
    ON CONFLICT (session_id, seq) DO NOTHING
  `).run(sessionId, seq, l0Id, sessionId, seq).changes > 0;
}
/**
* Read-only archive report. Counts and ranges only: no event text ever leaves
* this function, because the report is rendered into a conversation.
* @param store - the store.
* @param options - session filter and caps.
* @returns structured counts.
*/
function archiveVerify(store, options: { sessionId?: string; digestCap?: number; linkCap?: number } = {}) {
	const db = store.db;
	const sessionId = typeof options.sessionId === "string" ? options.sessionId : null;
	const params = sessionId === null ? [] : [sessionId];
	const where = sessionId === null ? "" : " WHERE session_id = ?";
	const and = sessionId === null ? " WHERE " : " AND ";
	const totals = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(body_bytes), 0) AS bytes FROM arc_event${where}`).get(...params);
	const fidelity: Record<string, number> = {
		exact: 0,
		truncated: 0,
		unserializable: 0
	};
	for (const row of db.prepare(`SELECT fidelity, COUNT(*) AS n FROM arc_event${where} GROUP BY fidelity`).all(...params)) {
		const key = asString$1(row["fidelity"]);
		if (key in fidelity) fidelity[key] = asNumber$1(row["n"]);
	}
	const unattributed = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM arc_event${where}${and}identity_id = ''`).get(...params)["n"]);
	/*
	* Gaps are computed per session and never assume the log starts at 0: a
	* forked session inherits an ancestor prefix, so its first live seq can be
	* any number.
	*/
	const sessions = sessionId === null ? db.prepare("SELECT DISTINCT session_id FROM arc_event").all().map((row) => asString$1(row["session_id"])) : [sessionId];
	let seqMin: number | null = null;
	let seqMax: number | null = null;
	let missing = 0;
	const missingRanges: { from: number; to: number }[] = [];
	for (const id of sessions) {
		const rows = db.prepare("SELECT seq FROM arc_event WHERE session_id = ? ORDER BY seq").all(id);
		if (rows.length === 0) continue;
		const min = asNumber$1(rows[0]["seq"]);
		const max = asNumber$1(rows[rows.length - 1]["seq"]);
		seqMin = seqMin === null ? min : Math.min(seqMin, min);
		seqMax = seqMax === null ? max : Math.max(seqMax, max);
		let previous = min;
		for (let index = 1; index < rows.length; index++) {
			const current = asNumber$1(rows[index]["seq"]);
			if (current > previous + 1) {
				const gap = current - previous - 1;
				missing += gap;
				if (missingRanges.length < 20) missingRanges.push({
					from: previous + 1,
					to: current - 1
				});
			}
			previous = current;
		}
	}
	const cap = options.digestCap ?? 5000;
	const digestRows = db.prepare(`SELECT seq, type, time, ignorable, body, digest FROM arc_event${where} ORDER BY session_id, seq LIMIT ?`).all(...params, cap + 1);
	const checked = Math.min(digestRows.length, cap);
	const mismatched: number[] = [];
	for (const row of digestRows.slice(0, checked)) {
		const expected = archiveDigestOf(asString$1(row["type"]), asNumber$1(row["seq"]), asNumber$1(row["time"]), asNumber$1(row["ignorable"]), asString$1(row["body"]));
		if (expected !== asString$1(row["digest"])) mismatched.push(asNumber$1(row["seq"]));
	}
	const toolWhere = sessionId === null ? "" : " WHERE session_id = ?";
	const calls = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM arc_tool${toolWhere}`).get(...params)["n"]);
	const paired = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM arc_tool${toolWhere}${sessionId === null ? " WHERE " : " AND "}result_seq IS NOT NULL`).get(...params)["n"]);
	const orphanResults = asNumber$1(db.prepare(`
    SELECT COUNT(*) AS n FROM arc_event e
    WHERE e.type = 'tool/result'
      AND (e.call_id IS NULL OR e.call_id NOT IN (SELECT t.call_id FROM arc_tool t WHERE t.session_id = e.session_id))
      ${sessionId === null ? "" : " AND e.session_id = ?"}
  `).get(...params)["n"]);
	const messageEvents = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM arc_event${where}${and}type IN ('user/message','assistant/message')`).get(...params)["n"]);
	const linked = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM arc_l0 m${sessionId === null ? "" : " WHERE m.session_id = ?"}`).get(...params)["n"]);
	/*
	* `redacted` = the archived body's text and the L0 text disagree. That is
	* what `redactSecrets` (or the per-message cap) did, not an error: one store,
	* two versions of the same sentence, and the difference is now visible.
	*/
	const linkCap = options.linkCap ?? 1000;
	const linkRows = db.prepare(`
    SELECT e.body, l.text FROM arc_l0 m
    JOIN arc_event e ON e.session_id = m.session_id AND e.seq = m.seq
    JOIN l0 l ON l.id = m.l0_id
    ${sessionId === null ? "" : "WHERE m.session_id = ?"}
    ORDER BY m.session_id, m.seq LIMIT ?
  `).all(...params, linkCap);
	let redacted = 0;
	for (const row of linkRows) {
		let data;
		try {
			data = JSON.parse(asString$1(row["body"]));
		} catch {
			continue;
		}
		const content = data?.content ?? data?.message?.content;
		if (archiveTextOf(content) !== asString$1(row["text"])) redacted++;
	}
	return {
		sessions: sessions.length,
		events: asNumber$1(totals["n"]),
		bytes: asNumber$1(totals["bytes"]),
		fidelity,
		unattributed,
		seq: {
			min: seqMin,
			max: seqMax,
			missing: missingRanges,
			count: missing
		},
		digest: {
			checked,
			capped: digestRows.length > cap,
			mismatched
		},
		tools: {
			calls,
			results: paired,
			paired,
			unpairedCalls: calls - paired,
			orphanResults
		},
		links: {
			messageEvents,
			linked,
			redacted
		}
	};
}
/**
* Export one session as replayable events, in seq order.
*
* Only `exact` rows carry `data`. The other two say what they are and stop —
* returning a half JSON body as if it were the event is the failure mode this
* whole fidelity column exists to prevent.
* @param store - the store.
* @param sessionId - session.
* @returns event list.
*/
function exportSession(store: InstanceType<typeof MemoryStore>, sessionId: string) {
	const rows = store.db.prepare("SELECT seq, type, time, ignorable, body, fidelity FROM arc_event WHERE session_id = ? ORDER BY seq").all(sessionId);
	return rows.map((row) => {
		const fidelity = asString$1(row["fidelity"], ARCHIVE_EXACT);
		const base = {
			type: asString$1(row["type"]),
			seq: asNumber$1(row["seq"]),
			time: asNumber$1(row["time"]),
			ignorable: asNumber$1(row["ignorable"]) === 1,
			fidelity
		};
		if (fidelity === ARCHIVE_TRUNCATED) return base;
		let parsed;
		try {
			parsed = JSON.parse(asString$1(row["body"]));
		} catch {
			return {
				...base,
				fidelity: ARCHIVE_UNSERIALIZABLE,
				reason: "body 不是合法 JSON"
			};
		}
		if (fidelity === ARCHIVE_UNSERIALIZABLE) return {
			...base,
			reason: asString$1(parsed?.reason)
		};
		return {
			...base,
			data: parsed
		};
	});
}
