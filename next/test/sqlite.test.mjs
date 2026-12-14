import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openExistingDatabase } from '../dist/infrastructure/sqlite/connection.js';

/** 造一个只含 user_version 的临时库，模拟"用户已有的旧库"。 */
function makeDatabase(dir, version) {
	const path = join(dir, `loom-${version}.db`);
	const db = new DatabaseSync(path);
	db.exec(`PRAGMA user_version = ${version}`);
	db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, text TEXT)');
	db.prepare('INSERT INTO probe (text) VALUES (?)').run('逐字原话');
	db.close();
	return path;
}

test('打开不存在的库：拒绝，且不创建文件', () => {
	const dir = mkdtempSync(join(tmpdir(), 'loom-next-'));
	try {
		const path = join(dir, 'nope.db');
		assert.throws(() => openExistingDatabase({ path }), (error) => error.code === 'data-corruption');
		assert.equal(existsSync(path), false, '绝不能顺手建出一个空库');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('打开已存在的库：默认只读，读到真实 user_version，close 幂等', () => {
	const dir = mkdtempSync(join(tmpdir(), 'loom-next-'));
	try {
		const path = makeDatabase(dir, 12);
		const connection = openExistingDatabase({ path, knownSchemaVersions: [12] });
		assert.equal(connection.schemaVersion, 12);
		assert.equal(connection.readOnly, true);
		assert.equal(Number(connection.db.prepare('SELECT COUNT(*) AS n FROM probe').get().n), 1);
		assert.throws(() => connection.db.exec("INSERT INTO probe (text) VALUES ('x')"), /readonly|read-only/i);
		connection.close();
		connection.close();
		assert.equal(existsSync(path), true, '只读打开不该删掉库文件');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('版本不在已知集合：拒绝打开，且不尝试迁移', () => {
	const dir = mkdtempSync(join(tmpdir(), 'loom-next-'));
	try {
		const path = makeDatabase(dir, 13);
		assert.throws(
			() => openExistingDatabase({ path, knownSchemaVersions: [12] }),
			(error) => error.code === 'data-corruption' && error.details.schemaVersion === 13
		);
		/* 拒绝之后仍能用原始驱动打开，证明流程没有把它改坏。 */
		const probe = new DatabaseSync(path, { readOnly: true });
		assert.equal(Number(probe.prepare('PRAGMA user_version').get().user_version), 13, '迁移绝不能被隐式触发');
		probe.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('不给 knownSchemaVersions 时只读取版本、不做判断（诊断用）', () => {
	const dir = mkdtempSync(join(tmpdir(), 'loom-next-'));
	try {
		const path = makeDatabase(dir, 7);
		const connection = openExistingDatabase({ path });
		assert.equal(connection.schemaVersion, 7);
		connection.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
