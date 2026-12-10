/**
* A human-readable mirror of the `diary` table.
*
* The diary is the least important layer on purpose (Q63): it is written for the
* assistant's own sake, never searched, and never competes for recall budget.
* Because it is not weighted, the owner would otherwise only ever see it through
* SQLite. So instead of promoting it in the ranking, each day is exported as
* plain Markdown next to the database — any file manager can read it.
*
* The folder is resolved *relative to `path`*, never as an absolute path, so a
* checkout on someone else's machine writes into its own folder.
* @param dbPath - the database path from the config.
* @param dir - the configured sub-folder; absolute values are honoured as-is.
* @returns the folder to write into, or `null` when the mirror is off.
*/
function diaryMirrorRoot(dbPath: string, dir: string): string | null {
	const trimmed = dir.trim();
	if (trimmed.length === 0 || dbPath === ":memory:") return null;
	try {
		return isAbsolute(trimmed) ? trimmed : join(dirname(dbPath), trimmed);
	} catch {
		return null;
	}
}
/** `HH:MM` in the deployment zone, falling back to the host clock. */
function clockIn(ts: number, timezone: string | null | undefined): string {
	if (timezone !== null && timezone !== void 0 && isValidTimeZone(timezone)) {
		const parts = localParts(ts, timezone);
		return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
	}
	const at = new Date(ts);
	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}
/**
* Markdown for one day, grouped by identity.
* @param dayKeyValue - the `YYYY-MM-DD` key the entries were stored under.
* @param rows - entries from `diaryOnDay`, oldest first.
* @param locale - block language.
* @param timezone - deployment zone, for the timestamps.
*/
function renderDiaryDay(dayKeyValue: string, rows: { id: number; entry: string; createdAt: number; name: string }[], locale: "zh" | "en", timezone: string | null | undefined): string {
	const zh = locale === "zh";
	const lines = [zh ? `# 日记 ${dayKeyValue}` : `# Diary ${dayKeyValue}`, ""];
	const groups = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const list = groups.get(row.name) ?? [];
		list.push(row);
		groups.set(row.name, list);
	}
	for (const [name, entries] of groups) {
		lines.push(`## ${name}`, "");
		for (const entry of entries) lines.push(`- ${clockIn(entry.createdAt, timezone)} ${entry.entry}`);
		lines.push("");
	}
	lines.push(zh ? "> 由 memory-loom 从 diary 表导出，只读镜像；以数据库为准。" : "> Exported read-only from the memory-loom `diary` table; the database wins.");
	lines.push("");
	return lines.join("\n");
}
