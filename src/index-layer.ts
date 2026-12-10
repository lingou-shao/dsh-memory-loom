/**
 * The hook index — a pointer-only layer over the store.
 *
 * The prompt carries hooks (~15 tokens each). Bodies never enter the context
 * window; they stay in `l0` and are pulled on demand via `memory_expand`.
 * Zero extra model calls: `events.l0_from/l0_to` already points at the body.
 *
 * The resident hook set is a snapshot in `loom_hooks`, rebuilt on a timer or
 * on demand — not re-sorted every turn. Stability is what prevents persona
 * drift; a per-turn top-N race is exactly what causes it.
 */
const INDEX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS loom_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    chars INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS loom_docs_identity ON loom_docs(identity_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS loom_links (
    identity_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    doc_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (identity_id, ref)
  );

  CREATE TABLE IF NOT EXISTS loom_hooks (
    identity_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    kind TEXT NOT NULL,
    target INTEGER NOT NULL,
    label TEXT NOT NULL,
    score REAL NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    resident INTEGER NOT NULL DEFAULT 0,
    access_count INTEGER NOT NULL DEFAULT 0,
    cold_until INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (identity_id, ref)
  );
  CREATE INDEX IF NOT EXISTS loom_hooks_resident ON loom_hooks(identity_id, resident, score DESC);
`;
/**
 * `E37` / `F12` / `D3` / `T` → { kind, id }. Case insensitive, `#` allowed.
 * `T` is the tail: turns captured but not yet consolidated, which have no
 * event yet and would otherwise be invisible to the index.
 */
function parseRef(raw: unknown): Ref | null {
	const value = String(raw ?? "").trim();
	if (/^#?\s*t$/iu.test(value)) return { kind: "tail", id: 0 };
	/*
	* `L` is a range over raw turns (`#L120` one message, `#L120-123` a whole
	* exchange). Every other kind names a single row, so only this one carries
	* `to`. The range is what makes a pointer worth printing: a search hit that
	* lands on the assistant's reply is useless without the question it answered.
	*/
	const match = /^#?\s*([efdpl])\s*#?(\d+)(?:\s*[-–~]\s*(\d+))?$/iu.exec(value);
	if (match === null) return null;
	const kind = {
		e: "event",
		f: "fact",
		d: "doc",
		p: "preference",
		l: "turn"
	}[match[1].toLowerCase()] as RefKind;
	const id = Number(match[2]);
	const to = match[3] === void 0 ? id : Number(match[3]);
	/*
	* Order the range before handing it out. A reversed `L126-120` reaching
	* `BETWEEN` returns nothing, and an empty range reads as 「这段对话不存在」
	* — a wrong answer that looks like a deleted memory. Swapping is also what
	* a caller who copied the numbers off the wrong end meant.
	*/
	return {
		kind,
		id: Math.min(id, to),
		to: Math.max(id, to)
	};
}
function normalizeRef(parsed: Ref): string {
	if (parsed.kind === "tail") return "T";
	if (parsed.kind === "turn") return parsed.to === void 0 || parsed.to === parsed.id ? `L${parsed.id}` : `L${parsed.id}-${parsed.to}`;
	return `${{
		event: "E",
		fact: "F",
		doc: "D",
		preference: "P"
	}[parsed.kind]}${parsed.id}`;
}
function sizeHint(chars) {
	return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k字` : `${chars}字`;
}
/**
* Clamp a cut index and step back off a surrogate pair.
* Slicing between a high and a low surrogate yields a lone half, which reaches
* the model as U+FFFD and loses one character per page boundary. Adjacent
* emoji are common in chat, so this is not theoretical.
* @param text - the string being sliced.
* @param index - desired cut index.
* @returns a cut index that never splits a surrogate pair.
*/
function safeCut(text, index) {
	const max = text.length;
	const at = Math.min(Math.max(0, index), max);
	if (at === 0 || at === max) return at;
	const prev = text.charCodeAt(at - 1);
	const splitsPair = prev >= 0xd800 && prev <= 0xdbff;
	if (!splitsPair) return at;
	return at - 1 >= 1 ? at - 1 : Math.min(at + 1, max);
}
/** A slice of `text` starting at `offset` that fits `budget` tokens. */
function sliceByTokens(text: string, offset: number, budget: number): { piece: string; end: number; done: boolean } {
	const start = Math.max(0, Number.isFinite(offset) ? offset : 0);
	const rest = text.slice(start);
	if (rest.length === 0) return { piece: "", end: start, done: true };
	// Probe this text's own token-per-char ratio instead of assuming Chinese.
	// The old fixed `budget / 0.65` assumed the densest case, so Latin logs and
	// code (about 0.26) used only ~40% of the budget and doubled the page count.
	// The loop below can only shrink, so the initial guess has to be the right size.
	const probe = rest.slice(0, 2000);
	const ratio = Math.max(.25, estimateTokens(probe) / Math.max(1, probe.length));
	let take = safeCut(rest, Math.min(rest.length, Math.max(1, Math.floor(budget / ratio))));
	let piece = rest.slice(0, take);
	while (piece.length > 1 && estimateTokens(piece) > budget) {
		take = safeCut(rest, Math.max(1, Math.floor(take * .85)));
		piece = rest.slice(0, take);
	}
	if (take < rest.length) {
		const cut = piece.lastIndexOf("\n");
		if (cut > Math.floor(take * .6)) piece = piece.slice(0, cut);
	}
	return { piece, end: start + piece.length, done: start + piece.length >= text.length };
}
/** The index layer's config: the validated `index` section plus the plugin locale. */
interface HookIndexConfig {
	hooksBudgetTokens: number;
	maxHooks: number;
	minHookScore: number;
	expandBudgetTokens: number;
	maxCharsPerPack: number;
	rebuildMinutes: number;
	coldDays: number;
	includeAssistant: boolean;
	locale: "zh" | "en";
}
/** Row shapes for the index layer's read-only queries. */
interface HookEventRow {
	id: number;
	title: string;
	summary: string;
	salience: number;
	ended_at: number;
	l0_from: number;
	l0_to: number;
	chars: number;
}
interface HookFactRow {
	id: number;
	text: string;
	pinned: number;
	salience: number;
	updated_at: number;
}
interface HookDocRow {
	id: number;
	title: string;
	chars: number;
	created_at: number;
}
interface HookTailRow {
	turns: number;
	chars: number;
}
interface BodyFactRow {
	text: string;
	source_ids: string;
	pinned: number;
	created_at: number;
}
/** rebuild 时比对旧驻留行的局部形状；cold_until 可空（INDEX_SCHEMA 无 NOT NULL），
 *  消费点有 `!== null` 守卫。 */
interface HookColdRow {
	ref: string;
	resident: number;
	access_count: number;
	cold_until: number | null;
}
/** 未整理尾窗；MIN/MAX 在空集时为 NULL，turns（COUNT(*)）恒为 number，
 *  消费点先按 turns === 0 早退再用 from/to。 */
interface HookTailWindow {
	from: number | null;
	to: number | null;
	turns: number;
}
/** rangeText 逐行形状；l0 的 role/text/created_at NOT NULL，timezone 可空。 */
interface L0RangeRow {
	role: string;
	text: string;
	created_at: number;
	timezone: string | null;
}
/** body() 的 doc 分支取回行：loom_docs 的 title/body/chars/created_at 全 NOT NULL。 */
interface LoomDocRow {
	title: string;
	body: string;
	chars: number;
	created_at: number;
}
/** body() 的 event 分支取回行：events 的 title/summary NOT NULL。 */
interface LoomEventRefRow {
	title: string;
	summary: string;
	l0_from: number;
	l0_to: number;
}
/**
 * Read-mostly index over the store this plugin owns. Never mutates the
 * upstream tables; the three `loom_*` tables are its own.
 */
class HookIndex {
	declare db: DatabaseSync;
	declare config: HookIndexConfig;
	declare now: () => number;
	/** @param db - the store's open connection. @param config - index config plus `locale`. */
	constructor(db: DatabaseSync, config: HookIndexConfig, now: () => number = () => Date.now()) {
		this.db = db;
		this.config = config;
		this.now = now;
		this.db.exec(INDEX_SCHEMA);
	}
	/**
	 * The identity a session speaks for, or `null` when the session has no row
	 * yet. Tool paths go through `engine.identityOf` instead, which falls back
	 * to master — consistent with the persona and memory blocks.
	 */
	identityOf(sessionId: string): string | null {
		const row = this.db.prepare("SELECT identity_id FROM sessions WHERE session_id = ?").get(sessionId) as { identity_id: string } | undefined;
		return row === void 0 ? null : row.identity_id;
	}
	/** Rebuild the resident snapshot for one identity. */
	rebuild(identityId) {
		const now = this.now();
		const candidates = [];
		const events = this.db.prepare(`
      SELECT e.id, e.title, e.summary, e.salience, e.ended_at, e.l0_from, e.l0_to,
             COALESCE((SELECT SUM(LENGTH(l.text)) FROM l0 l WHERE l.id BETWEEN e.l0_from AND e.l0_to), 0) AS chars
      FROM events e
      WHERE e.identity_id = ? AND e.status = 'active'
      ORDER BY e.ended_at DESC LIMIT 300
    `).all(identityId) as unknown as HookEventRow[];
		for (const event of events) {
			const recency = Math.max(0, 1 - (now - event.ended_at) / (1000 * 60 * 60 * 24 * 180));
			candidates.push({
				ref: `E${event.id}`,
				kind: "event",
				target: event.id,
				label: `${clip(event.title, 16)}${event.chars > 0 ? ` ${sizeHint(event.chars)}` : ""}`,
				score: .75 * event.salience + .25 * recency
			});
		}
		const facts = this.db.prepare(`
      SELECT id, text, pinned, salience, updated_at
      FROM facts
      WHERE identity_id = ? AND status = 'active' AND (pinned = 1 OR salience >= 0.55)
      ORDER BY pinned DESC, updated_at DESC LIMIT 150
    `).all(identityId) as unknown as HookFactRow[];
		for (const fact of facts) {
			const recency = Math.max(0, 1 - (now - fact.updated_at) / (1000 * 60 * 60 * 24 * 365));
			candidates.push({
				ref: `F${fact.id}`,
				kind: "fact",
				target: fact.id,
				label: `${fact.pinned === 1 ? "★" : ""}${clip(fact.text, 22)}`,
				score: (fact.pinned === 1 ? .72 : .24) + .5 * fact.salience + .18 * recency
			});
		}
		const docs = this.db.prepare(`
      SELECT id, title, chars, created_at FROM loom_docs
      WHERE identity_id = ? ORDER BY created_at DESC LIMIT 60
    `).all(identityId) as unknown as HookDocRow[];
		for (const doc of docs) {
			candidates.push({
				ref: `D${doc.id}`,
				kind: "doc",
				target: doc.id,
				label: `${clip(doc.title, 18)} ${sizeHint(doc.chars)}`,
				score: .62
			});
		}
		const tail = this.db.prepare(`
      SELECT COUNT(*) AS turns, COALESCE(SUM(LENGTH(text)), 0) AS chars
      FROM l0 WHERE identity_id = ? AND consolidated = 0
    `).get(identityId) as unknown as HookTailRow;
		if (tail.turns > 0) candidates.push({
			ref: "T",
			kind: "tail",
			target: 0,
			label: `最近未整理 · ${tail.turns}轮 ${sizeHint(tail.chars)}`,
			score: .8
		});
		else this.db.prepare("DELETE FROM loom_hooks WHERE identity_id = ? AND ref = 'T'").run(identityId);
		const previous = new Map();
		for (const row of this.db.prepare("SELECT ref, resident, access_count, cold_until FROM loom_hooks WHERE identity_id = ?").all(identityId) as unknown as HookColdRow[]) previous.set(row.ref, row);
		for (const candidate of candidates) {
			const before = previous.get(candidate.ref);
			const access = before?.access_count ?? 0;
			candidate.score += Math.min(.2, .05 * Math.log1p(access));
			if (before !== void 0 && before.cold_until !== null && before.cold_until > now) candidate.score -= 10;
		}
		candidates.sort((left, right) => right.score - left.score);
		const header = this.header();
		let used = estimateTokens(header);
		let count = 0;
		const chosen = new Set();
		const shownLabels = new Set();
		const budgetLabel = (label) => label.replace(/\s+\d+(\.\d+)?k?字$/u, "");
		for (const candidate of candidates) {
			if (candidate.score < this.config.minHookScore) continue;
			const label = budgetLabel(candidate.label);
			if (shownLabels.has(label)) continue;
			const cost = estimateTokens(`- ${candidate.ref} ${candidate.label}`) + 1;
			if (count >= this.config.maxHooks) break;
			if (used + cost > this.config.hooksBudgetTokens) break;
			chosen.add(candidate.ref);
			shownLabels.add(label);
			used += cost;
			count++;
		}
		const upsert = this.db.prepare(`
      INSERT INTO loom_hooks (identity_id, ref, kind, target, label, score, tokens, resident, access_count, cold_until, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(identity_id, ref) DO UPDATE SET
        kind = excluded.kind, target = excluded.target, label = excluded.label,
        score = excluded.score, tokens = excluded.tokens, resident = excluded.resident,
        cold_until = excluded.cold_until, updated_at = excluded.updated_at
    `);
		const coldUntil = now + this.config.coldDays * 86400000;
		for (const candidate of candidates) {
			const before = previous.get(candidate.ref);
			const resident = chosen.has(candidate.ref) ? 1 : 0;
			let cold = before?.cold_until ?? null;
			if (resident === 1) cold = null;
			else if (before?.resident === 1) cold = coldUntil;
			upsert.run(identityId, candidate.ref, candidate.kind, candidate.target, candidate.label, candidate.score, estimateTokens(`- ${candidate.ref} ${candidate.label}`) + 1, resident, before?.access_count ?? 0, cold, now);
		}
		// Hooks whose source is gone (forget / erase / purge) must not linger in
		// the prompt — drop every row that no longer has a candidate.
		const refs = candidates.map((candidate) => candidate.ref);
		if (refs.length > 0) this.db.prepare(`DELETE FROM loom_hooks WHERE identity_id = ? AND ref NOT IN (${refs.map(() => "?").join(", ")})`).run(identityId, ...refs);
		else this.db.prepare("DELETE FROM loom_hooks WHERE identity_id = ?").run(identityId);
		return { resident: chosen.size, candidates: candidates.length, tokens: used };
	}
	/** The resident hook set, as rendered into the prompt. */
	render(identityId) {
		const rows = this.db.prepare(`
      SELECT ref, label FROM loom_hooks
      WHERE identity_id = ? AND resident = 1 ORDER BY score DESC
    `).all(identityId);
		if (rows.length === 0) return "";
		return [this.header(), ...rows.map((row) => `- ${row.ref} ${row.label}`)].join("\n");
	}
	header() {
		return this.config.locale === "en" ? "[Memory index] Hooks only — call memory_expand(ref) when the detail matters. Do not assert specifics from a hook alone." : "【记忆索引】只有钩子，细节用 memory_expand(ref) 取；不要仅凭钩子断言具体内容。";
	}
	/** Whether the memory a doc is hung on still exists (and isn't being deleted). */
	refAlive(key) {
		const parsed = parseRef(key);
		if (parsed === null || parsed.kind === "tail") return true;
		if (parsed.kind === "doc") return this.db.prepare("SELECT 1 AS hit FROM loom_docs WHERE id = ?").get(parsed.id) !== void 0;
		if (parsed.kind === "event") return this.db.prepare("SELECT 1 AS hit FROM events WHERE id = ?").get(parsed.id) !== void 0;
		/*
		* A retired preference is a dead hook. Without this branch the fact query
		* below would answer for `P3` with whatever fact happens to be #3 — the
		* two id spaces are independent, so the answer would be about an unrelated
		* memory and nothing would look wrong.
		*/
		if (parsed.kind === "preference") return this.db.prepare("SELECT 1 AS hit FROM preferences WHERE id = ? AND active = 1").get(parsed.id) !== void 0;
		/*
		* A raw-turn range is alive while any of its rows is: `l0` is purged per
		* row by the retention sweep, and a half-purged exchange still expands to
		* the half that is left — which is the honest answer, and better than
		* claiming the turn never existed.
		*/
		if (parsed.kind === "turn") return asNumber$1(this.db.prepare("SELECT COUNT(*) AS c FROM l0 WHERE id BETWEEN ? AND ?").get(parsed.id, parsed.to ?? parsed.id)["c"]) > 0;
		const row = this.db.prepare("SELECT status FROM facts WHERE id = ?").get(parsed.id);
		return row !== void 0 && row.status !== "pending_delete";
	}
	/** Docs whose hook is gone — the user asked to forget, so the body must go too. */
	orphanDocs(identityId) {
		const rows = this.db.prepare(`
      SELECT l.ref, l.doc_id, d.title FROM loom_links l
      JOIN loom_docs d ON d.id = l.doc_id
      WHERE l.identity_id = ?
    `).all(identityId);
		return rows.filter((row) => !this.refAlive(row.ref));
	}
	/** Delete those orphan docs. Only runs when the user (or the owner) asks. */
	gc(identityId) {
		const orphans = this.orphanDocs(identityId);
		for (const orphan of orphans) {
			this.db.prepare("DELETE FROM loom_links WHERE identity_id = ? AND doc_id = ?").run(identityId, orphan.doc_id);
			this.db.prepare("DELETE FROM loom_docs WHERE id = ? AND identity_id = ?").run(orphan.doc_id, identityId);
		}
		if (orphans.length > 0) this.rebuild(identityId);
		return orphans;
	}
	/** Resolve a ref to its body text. */
	body(identityId: string, ref: string): BodyEnvelope {
		const parsed = parseRef(ref);
		if (parsed === null) return { ok: false, reason: `无法识别的编号：${ref}` };
		if (parsed.kind === "tail") {
			const tail = this.db.prepare(`
        SELECT MIN(id) AS "from", MAX(id) AS "to", COUNT(*) AS turns
        FROM l0 WHERE identity_id = ? AND consolidated = 0
      `).get(identityId) as unknown as HookTailWindow | undefined;
			if (tail === void 0 || tail.turns === 0) return { ok: false, reason: "现在没有未整理的对话，都已归入事件段" };
			const text = this.rangeText(tail.from, tail.to);
			return { ok: true, label: "最近未整理的对话", kind: "tail", text, chars: text.length, at: null };
		}
		const link = this.db.prepare("SELECT doc_id FROM loom_links WHERE identity_id = ? AND ref = ?").get(identityId, normalizeRef(parsed));
		if (link !== void 0) {
			if (!this.refAlive(normalizeRef(parsed))) return { ok: false, reason: `${normalizeRef(parsed)} 已被删除（用户要求忘记或已过期清理），它的正文不再返回` };
			const doc = this.db.prepare("SELECT title, body, chars, created_at FROM loom_docs WHERE id = ?").get(link.doc_id) as unknown as LoomDocRow | undefined;
			if (doc !== void 0) return { ok: true, label: doc.title, kind: "doc", text: doc.body, chars: doc.chars, at: doc.created_at };
		}
		if (parsed.kind === "doc") {
			const doc = this.db.prepare("SELECT title, body, chars, created_at FROM loom_docs WHERE id = ? AND identity_id = ?").get(parsed.id, identityId) as unknown as LoomDocRow | undefined;
			if (doc === void 0) return { ok: false, reason: `没有正文 D${parsed.id}` };
			return { ok: true, label: doc.title, kind: "doc", text: doc.body, chars: doc.chars, at: doc.created_at };
		}
		if (parsed.kind === "event") {
			const event = this.db.prepare("SELECT title, summary, l0_from, l0_to FROM events WHERE id = ? AND identity_id = ?").get(parsed.id, identityId) as unknown as LoomEventRefRow | undefined;
			if (event === void 0) return { ok: false, reason: `没有事件 E${parsed.id}` };
			const text = this.rangeText(event.l0_from, event.l0_to);
			if (text.length === 0) return { ok: false, reason: `E${parsed.id} 的原文已被清理（路人保留期或删除请求）。摘要：${clip(event.summary, 120)}` };
			return { ok: true, label: event.title, kind: "event", text, chars: text.length, summary: event.summary, at: null };
		}
		/*
		* A raw-turn range is already the record, so there is nothing to resolve:
		* read the rows and hand them back as they were said. Refused when the
		* retention sweep or a delete request took them, with the reason naming
		* which — otherwise the model reads an empty string as "this never
		* happened" instead of "this is no longer available".
		*/
		if (parsed.kind === "turn") {
			const to = parsed.to ?? parsed.id;
			const text = this.rangeText(parsed.id, to);
			if (text.length === 0) return { ok: false, reason: `${normalizeRef(parsed)} 的原文已经不在了（被保留期清理或按用户要求删除）` };
			return { ok: true, label: "原话", kind: "turn", text, chars: text.length, at: null };
		}
		/*
		* A preference's body *is* its text — there is no conversation range to
		* page through, because the row was stored as one sentence (整合时从一段
		* 对话里提炼，或用户直接让记下）。Retired rows are refused rather than
		* served: the user asked to stop applying that rule, and handing the text
		* back as if it were in force is the one reading the retire path exists to
		* prevent.
		*/
		if (parsed.kind === "preference") {
			const preference = this.db.prepare("SELECT text, active, created_at FROM preferences WHERE id = ? AND identity_id = ?").get(parsed.id, identityId);
			if (preference === void 0) return { ok: false, reason: `没有偏好 P${parsed.id}` };
			if (!asBoolean(preference.active)) return { ok: false, reason: `P${parsed.id} 已经不在长期偏好区（用户要求不再适用）` };
			const text = asString$1(preference.text);
			return { ok: true, label: "长期偏好", kind: "preference", text, chars: text.length, at: asNumber$1(preference.created_at) };
		}
		const fact = this.db.prepare("SELECT text, source_ids, pinned, created_at FROM facts WHERE id = ? AND identity_id = ?").get(parsed.id, identityId) as unknown as BodyFactRow | undefined;
		if (fact === void 0) return { ok: false, reason: `没有事实 F${parsed.id}` };
		let range = [];
		try {
			range = JSON.parse(fact.source_ids ?? "[]");
		} catch {
			range = [];
		}
		const from = Number(range[0]);
		const to = Number(range[range.length - 1]);
		if (!Number.isFinite(from) || !Number.isFinite(to)) return { ok: true, label: "", kind: "fact", text: fact.text, chars: fact.text.length, at: fact.created_at };
		const text = this.rangeText(from, to);
		if (text.length === 0) return { ok: true, label: "", kind: "fact", text: fact.text, chars: fact.text.length, at: fact.created_at };
		return { ok: true, label: "", kind: "fact", text, chars: text.length, at: fact.created_at };
	}
	/**
	* Verbatim turn text for an inclusive `l0` id range, with the day marked
	* wherever the transcript crosses midnight.
	*
	* A window is up to a dozen turns and routinely spans two days, but it is
	* labelled with the date of the turn that was matched. Without per-day marks
	* the reader attributes every line to that one date, and every「明天」「昨天」
	* inside the window lands on the wrong day — the off-by-one that §82 traced
	* on `P17-CASE-025`. The weekday rides along because「周一」「上周三」are the
	* same arithmetic with one more lookup, and it is two characters.
	*/
	rangeText(from, to) {
		const rows = this.db.prepare("SELECT role, text, created_at, timezone FROM l0 WHERE id >= ? AND id <= ? ORDER BY id").all(from, to) as unknown as L0RangeRow[];
		const lines: string[] = [];
		let lastDay = "";
		for (const row of rows) {
			if (row.role === "assistant" && !this.config.includeAssistant) continue;
			const at = asNumber$1(row.created_at);
			const day = dayKey(at, row.timezone ?? null);
			const stamp = day === lastDay ? "" : `[${day.slice(5)} ${WEEKDAY_ZH[localParts(at, row.timezone ?? null).weekday]}] `;
			lastDay = day;
			lines.push(`${stamp}${row.role === "user" ? "用户" : "我"}：${row.text}`);
		}
		return lines.join("\n");
	}
	/** Store a curated body and link it to a hook. */
	pack({ identityId, ref, title, text }: { identityId: string; ref?: string; title?: string; text: string }) {
		const now = this.now();
		const body = String(text).slice(0, this.config.maxCharsPerPack);
		const docTitle = clip(String(title ?? "").trim() || "未命名叙事", 40);
		const id = this.db.prepare("INSERT INTO loom_docs (identity_id, title, body, chars, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(identityId, docTitle, body, body.length, now, now).lastInsertRowid;
		const parsed = ref === void 0 || ref === null || String(ref).trim().length === 0 ? null : parseRef(ref);
		// `T` is a rolling window over un-consolidated turns. Hanging a fixed body
		// on it would both go stale and shadow the live tail, so it is refused.
		const key = parsed === null ? null : normalizeRef(parsed);
		// A hook that does not exist cannot be expanded later (`refAlive` would call
		// it deleted), so linking to it would announce success for a body nobody can
		// ever pull. The doc still becomes its own `D` candidate either way.
		const missingRef = key !== null && parsed.kind !== "tail" && !this.refAlive(key) ? key : null;
		const bindable = key !== null && parsed.kind !== "tail" && missingRef === null;
		if (bindable) this.db.prepare("INSERT OR REPLACE INTO loom_links (identity_id, ref, doc_id, created_at) VALUES (?, ?, ?, ?)").run(identityId, key, id, now);
		this.rebuild(identityId);
		return {
			id: Number(id),
			chars: body.length,
			tokens: estimateTokens(body),
			linked: bindable,
			droppedTail: parsed?.kind === "tail",
			missingRef
		};
	}
	/** Record that a hook was actually pulled. */
	noteAccess(identityId, ref) {
		this.db.prepare("UPDATE loom_hooks SET access_count = access_count + 1 WHERE identity_id = ? AND ref = ?").run(identityId, ref);
	}
}
/** Footer for a `memory_expand` page, including the continue-reading pointer. */
function expandFooter(config, ref, offset, result) {
	const zh = config.locale !== "en";
	const total = result.chars;
	const end = Math.min(total, offset + result.piece.length);
	const head = result.label.length > 0 ? `${zh ? "【正文" : "[Body"} · ${ref} ${result.label}${zh ? "】" : "]"}` : `${zh ? "【正文" : "[Body"} · ${ref}${zh ? "】" : "]"}`;
	const first = offset === 0 ? "" : zh ? `（接上，从第 ${offset + 1} 字开始）\n` : `(continued from char ${offset + 1})\n`;
	if (result.done) return `${head}\n${first}${result.piece}\n—\n${zh ? `全文 ${total} 字，已返回完。` : `${total} chars, end of body.`}`;
	const next = zh ? `全文 ${total} 字，本次返回第 ${offset + 1}-${end} 字。续读：memory_expand(ref="${ref}", offset=${end})` : `${total} chars, returned ${offset + 1}-${end}. Continue with memory_expand(ref="${ref}", offset=${end}).`;
	return `${head}\n${first}${result.piece}\n—\n${next}`;
}
/** The etiquette lines that teach the model how to use the index. */
function renderIndexProtocol(locale) {
	return locale === "en" ? [
		"Memory index protocol:",
		"- The index block holds hooks, not memories. Each line is a label and a ref.",
		"- Call memory_expand(ref) before you state any detail you only know from a hook.",
		"- Hooks are stable across turns; a missing hook means \"not important right now\", not \"forgotten\".",
		"- If a body contradicts what the user just said, the user wins."
	].join("\n") : [
		"记忆索引约定：",
		"- 索引区只有钩子，不是记忆本身；每行是一个标签加一个编号。",
		"- 只凭钩子知道的事，说出口之前先 memory_expand(ref) 取正文。",
		"- 钩子在轮次之间保持稳定；钩子不在索引里只表示「当下不相关」，不表示「忘了」。",
		"- 正文与用户刚说的话冲突时，以用户为准。"
	].join("\n");
}
