import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DataCorruption } from "../../domain/errors.js";

/**
 * 打开**已存在**的 SQLite 库，只读。
 *
 * 三条硬约束（本批的红线）：
 *   1. **绝不创建库**。路径不存在直接抛 `DataCorruption`。旧版 `openDatabase`
 *      是"打开或创建"，重写期最危险的动作就是让某个新入口顺手建出一个空库，
 *      然后旧库看起来"丢了"。
 *   2. **绝不迁移**。只读 `PRAGMA user_version` 做版本记录；版本不在已知集合里
 *      就拒绝打开（抛错），而不是尝试升级。v13 的写入必须由专门的迁移批次负责。
 *   3. **默认只读**。写连接要显式传 `readOnly: false`，且本批没有任何调用方这样做。
 *
 * 为什么不是 `Repository` 的实现：仓储的语义是"给我某个身份的记忆"，需要先有
 * `AccessScope → WHERE` 的翻译与区间完整性校验（B1 那套判据）。本批只验证
 * "能安全地打开旧库并说出它的版本"，其余留给下一批。
 */
export interface OpenExistingOptions {
	readonly path: string;
	/** 默认 true。写成 false 需要显式理由，且本批不提供写入路径。 */
	readonly readOnly?: boolean;
	/** 允许的 `user_version` 集合。缺省则不校验（仅诊断用）。 */
	readonly knownSchemaVersions?: readonly number[];
}

export interface SqliteConnection {
	readonly path: string;
	/** 打开时读到的 `user_version`。 */
	readonly schemaVersion: number;
	readonly readOnly: boolean;
	/** 原始句柄。仅 Infrastructure 内部与诊断使用，不得外泄给 Application。 */
	readonly db: DatabaseSync;
	close(): void;
}

export function openExistingDatabase(options: OpenExistingOptions): SqliteConnection {
	const readOnly = options.readOnly ?? true;
	if (!existsSync(options.path)) {
		throw new DataCorruption("库文件不存在；本骨架不会创建新库", { path: options.path });
	}

	const db = new DatabaseSync(options.path, { readOnly });
	try {
		const row = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
		const schemaVersion = Number(row?.user_version ?? 0);
		if (!Number.isInteger(schemaVersion)) {
			throw new DataCorruption("user_version 不是整数", { path: options.path, raw: String(row?.user_version) });
		}
		const known = options.knownSchemaVersions;
		if (known !== undefined && !known.includes(schemaVersion)) {
			throw new DataCorruption("库版本不在已知集合内，拒绝打开（不做自动迁移）", {
				path: options.path,
				schemaVersion,
				known: [...known]
			});
		}
		let closed = false;
		return {
			path: options.path,
			schemaVersion,
			readOnly,
			db,
			close: () => {
				if (closed) return;
				closed = true;
				db.close();
			}
		};
	} catch (error) {
		/* 打开后任何一步失败都要关连接，否则 Windows 上文件句柄会挡住后续操作。 */
		try {
			db.close();
		} catch {
			/* 关闭失败不能盖住原始错误。 */
		}
		throw error;
	}
}
