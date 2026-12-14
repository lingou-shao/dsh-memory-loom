#!/usr/bin/env node
/*
 * 测试入口：先构建（保证 dist 是最新的），再跑 node:test。
 *
 * 为什么先构建：测试导入的是 `next/dist`，即生产形态的 ESM 产物。
 * 直接测 `.ts` 需要 `--experimental-strip-types`，Node 22/24 的支持程度不一致，
 * 而"测构建后的产物"同时也验证了编译本身。
 *
 * 用法：node next/tools/test.mjs
 */
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

execFileSync(process.execPath, [join(HERE, 'build.mjs')], { stdio: 'inherit' });

const tests = readdirSync(join(ROOT, 'test'))
	.filter((file) => file.endsWith('.test.mjs'))
	.sort()
	.map((file) => join(ROOT, 'test', file));

if (tests.length === 0) {
	console.error('✗ 没找到测试文件');
	process.exit(1);
}

const started = Date.now();
try {
	execFileSync(process.execPath, ['--test', ...tests], { stdio: 'inherit', cwd: ROOT });
} catch (error) {
	process.exit(error.status ?? 1);
}
console.log(`\n✓ 全部测试通过（${tests.length} 个文件，${Date.now() - started}ms）`);
