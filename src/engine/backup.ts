const SNAPSHOT_PATTERN = /^loom-\d{4}-\d{2}-\d{2}-\d{4}\.db$/u;
/** Where snapshots live: an explicit directory, or `backups/` beside the store. */
function backupDirFor(dbPath: string, configured: string): string {
	if (configured.length > 0) return isAbsolute(configured) ? configured : join(dirname(dbPath), configured);
	return join(dirname(dbPath), "backups");
}
/** Names of the snapshots already in `dir`, oldest first (the name sorts by time). */
function listSnapshots(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => SNAPSHOT_PATTERN.test(name)).sort();
	} catch {
		return [];
	}
}
/** Milliseconds of the newest snapshot, or null when there is none. */
function latestSnapshotMs(dir: string): number | null {
	const names = listSnapshots(dir);
	if (names.length === 0) return null;
	try {
		return statSync(join(dir, names[names.length - 1])).mtimeMs;
	} catch {
		return null;
	}
}
/**
* When the last snapshot was taken, as recorded in the store. Null for a store
* written before this key existed (callers then fall back to the file time).
*/
function backupLastAt(store: InstanceType<typeof MemoryStore>) {
	const raw = Number(store.getMeta("backup.lastAt") ?? 0);
	return Number.isFinite(raw) && raw > 0 ? raw : null;
}
/** Keep the newest `keep` snapshots, drop the rest. */
function pruneSnapshots(dir: string, keep: number): string[] {
	const names = listSnapshots(dir);
	const excess = names.slice(0, Math.max(0, names.length - keep));
	for (const name of excess) {
		try {
			rmSync(join(dir, name), { force: true });
		} catch {}
	}
	return excess;
}
/**
* Take a snapshot if the newest one is older than `everyHours`.
*
* `VACUUM INTO` writes a consistent copy through the live connection, so it
* already contains everything still sitting in the WAL — copying `loom.db` by
* hand does not, which is why the README used to ask for two files.
*
* 「上一份是什么时候」由 `backup.lastAt` 记在库里，不靠文件 mtime。mtime 是
* **真实时钟**，而这个判断用的是 `now`（会话时钟、评测的虚拟时钟、用户改过的
* 系统时钟）。两者一旦不同，备份要么停（mtime 在未来），要么**每一轮都做一次**
* （mtime 在 `everyHours` 之前）：2.2 自然榜在 2,100 轮之后每轮 190 ms，多出来的
* 全是这个 `VACUUM INTO`（§105.9 那个「没定位的陡增」）。
*
* @returns the snapshot path, or null when the last one is still fresh.
*/
function snapshotStore(deps: {
	db: DatabaseSync;
	dir: string;
	now: number;
	timezone: string | null;
	everyHours: number;
	hasContent: boolean;
	lastAt: number | null;
	record?: (ms: number) => void;
}) {
	const { db, dir, now, timezone, everyHours, hasContent, lastAt, record } = deps;
	if (!hasContent) return null;
	/* 记录只在快照文件还在时才算数：用户把 `backups/` 删了、或者换了备份目录，
	 * 库里那条「上次备份」就是谎话，这时要立刻补一份。 */
	const previous = listSnapshots(dir).length === 0 ? null : lastAt ?? latestSnapshotMs(dir);
	if (previous !== null && now - previous < everyHours * 36e5) return null;
	mkdirSync(dir, { recursive: true });
	const label = formatDateTime(now, timezone).replaceAll(" ", "-").replaceAll(":", "");
	const target = join(dir, `loom-${label}.db`);
	/* 同一分钟已经拍过（时钟被拨回去时会重名）：记下这次判断，别每轮都来问一遍。 */
	if (existsSync(target)) {
		record?.(now);
		return null;
	}
	db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
	record?.(now);
	return target;
}

