/**
* 把别的记忆插件留下的记忆搬进来。
*
* 为什么需要这一层：换插件不该等于丢掉过去。至少四个记忆插件共用
* `memory_search` / `memory_write` / `memory_forget`，撞名之后用户只有两条路 ——
* 卸掉对方（它的文件还留在盘上，但再没人读），或者让本插件改名共存。两条路都留下
* 同一堆孤儿文件，而「记忆」这个产品最不能接受的就是「换一次插件就从零开始」。
*
* 三层分工，每一层都能单独失败：
*   1. 扫描 `scanIntake` —— 只找、只数，不读内容。结果落在 meta 里，提示词和医生读它，
*      所以「有没有东西可导」这件事实时可见，而每轮对话不必碰一次磁盘。
*   2. 预览 `readIntakeSource` + `planIntake` —— 读一份文件、认出格式、给出清单与代价，不写库。
*   3. 落库 `writeIntake` —— 走与整合完全相同的分类与写入路径，只是多带一个来源标记。
*
* 三条硬规矩：
*   - 不自动导入。别人的记忆是他的东西，搬不搬由他说。
*   - 不删、不改源文件。搬家没有「顺手清空旧房子」这一步；卸载别的插件也不删它的数据，
*     所以导入之后那两个文件必须原样留着。
*   - 不编造时间。行按原文件的创建时间落库，年龄照算；但稳定性按年龄补齐
*     （`importedStability`），否则一条两年前的记忆一进来就被衰减判死，导了等于没导。
*/
/** How often the maintenance tick re-checks the disk for orphaned memory files. */
const INTAKE_SCAN_MS = 6 * 36e5;
/** A file bigger than this is reported and skipped: it is not a memory file. */
const INTAKE_MAX_BYTES = 16 * 1024 * 1024;
/** Row cap per source, per import. A silently truncated import is worse than a slow one. */
const INTAKE_MAX_ROWS = 2000;
/** One imported row longer than this keeps its head and says so. */
const INTAKE_MAX_CHARS = 400;
/** Rows per model call when rebuilding aliases. */
const INTAKE_ALIAS_BATCH = 12;
/** How many turns a session may be told about an unimported store before it goes quiet. */
const INTAKE_NOTICE_TURNS = 3;
/**
* Columns that carry the sentence, in preference order.
*
* Order matters: `summary` and `title` come last because a plugin that keeps both
* a body and a summary means the body is the memory and the summary is a label.
*/
const INTAKE_TEXT_FIELDS = [
	"text",
	"content",
	"memory",
	"body",
	"fact",
	"value",
	"entry",
	"note",
	"sentence",
	"summary"
];
const INTAKE_TAG_FIELDS = [
	"tags",
	"keywords",
	"labels",
	"label",
	"topic"
];
const INTAKE_KIND_FIELDS = [
	"kind",
	"type",
	"category",
	"scope",
	"namespace"
];
const INTAKE_TIME_FIELDS = [
	"created_at",
	"createdAt",
	"created",
	"at",
	"time",
	"timestamp",
	"ts",
	"updated_at",
	"updatedAt"
];
const INTAKE_PIN_FIELDS = [
	"pinned",
	"pin",
	"starred",
	"sticky"
];
const INTAKE_ID_FIELDS = [
	"id",
	"uuid",
	"key"
];
/** Where a JSON store keeps its array, when it is not the document root. */
const INTAKE_ARRAY_FIELDS = [
	"memories",
	"blocks",
	"items",
	"facts",
	"entries",
	"records",
	"notes",
	"list",
	"store",
	"data"
];
/** Files worth looking at. Anything else in a memory directory is somebody's config. */
const INTAKE_FILE = /\.(?:db|sqlite|sqlite3|json|jsonl|ndjson|md|markdown|txt)$/iu;
/** A directory or file name that suggests a memory store. */
const INTAKE_NAME_HINT = /(?:memor|记忆)/iu;
/** Row kinds other plugins use, mapped onto ours. */
const INTAKE_KINDS = new Map([
	["fact", "fact"],
	["facts", "fact"],
	["note", "fact"],
	["memory", "fact"],
	["preference", "preference"],
	["preferences", "preference"],
	["pref", "preference"],
	["like", "preference"],
	["instruction", "instruction"],
	["instructions", "instruction"],
	["rule", "instruction"],
	["rules", "instruction"],
	["prompt", "instruction"],
	["convention", "instruction"],
	["constraint", "instruction"],
	["plan", "plan"],
	["todo", "plan"],
	["task", "plan"],
	["intent", "plan"],
	["relationship", "relationship"],
	["person", "relationship"],
	["people", "relationship"]
]);
/**
* Recognisable file names, so the preview can name the plugin instead of a path.
*
* Not a whitelist — anything that reads as memories gets imported. This only
* decides what to *call* it, because 「一份 42 条记忆」 和 「dsh-memory 的 42 条记忆」
* 是两句可信度不同的话。
*/
const INTAKE_KNOWN_FILES = [
	{
		file: /^loom(?:[-_.][^/\\]*)?\.db$/iu,
		plugin: "memory-loom（本插件自己的旧库）"
	},
	{ file: /^memory\.db$/iu, plugin: "dsh-memory" },
	{ file: /^memories\.db$/iu, plugin: "其它记忆插件" },
	{
		file: /^memory(?:_project)?(?:_[0-9a-z]+)?\.json$/iu,
		plugin: "@max-null/dsh-memory 或同款 JSON 存储"
	}
];
/**
* A column that means the table holds a conversation, not memories.
*
* Applied before anything is read: importing one's raw turns as facts is the
* worst possible failure of this feature — it looks like success, it doubles
* every conversation into the retrieval layer, and the only symptom is that
* search slowly fills with things the user said to somebody else.
*/
const INTAKE_TRANSCRIPT_COLUMNS = ["role", "speaker", "direction"];
/** Tables that live in a memory store but are not memories: settings, indexes, persona, logs. */
const INTAKE_SKIP_TABLE = /^(?:sqlite_|meta$|audit$|jobs$|traces$|usage|sessions?$|identit|persona|narrative$|impressions$|diary$|loom_|memory_edges$|event_facts$)|_fts/iu;
/** A table name that suggests memories rather than anything else in the file. */
const INTAKE_TABLE_HINT = /(?:memor|fact|note|item|record|entr(?:y|ies)|block|store|thought|knowledge|prefer|instruction)/iu;
/** Quote an identifier taken from `sqlite_master` so a table called `memory-data` still works. */
function quoteIdent(name) {
	return `"${name.replaceAll("\"", "\"\"")}"`;
}
/** The format a path is read as. Extension only — sniffing BOMs buys nothing here. */
function intakeFormatOf(path) {
	const lower = path.toLowerCase();
	if (lower.endsWith(".db") || lower.endsWith(".sqlite") || lower.endsWith(".sqlite3")) return "sqlite";
	if (lower.endsWith(".json")) return "json";
	if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) return "jsonl";
	return "text";
}
/**
* The harness home, derived from the store's own location.
*
* The shipped patch row puts the store at `<home>/memory/loom.db`, and every
* other memory plugin in this ecosystem does the same thing with its own file
* (`<home>/memory/memory.db`, `<home>/storages/memory.json`). So the parent of
* the `memory` directory *is* the home in practice, and that is enough to find
* the neighbours — no new config knob, no dependency on how the host was
* started. `$DSH_HOME` wins when it is set, because a relocated store must not
* silently point the scan at the old home.
* @param config - plugin config (only `path` is used).
* @returns the directory whose children to scan, or null when it cannot be known.
*/
function intakeHome(config) {
	const fromEnv = (process.env.DSH_HOME ?? "").trim();
	if (fromEnv.length > 0) return resolve(fromEnv);
	const dir = dirname(config.path);
	if (dir === "." || dir === "/" || dir.length === 0) return null;
	if (basename(dir) === "memory") return dirname(dir);
	return dir;
}
/** Name the plugin behind a file, or say the name is unknown. */
function intakePluginFor(path) {
	const name = basename(path);
	for (const known of INTAKE_KNOWN_FILES) if (known.file.test(name)) return known.plugin;
	return "未知记忆插件";
}
/** A short, stable label for prompts and reports: plugin name plus file name. */
function intakeLabel(entry) {
	return `${entry.plugin}（${basename(entry.path)}）`;
}
/** The identity of a file's current revision: enough to tell "unchanged" from "grew". */
function intakeFingerprint(entry) {
	return `${entry.bytes}:${entry.mtime}`;
}
/** Read one meta value that holds JSON, tolerating anything that is not. */
function intakeMeta(store, key, fallback) {
	try {
		const raw = store.getMeta(key);
		if (typeof raw !== "string" || raw.length === 0) return fallback;
		const value = JSON.parse(raw);
		return value;
	} catch {
		return fallback;
	}
}
/**
* The sources still worth offering: not dismissed, and not already imported
* since their last change.
*
* The fingerprint is what makes re-offering honest. A file the user already
* imported goes quiet — but if the other plugin wrote more memories after that,
* the file changed, and the new rows are exactly what a second offer would bring.
* @param store - the store holding the scan result.
* @returns entries from the last scan that nobody has answered yet.
*/
function pendingIntake(store) {
	const scanned = intakeMeta(store, "intake.scan", []);
	const dismissed = new Set(intakeMeta(store, "intake.dismissed", []));
	const imported = intakeMeta(store, "intake.imported", {});
	const out = [];
	for (const entry of Array.isArray(scanned) ? scanned : []) {
		if (typeof entry?.path !== "string") continue;
		if (dismissed.has(entry.path)) continue;
		const done = imported[entry.path];
		if (typeof done === "object" && done !== null && done.fingerprint === intakeFingerprint(entry)) continue;
		out.push(entry);
	}
	return out;
}
/** The candidate tables of a SQLite file: those carrying a text column and at least one row. */
function intakeTables(db) {
	const tables = [];
	for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
		const name = String(row["name"]);
		// `sqlite_*` is the engine's own bookkeeping; `*_fts*` is a shadow copy of a
		// table we already have. Reading either would double every row.
		if (name.startsWith("sqlite_") || /_fts/iu.test(name)) continue;
		if (INTAKE_SKIP_TABLE.test(name)) continue;
		let columns;
		try {
			columns = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all().map((column) => String(column["name"]));
		} catch {
			continue;
		}
		// A transcript table passes every other test — it has `text` and rows — so
		// the speaker column is what distinguishes 「他说过的话」 from 「他的记忆」.
		if (INTAKE_TRANSCRIPT_COLUMNS.some((column) => columns.includes(column))) continue;
		const text = INTAKE_TEXT_FIELDS.find((field) => columns.includes(field));
		if (text === undefined) continue;
		tables.push({
			name,
			columns,
			text,
			order: INTAKE_TIME_FIELDS.find((field) => columns.includes(field)) ?? null
		});
	}
	/*
	* Names first, everything else as a fallback. A store that has a `memories`
	* table and also a `scratch` table means the first is the memories; a store
	* with only `kv` means we have no name to go on and must read it anyway.
	*/
	const hinted = tables.filter((table) => INTAKE_TABLE_HINT.test(table.name));
	return hinted.length > 0 ? hinted : tables;
}
/**
* Read a SQLite memory file without touching it.
*
* Opened `readOnly`, so a foreign plugin that is still installed keeps its
* writer lock and nothing here can corrupt a store we do not own. WAL files are
* readable this way as long as the `-wal` sibling is readable too, which it is.
* @param path - the database file.
* @param limit - rows to actually read (the count is always complete).
* @returns records, the total row count, and a note when something was skipped.
*/
function readIntakeSqlite(path, limit) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const records = [];
		let total = 0;
		let notes = 0;
		for (const table of intakeTables(db)) {
			/*
			* One table at a time, each in its own catch. A store with a readable
			* `memories` and an odd `blobs` table must still import the memories;
			* letting one failure abort the file turns a partial success into
			* 「读不出来」, which is the least useful answer possible.
			*/
			try {
				const where = `${quoteIdent(table.text)} IS NOT NULL AND TRIM(${quoteIdent(table.text)}) <> ''`;
				const count = asNumber$1(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table.name)} WHERE ${where}`).get()["n"]);
				if (count === 0) continue;
				total += count;
				const remaining = limit - records.length;
				if (remaining <= 0) continue;
				const rows = intakeTableRows(db, table, where, Math.max(1, remaining));
				for (const row of rows) records.push({
					...row,
					__text: row[table.text],
					__table: table.name
				});
			} catch {
				notes++;
			}
		}
		return {
			records,
			total,
			note: notes > 0 ? `有 ${notes} 张表读不出来，跳过了` : ""
		};
	} finally {
		try {
			db.close();
		} catch {}
	}
}
/**
* Rows of one table, oldest first.
*
* `rowid` is the only ordering a foreign table is guaranteed to have — and even
* that fails on a `WITHOUT ROWID` table, where the first attempt throws with
* "no such column". The retry reads in whatever order the file gives, which for
* every store seen so far is insertion order.
*/
function intakeTableRows(db, table, where, limit) {
	const order = table.order === null ? "rowid" : quoteIdent(table.order);
	try {
		return db.prepare(`SELECT * FROM ${quoteIdent(table.name)} WHERE ${where} ORDER BY ${order} ASC LIMIT ${limit}`).all();
	} catch {
		return db.prepare(`SELECT * FROM ${quoteIdent(table.name)} WHERE ${where} LIMIT ${limit}`).all();
	}
}
/** The records inside a parsed JSON document, wherever the plugin kept them. */
function intakeRecordsOf(value) {
	if (Array.isArray(value)) return value;
	if (typeof value !== "object" || value === null) return [];
	for (const key of INTAKE_ARRAY_FIELDS) {
		const found = value[key];
		if (Array.isArray(found)) return found;
		if (typeof found === "object" && found !== null) return Object.values(found);
	}
	const values = Object.values(value);
	// `{"1": "…", "2": "…"}` and `["…", "…"]` are what an export button writes
	// when it has no schema to follow, and both are memories. Told apart from a
	// settings document by requiring every value to be a non-empty string.
	if (values.length > 0 && values.every((item) => typeof item === "string" && item.trim().length > 0)) return values;
	if (values.length > 0 && values.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) return values;
	return [];
}
/** Whether a parsed JSON value can be one memory: a sentence, or a record holding one. */
function intakeIsRecord(value) {
	return typeof value === "string" ? value.trim().length > 0 : typeof value === "object" && value !== null;
}
/**
* Read a JSON or JSONL memory file.
* @param raw - file contents.
* @param limit - rows to read; the count is complete either way.
* @param lines - true for one-object-per-line files.
* @returns records and the total count.
*/
function readIntakeJson(raw, limit, lines) {
	const records = [];
	let total = 0;
	if (lines) {
		for (const line of raw.split(/\r?\n/u)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			let value;
			try {
				value = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (!intakeIsRecord(value)) continue;
			total++;
			if (records.length < limit) records.push(value);
		}
		return {
			records,
			total,
			note: ""
		};
	}
	const parsed = JSON.parse(raw);
	for (const value of intakeRecordsOf(parsed)) {
		if (!intakeIsRecord(value)) continue;
		total++;
		if (records.length < limit) records.push(value);
	}
	return {
		records,
		total,
		note: ""
	};
}
/**
* Read a Markdown or plain-text memory file: one memory per bullet or line.
*
* This is the格式 of every "export your memories" button that exists, and of
* the notes people keep by hand, so it is worth supporting even though it
* carries no dates and no tags.
* @param raw - file contents.
* @param limit - rows to read.
* @returns records shaped like every other source.
*/
function readIntakeLines(raw, limit) {
	const records = [];
	let total = 0;
	let heading = "";
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		const headingMatch = /^#{1,6}\s+(.+)$/u.exec(trimmed);
		if (headingMatch !== null) {
			heading = headingMatch[1].trim();
			continue;
		}
		if (/^(?:```|~~~|---|===|\|)/u.test(trimmed)) continue;
		const bullet = /^(?:[-*+•]|\d+[.)、])\s+(.+)$/u.exec(trimmed);
		const text = bullet === null ? trimmed : bullet[1];
		if (text.length < 4) continue;
		total++;
		if (records.length >= limit) continue;
		records.push(heading.length > 0 ? {
			text,
			tags: heading
		} : { text });
	}
	return {
		records,
		total,
		note: ""
	};
}
/**
* Read one source file into raw records.
*
* Every failure is a return value, never a throw: a corrupt foreign file is the
* normal case here (that plugin may have been uninstalled mid-write), and a
* throw would take down the report that is supposed to explain it.
* @param entry - a scanned entry (needs `path` and `bytes`).
* @param limit - rows to read.
* @returns records plus the format, total count and any note.
*/
function readIntakeSource(entry, limit) {
	const format = intakeFormatOf(entry.path);
	if (entry.bytes > INTAKE_MAX_BYTES) return {
		ok: false,
		format,
		records: [],
		total: 0,
		note: `文件 ${humanSize(entry.bytes)}，超过 ${humanSize(INTAKE_MAX_BYTES)}，没读`
	};
	try {
		if (format === "sqlite") {
			const read = readIntakeSqlite(entry.path, limit);
			return {
				ok: true,
				format,
				...read
			};
		}
		const raw = readFileSync(entry.path, "utf8");
		const read = format === "json" ? readIntakeJson(raw, limit, false) : format === "jsonl" ? readIntakeJson(raw, limit, true) : readIntakeLines(raw, limit);
		return {
			ok: true,
			format,
			...read
		};
	} catch (error) {
		return {
			ok: false,
			format,
			records: [],
			total: 0,
			note: clip(String(error?.message ?? error), 80)
		};
	}
}
/** The sentence inside a foreign record. */
function intakeTextOf(raw) {
	if (typeof raw === "string") return raw;
	if (typeof raw !== "object" || raw === null) return "";
	if (typeof raw["__text"] === "string") return raw["__text"];
	for (const field of INTAKE_TEXT_FIELDS) {
		const value = raw[field];
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return "";
}
/** The tag list inside a foreign record, split from a string or copied from an array. */
function intakeTagsOf(raw) {
	if (typeof raw !== "object" || raw === null) return [];
	const out: string[] = [];
	for (const field of INTAKE_TAG_FIELDS) {
		const value = raw[field];
		const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,，;；\s|]+/u) : [];
		for (const part of parts) {
			if (typeof part !== "string") continue;
			const tag = squeeze(part).toLowerCase();
			if (tag.length === 0 || tag.length > 24) continue;
			if (!out.includes(tag)) out.push(tag);
			if (out.length >= 6) return out;
		}
	}
	return out;
}
/** Whether a foreign record was pinned — every plugin spells this differently. */
function intakePinnedOf(raw) {
	if (typeof raw !== "object" || raw === null) return false;
	for (const field of INTAKE_PIN_FIELDS) {
		const value = raw[field];
		if (value === true || value === 1) return true;
		if (typeof value === "string" && /^(?:1|true|yes|pinned)$/iu.test(value.trim())) return true;
	}
	return false;
}
/** The kind a foreign record claims, mapped onto ours, falling back to the same classifier we use for dialogue. */
function intakeKindOf(raw, text) {
	if (typeof raw === "object" && raw !== null) for (const field of INTAKE_KIND_FIELDS) {
		const value = raw[field];
		if (typeof value !== "string") continue;
		const mapped = INTAKE_KINDS.get(value.trim().toLowerCase());
		if (mapped !== undefined) return mapped;
	}
	return parseKind(void 0, text);
}
/** The moment a foreign row was written, in milliseconds — or null when the file does not say. */
function intakeTimeOf(raw, now) {
	if (typeof raw !== "object" || raw === null) return null;
	for (const field of INTAKE_TIME_FIELDS) {
		const value = raw[field];
		const numeric = typeof value === "number" ? value : typeof value === "string" && /^\d{9,14}$/u.test(value.trim()) ? Number(value.trim()) : Number.NaN;
		if (!Number.isFinite(numeric) || numeric <= 0) continue;
		// Seconds or milliseconds: anything before 1973 in milliseconds is a second
		// stamp, and no memory is that old.
		const ms = numeric < 1e11 ? Math.round(numeric * 1e3) : Math.round(numeric);
		if (ms <= 0) continue;
		// A clock-skewed file must not produce a memory from 2038.
		return ms > now + DAY_MS ? now : ms;
	}
	return null;
}
/** The stable id of a foreign row, kept only to describe it ("第 17 条"). */
function intakeIdOf(raw) {
	if (typeof raw !== "object" || raw === null) return null;
	for (const field of INTAKE_ID_FIELDS) {
		const value = raw[field];
		if (typeof value === "number" || typeof value === "string") return String(value);
	}
	return null;
}
/**
* Whether a foreign row says it is no longer in force.
*
* `preferences` has an `active` column, and since 0.2.28 something finally
* writes 0 into it. Without this check, importing from another install (or from
* our own `memory_export`) would resurrect every rule the user had retired —
* the one thing the retire path exists to prevent. Only the explicit flags are
* read; an unknown shape is treated as active, because refusing to import is
* louder than importing something the user can then forget.
* @param raw - one foreign record.
* @returns true when the record marks itself inactive.
*/
function intakeRowRetired(raw) {
	if (typeof raw !== "object" || raw === null) return false;
	const active = raw["active"];
	return active === 0 || active === "0" || active === false || active === "false";
}
/**
* Turn raw foreign records into rows this store can take.
*
* The filters are the same ones the dialogue path applies, for the same
* reasons: a four-character fragment is not a memory, a credential must never
* be copied into a second file, and an over-long row is a paragraph somebody
* pasted rather than a fact — it keeps its head and is counted.
* @param records - raw records from one source.
* @param plugin - where they came from.
* @param now - clock, for records that carry no date.
* @returns accepted rows and what was dropped, by reason.
*/
function normalizeIntakeRows(records, plugin, now) {
	const rows = [];
	const dropped = {
		short: 0,
		secret: 0,
		long: 0,
		retired: 0
	};
	for (const raw of records) {
		if (intakeRowRetired(raw)) {
			dropped.retired++;
			continue;
		}
		const text = squeeze(intakeTextOf(raw));
		if (text.length < 4) {
			dropped.short++;
			continue;
		}
		if (containsSecret(text)) {
			dropped.secret++;
			continue;
		}
		let kept = text;
		if (text.length > INTAKE_MAX_CHARS) {
			kept = `${text.slice(0, INTAKE_MAX_CHARS)}…`;
			dropped.long++;
		}
		rows.push({
			text: kept,
			kind: intakeKindOf(raw, kept),
			tags: intakeTagsOf(raw),
			pinned: intakePinnedOf(raw),
			createdAt: intakeTimeOf(raw, now),
			externalId: intakeIdOf(raw),
			plugin
		});
		if (rows.length >= INTAKE_MAX_ROWS) break;
	}
	return {
		rows,
		dropped
	};
}
/**
* Scan the disk for memory files left by other plugins.
*
* Bounded on purpose: three `readdir` calls and one open per candidate, no
* recursion. A startup that walks the home directory would show up as a slow
* boot on machines with a large `~/.dsh`, and the payoff would be zero — every
* plugin that stores memories here uses one of these three shapes.
* @param config - plugin config, for the home and our own file name.
* @returns entries with `path`, `plugin`, `format`, `bytes`, `mtime`, `rows` (null when unreadable).
*/
function scanIntake(config) {
	const home = intakeHome(config);
	const candidates = [];
	const push = (path) => {
		if (candidates.some((entry) => entry.path === path)) return;
		candidates.push(path);
	};
	const consider = (dir, filter) => {
		let names;
		try {
			names = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const item of names) {
			if (!item.isFile()) continue;
			if (!INTAKE_FILE.test(item.name)) continue;
			if (filter !== void 0 && !filter(item.name)) continue;
			push(join(dir, item.name));
		}
	};
	if (home !== null) {
		// The `memory` directory next to our own store: one plugin, one file.
		consider(join(home, "memory"), (name) => !/^loom\.db(?:-(?:wal|shm))?$/u.test(name));
		// Storage-layer JSON (`$DSH_HOME/storages/memory.json`).
		consider(join(home, "storages"), (name) => INTAKE_NAME_HINT.test(name));
		// One level deeper, for plugins that own a directory of their own.
		let subdirs: string[];
		try {
			subdirs = readdirSync(home, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
		} catch {
			subdirs = [];
		}
		for (const name of subdirs) {
			if (name === "memory" || name === "storages" || name.startsWith(".")) continue;
			consider(join(home, name), (file) => INTAKE_NAME_HINT.test(file) || INTAKE_NAME_HINT.test(name));
		}
	}
	// A project-scoped memory file follows the repository, so it is not under the home.
	consider(join(process.cwd(), ".dsh", "storages"), (name) => INTAKE_NAME_HINT.test(name));
	const entries = [];
	const own = resolve(config.path);
	for (const path of candidates) {
		let stat;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.size === 0) continue;
		// Our own store, matched by absolute path: the name filter above already
		// skips `loom.db`, but a relocated or renamed store would slip through.
		if (resolve(path) === own) continue;
		const entry = {
			path,
			plugin: intakePluginFor(path),
			format: intakeFormatOf(path),
			bytes: stat.size,
			mtime: Math.round(stat.mtimeMs),
			rows: null as number | null,
			note: ""
		};
		const read = readIntakeSource(entry, 1);
		entry.rows = read.ok ? read.total : null;
		entry.note = read.note;
		entries.push(entry);
	}
	entries.sort((a, b) => b.mtime - a.mtime);
	return entries.slice(0, 8);
}
/**
* Decide what a source would add, without writing anything.
*
* Duplicates are matched by exact text against the live store, which is the
* same ledger a second import consults — no side table to drift, and deleting a
* memory then re-importing it brings it back, which is what a person expects.
* @param store - the store to compare against.
* @param identityId - whose memories these will become.
* @param rows - normalized rows from one source.
* @returns accepted rows with kind/domain assigned, plus the drop counts.
*/
function planIntake(store, identityId, rows) {
	const existing = new Set();
	let known;
	try {
		known = store.factsForIdentity(identityId, 5000);
	} catch {
		known = [];
	}
	for (const fact of known) existing.add(squeeze(fact.text));
	// Standing instructions are not facts. Without this second ledger, importing
	// the same file twice grows one preference row per run — silently, because
	// 事实 那条线一条都没动。
	try {
		for (const text of store.preferenceTexts(identityId)) existing.add(squeeze(text));
	} catch {}
	const seen = new Set();
	const accept = [];
	let duplicates = 0;
	let downgraded = 0;
	for (const row of rows) {
		const key = squeeze(row.text);
		if (key.length === 0) continue;
		if (existing.has(key) || seen.has(key)) {
			duplicates++;
			continue;
		}
		seen.add(key);
		/*
		* A plan is a promise this engine will follow up on a date it computed.
		* A foreign row has no usable date — the phrase 「下周三」 was resolved
		* against *that* plugin's clock, and re-resolving it against today would
		* invent a deadline. So an imported plan is stored as a fact and keeps
		* its wording; it is not a thing to chase.
		*/
		const plan = row.kind === "plan";
		if (plan) downgraded++;
		accept.push({
			...row,
			kind: plan ? "fact" : row.kind,
			domain: detectDomain(row.text).domain,
			salience: readEmotion(row.text).salience,
			wasPlan: plan
		});
	}
	return {
		accept,
		duplicates,
		downgraded
	};
}
/**
* Stability for an imported row, floored by its own age.
*
* Without this, an import is a silent no-op for anything old: strength is
* `base × (1 + age/S)^-d`, so a two-year-old row entering at `sInitial` lands
* at a seventh of a fresh one and never clears a relevance floor. We did not
* observe those two years of neglect, so we do not charge for them — an
* imported memory starts at half strength and grows from there.
* @param config - decay settings.
* @param ageDays - how old the row is.
* @returns stability in days, never below `sInitial`.
*/
function importedStability(config, ageDaysValue) {
	return Math.max(config.decay.sInitial, Math.max(0, ageDaysValue));
}
/**
* Write an import.
*
* The path is deliberately the same one consolidation uses: everything becomes a
* fact with a domain, a kind, a salience and a source. Nothing here invents a due
* date, and nothing here calls a model — aliases are a separate, explicitly-priced
* step.
*
* D1-F3-R1 changed one thing: instructions used to go straight into the
* preference table, and that table is the resident zone — every turn, in the
* block, treated as a standing rule. An external file cannot supply a speaker:
* the row says what it says, not who said it, and a field that claims `user` is
* the file's own assertion. So they land as facts with `promisor: unknown` and
* never enter the zone. Nothing is dropped; `memory_search` still finds them.
* @param deps - engine and config.
* @param plan - output of `planIntake`.
* @param plugin - source label, recorded on every row.
* @param now - write clock.
* @returns counts by outcome.
*/
function writeIntake(deps, plan, plugin, now) {
	const { engine, config } = deps;
	const store = engine.store;
	const identity = store.ensureMaster(MASTER_ID, config.ownerName, now);
	const byKind: Record<string, number> = {};
	let preferences = 0;
	let deferred = 0;
	for (const row of plan.accept) {
		const at = row.createdAt ?? now;
		/*
		* D1-F3-R1：外部文件里的「要求」不再直接进偏好区。
		*
		* 外部导入只有"文件这么写"，没有"谁说的"——`row` 里即便有 `role` /
		* `saidBy` 字段，那也是文件自己声明的，不是 `l0.role`。偏好区是常驻区，
		* 放错一次的代价是每轮都在，所以这里降级成事实并留审计。
		*/
		if (row.kind === "instruction") {
			deferred++;
			store.audit(MASTER_ID, "attribution.defer.preference", "fact", null, {
				text: row.text,
				plugin,
				promisor: "unknown",
				promisorBasis: "external_import"
			}, now);
		}
		const stability = importedStability(config, ageDays(now, at));
		const id = store.insertFact({
			identityId: identity.id,
			text: row.text,
			kind: row.kind,
			source: `import:${plugin}`,
			domain: row.domain,
			tags: [row.domain, row.kind, plugin],
			salience: row.salience,
			base: baseFromSalience(row.salience),
			stability,
			stabilityMax: Math.max(stability * config.decay.sMaxMultiplier, stability),
			confidence: .6,
			ttl: "none",
			expiresAt: null,
			dueFrom: null,
			pinned: row.pinned,
			fromVisitor: false,
			isolated: false,
			sourceIds: [],
			evidence: {
				importedFrom: plugin,
				importedAt: now,
				originalAt: row.createdAt,
				wasPlan: row.wasPlan === true || void 0,
				externalId: row.externalId,
				/*
				* D1-F3：外部插件的条目没有 `l0`、没有 role、连原文都不一定有。
				* 主体写 `unknown`，来源写 `external_import`，这样「导入的旧计划
				* 不会到期追问」就不是靠读侧兜底，而是写入时就标清楚了。
				*/
				promisor: "unknown",
				promisorBasis: "external_import",
				promisorVersion: 1
			},
			aliases: [],
			aliasLimit: config.consolidation.aliasCount,
			createdAt: at,
			updatedAt: at
		});
		// The foreign tags are not just metadata: they go into the same `tokens`
		// column and the same index as the text, so a row stored with its original
		// tags is findable by the words its own author filed it under.
		if (id > 0 && (row.tags ?? []).length > 0) store.updateFactText(id, row.text, [row.domain, row.kind, plugin, ...row.tags], row.salience, baseFromSalience(row.salience), at);
		byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
	}
	store.audit(MASTER_ID, "intake.import", "fact", null, {
		plugin,
		facts: plan.accept.length - preferences,
		preferences,
		deferred,
		duplicates: plan.duplicates
	}, now);
	return {
		identity,
		byKind,
		preferences,
		/*
		* D1-F3-R1：`preferences` 现在恒为 0（没有一条外部要求能自带可信主体），
		* 但字段留着：它的意思是"进了常驻区的条数"，删掉会让调用方读不到这个数
		* 而以为一切照旧。`deferred` 是被降级的要求条数，文案按它说话。
		*/
		deferred,
		facts: plan.accept.length - preferences
	};
}
/** "tech 12 · money 3" — the domain spread of a plan, biggest first. */
function intakeSpread(list, pick) {
	const counts = new Map();
	for (const row of list) {
		const key = pick(row);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => `${key} ${count}`).join(" · ");
}
/** How many model calls a batch of facts costs at the current batch size. */
function intakeCallEstimate(rows) {
	return Math.ceil(rows / INTAKE_ALIAS_BATCH);
}
/**
* The prompt that rebuilds aliases for facts that have none.
*
* Same rule as the extraction prompt, and for the same measured reason: an
* alias is the words the user would *ask* with, not another name for the thing.
* Applied to imported rows it matters more, not less — those sentences were
* written by a different product's prompt, so they share even less vocabulary
* with the way this user talks today.
* @param items - facts to write aliases for.
* @param locale - output language.
* @param limit - aliases per fact.
* @returns the user prompt.
*/
function aliasBackfillPrompt(items, locale, limit) {
	const language = locale === "zh" ? "中文" : "English";
	const lines = items.map((item, index) => `${index}. ${item.text}`);
	return [
		`给下面 ${items.length} 条记忆各补 ${limit} 个检索别名。用${language}输出。`,
		"",
		"规则：",
		"- 别名是「用户下次会用什么话问起这件事」，不是这件事的另一个名字。「下周三体检」的别名是「身体怎么样」「什么时候去查」；写「健康检查」等于没写，因为他不会那样问。",
		"- 每条 2–3 个，每个 ≤6 字，口语，带具体对象名（项目名 / 工具名 / 人名 / 地点）。",
		"- 不要「工作」「心情」「事情」这类泛词，不要只写「怎么样」这种离开对象就没意义的问句壳，不要照抄原句。",
		"- 一条实在想不出问法就给空数组，不要编。",
		"",
		"记忆：",
		...lines,
		"",
		"输出 JSON：",
		"{\"items\":[{\"i\":0,\"a\":[\"…\",\"…\"]}]}"
	].join("\n");
}
/** The alias-rebuild system message. */
const ALIAS_SYSTEM = "你是一个严谨的记忆检索助手。你只输出 JSON，不输出任何解释。";
/**
* Re-scan the disk, at most every `INTAKE_SCAN_MS` unless forced.
*
* The throttle is the whole reason this can sit in a 60-second tick: a rescan
* is a handful of `readdir` calls plus one open per candidate, which is fine
* once every six hours and pure waste every minute.
* @param config - plugin config.
* @param store - where the result is parked for the prompt and the doctor.
* @param options.force - scan now regardless of the last scan.
* @param options.now - clock.
* @returns the pending (not dismissed, not already imported) entries.
*/
function refreshIntake(config, store, options: { now?: number; force?: boolean } = {}) {
	const now = options.now ?? Date.now();
	if (options.force !== true) {
		const last = Number(store.getMeta("intake.scanAt") ?? 0);
		if (Number.isFinite(last) && now - last < INTAKE_SCAN_MS) return pendingIntake(store);
	}
	try {
		const entries = scanIntake(config);
		store.setMeta("intake.scanAt", String(now));
		store.setMeta("intake.scan", JSON.stringify(entries));
	} catch {
		// A scan failure must not erase the previous result: the old list is still
		// the best answer available, and an empty one reads as "nothing to offer".
	}
	return pendingIntake(store);
}
/**
* Remember that a source was imported at this revision.
*
* The fingerprint is what stops the offer from repeating: the next scan sees
* the same bytes and the same mtime, and `pendingIntake` drops it. If the other
* plugin writes another memory tomorrow, the file changes and the offer comes
* back — with only the new rows, because duplicates are matched by text.
* @param engine - for the store.
* @param entry - the source.
* @param plan - what was taken from it.
* @param now - clock.
*/
function recordImported(engine, entry, plan, now) {
	try {
		const imported = intakeMeta(engine.store, "intake.imported", {});
		const map = typeof imported === "object" && imported !== null && !Array.isArray(imported) ? imported : {};
		map[entry.path] = {
			at: now,
			fingerprint: intakeFingerprint(entry),
			rows: plan.accept.length,
			duplicates: plan.duplicates
		};
		engine.store.setMeta("intake.imported", JSON.stringify(map));
	} catch {}
}
/** The route a session last used, so a maintenance call follows the conversation. */
function routeOf(engine, sessionId) {
	const route: { provider?: string; model?: string } = {};
	try {
		const session = engine.store.getSession(sessionId);
		if (typeof session?.lastProvider === "string" && session.lastProvider.length > 0) route.provider = session.lastProvider;
		if (typeof session?.lastModel === "string" && session.lastModel.length > 0) route.model = session.lastModel;
	} catch {}
	return route;
}
/** A date for a report line, degrading to ISO when the zone is unknown or the engine closed. */
function intakeStamp(ms, timezone) {
	try {
		return formatDateTime(ms, timezone);
	} catch {
		try {
			return new Date(ms).toLocaleString("zh-CN", { hour12: false });
		} catch {
			return String(ms);
		}
	}
}
/** One candidate on its own line: what it is, how much, where, and when it changed. */
function intakeEntryLine(entry, index, timezone) {
	const count = entry.rows === null ? (entry.note.length > 0 ? entry.note : "条数未知") : `${entry.rows} 条`;
	return `${index + 1}. ${intakeLabel(entry)} · ${count} · ${humanSize(entry.bytes)} · 修改于 ${intakeStamp(entry.mtime, timezone)}\n   ${entry.path}`;
}
/** The list a bare call returns: what is on disk, and what to do about it. */
function renderIntakeList(entries, timezone) {
	if (entries.length === 0) return "没找到别的记忆插件留下的记忆文件。如果你有一份导出的记忆文件，把路径给我（或把文件拖进聊天窗口）：memory_import(path=\"…\") 会先给你看清单，不写库。";
	return [
		`检测到 ${entries.length} 份别的记忆插件留下的记忆（不会自动导入）：`,
		...entries.map((entry, index) => intakeEntryLine(entry, index, timezone)),
		"",
		"调 memory_import(source=1) 看清单和代价——这一步只读，不写库。"
	].join("\n");
}
/**
* The preview: everything a person needs to say yes or no without opening a terminal.
*
* Three numbers have to be visible or the question is not answerable: what will
* actually land (after duplicates), what will be dropped and why, and what the
* optional alias step costs. The last one is the only part that spends money,
* so it is printed as a call count, not as "有成本".
* @param input - source entry, read result, plan and the alias estimate.
* @returns the preview text.
*/
function renderIntakePreview(input) {
	const { entry, read, plan, dropped, aliasLimit, timezone, budget } = input;
	const facts = plan.accept.length - plan.accept.filter((row) => row.kind === "instruction").length;
	const instructions = plan.accept.length - facts;
	const lines = [
		`【预览】${intakeLabel(entry)} · ${read.format === "sqlite" ? "SQLite" : read.format === "json" ? "JSON" : read.format === "jsonl" ? "JSONL" : "纯文本"} · ${humanSize(entry.bytes)} · 修改于 ${intakeStamp(entry.mtime, timezone)}`,
		`${entry.path}`,
		"",
		`读出来 ${read.total} 条，会导入 ${plan.accept.length} 条：`
	];
	if (plan.accept.length > 0) {
		lines.push(`  按类型：${intakeSpread(plan.accept, (row) => row.kind)}`);
		lines.push(`  按领域：${intakeSpread(plan.accept, (row) => row.domain)}`);
	}
	const skipped: string[] = [];
	if (read.note.length > 0) skipped.push(read.note);
	if (plan.duplicates > 0) skipped.push(`重复 ${plan.duplicates} 条（库里已经有一模一样的话）`);
	if (dropped.short > 0) skipped.push(`太短 ${dropped.short} 条`);
	if (dropped.secret > 0) skipped.push(`疑似密钥 ${dropped.secret} 条（不搬）`);
	if (dropped.long > 0) skipped.push(`${dropped.long} 条太长，只留了前 ${INTAKE_MAX_CHARS} 字`);
	if (dropped.retired > 0) skipped.push(`已收回的 ${dropped.retired} 条（在源里已经标为不再适用，不搬）`);
	if (read.total > INTAKE_MAX_ROWS) skipped.push(`超过 ${INTAKE_MAX_ROWS} 条的部分这次没读`);
	if (skipped.length > 0) lines.push(`  跳过：${skipped.join(" · ")}`);
	if (plan.downgraded > 0) lines.push(`  旧计划 ${plan.downgraded} 条：原文件里没有能用的日期，按事实存放，不会到期追问`);
	if (instructions > 0) lines.push(`  要求 ${instructions} 条会进常驻区（每轮都在眼前），其余进召回层`);
	if (facts > 0) {
		const calls = intakeCallEstimate(facts);
		const aliasesOff = aliasLimit <= 0;
		lines.push(aliasesOff ? "  检索别名：已在配置里关闭，导入后只能按原话搜到" : `  检索别名：这 ${facts} 条导进来时没有别名。补别名要调模型 ${calls} 次（每批 ${INTAKE_ALIAS_BATCH} 条），计入今天的调用预算${budget === null ? "" : `（今天还剩 ${budget} 次）`}。不补也能用，只是换个说法就搜不到。`);
	}
	lines.push("");
	lines.push(`确认要导入：memory_import(${input.selector}, confirm=true)${facts > 0 && aliasLimit > 0 ? `；想顺手补别名再加 aliases=true` : ""}`);
	lines.push(`不想要：memory_import(${input.selector}, dismiss=true)，以后不再提这件事`);
	lines.push("导入只读源文件，不删不改；它原来的插件卸载了也还在。");
	return lines.join("\n");
}
/** What actually landed. */
function renderIntakeDone(input) {
	const { entry, plan, written, aliasLimit } = input;
	const lines = [`【已导入】${intakeLabel(entry)} → ${plan.accept.length} 条`];
	if (plan.accept.length > 0) {
		lines.push(`  按类型：${intakeSpread(plan.accept, (row) => row.kind)}`);
		lines.push(`  按领域：${intakeSpread(plan.accept, (row) => row.domain)}`);
		if (written.preferences > 0) lines.push(`  ${written.preferences} 条要求进了常驻区，每轮都会出现在记忆里`);
		/*
		* D1-F3-R1：外部文件里的「要求」不再进常驻区。说清楚它去哪了，否则
		* 「导入成功」和「我在记忆块里找不到那条规矩」会变成一对矛盾的说法。
		*/
		if (written.deferred > 0) lines.push(`  ${written.deferred} 条要求来自外部文件、说话者无法核实：存成普通事实，不进常驻区（搜索得到，不会每轮出现）`);
	}
	if (plan.duplicates > 0) lines.push(`  跳过重复 ${plan.duplicates} 条`);
	lines.push(`  源文件没动：${entry.path}`);
	const facts = written.facts;
	if (facts > 0 && aliasLimit > 0) lines.push(`  这 ${facts} 条还没有别名：memory_import(aliases=true) 可以批量补（要调模型，${intakeCallEstimate(facts)} 次调用）`);
	return lines.join("\n");
}
/** The alias pass, reported as what it did rather than what it tried. */
function renderAliasReport(result) {
	if (!result.ok && result.reason === "disabled") return "检索别名在配置里关着（consolidation.aliasCount = 0），没有可补的。";
	if (!result.ok && result.reason === "no-model") return "这台机器上没有可用的模型路由，补不了别名。换回有模型的会话再试，或者等它重新整合时自己长出来。";
	const lines = [`【别名】补了 ${result.filled} 条 · 模型调用 ${result.calls} 次`];
	if (result.asked > 0) lines.push(`  这批看了 ${result.asked} 条`);
	if (result.reason === "budget") lines.push(`  今天的调用预算用完了，还剩 ${result.remaining} 条没补；明天再调一次会接着补`);
	else if (result.reason === "failed") lines.push(`  有一次调用失败，停下了；还剩 ${result.remaining} 条，再调一次会重试`);
	else if (result.remaining > 0) lines.push(`  还剩 ${result.remaining} 条（这次的上限到了），再调一次接着补`);
	if (result.filled === 0 && result.reason === "done") lines.push("  模型没给出可用的别名——它可能觉得这些句子已经够直白。这不影响记忆本身。");
	return lines.join("\n");
}

