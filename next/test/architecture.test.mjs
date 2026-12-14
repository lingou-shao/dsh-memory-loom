import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from '../tools/architecture.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (entry.endsWith('.ts')) out.push(full);
	}
	return out;
}

test('依赖方向、分层与无环（R1/R2/R3/R4/R5）', () => {
	const result = checkArchitecture(ROOT);
	assert.deepEqual(result.errors, [], `依赖规则失败：\n${result.errors.join('\n')}`);
	assert.ok(result.files.length >= 20, `源文件数异常：${result.files.length}`);
	assert.ok(result.edges.length > 0, '没有解析到任何依赖边，检查器本身失效了');
});

test('domain 是纯业务层：不含 node: 内置与任何外部包', () => {
	const files = walk(join(ROOT, 'src', 'domain'));
	assert.ok(files.length >= 4, `domain 文件数异常：${files.length}`);
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		assert.ok(!/from\s+['"]node:/.test(source), `${file} 依赖了 node: 内置模块`);
		assert.ok(!/from\s+['"]@deepseek-ai\//.test(source), `${file} 依赖了宿主包`);
		assert.ok(!/from\s+['"][^."']/.test(source), `${file} 依赖了外部包`);
	}
});

test('application 不认识 DSH，也不认识 SQLite 驱动', () => {
	const files = walk(join(ROOT, 'src', 'application'));
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		assert.ok(!/from\s+['"]@deepseek-ai\//.test(source), `${file} 依赖了宿主包`);
		assert.ok(!/from\s+['"]node:sqlite['"]/.test(source), `${file} 直接引了 SQLite 驱动`);
	}
});

test('ports 只依赖 domain 与同层，不含实现细节', () => {
	const files = walk(join(ROOT, 'src', 'application', 'ports'));
	assert.ok(files.length >= 9, `port 数量异常：${files.length}`);
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		assert.ok(!/infrastructure\//.test(source), `${file} 反向依赖了 infrastructure`);
	}
});

test('host 只经由 composition 进入业务层', () => {
	const files = walk(join(ROOT, 'src', 'host'));
	assert.ok(files.length >= 2, `host 文件数异常：${files.length}`);
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		assert.ok(!/infrastructure\//.test(source), `${file} 绕过 composition 直接引了 infrastructure`);
		assert.ok(!/application\/use-cases/.test(source), `${file} 绕过 composition 直接引了用例`);
	}
});
