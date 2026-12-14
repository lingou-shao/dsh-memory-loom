#!/usr/bin/env node
/*
 * 构建：next/src → next/dist。
 *
 * 与旧版构建的区别：这里是**真的** TypeScript 模块编译（ESM，NodeNext 解析），
 * 不是"剥类型后按 manifest 拼接"。因此 next/ 内部有真正的 import/export，
 * 依赖方向可以被检查（见 tools/architecture.mjs）。
 *
 * 用法：
 *   node next/tools/build.mjs           # 写 dist/
 *   node next/tools/build.mjs --check   # 只类型检查，不写（CI 用）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const TSC = join(ROOT, '..', 'node_modules', 'typescript', 'bin', 'tsc');
const checkOnly = process.argv.includes('--check');

if (!existsSync(TSC)) {
	console.error(`✗ 找不到 tsc：${TSC}`);
	process.exit(1);
}

const args = ['-p', join(ROOT, 'tsconfig.json'), '--pretty', 'false'];
if (checkOnly) args.push('--noEmit');

if (!checkOnly) rmSync(join(ROOT, 'dist'), { recursive: true, force: true });

let output = '';
try {
	output = execFileSync(process.execPath, [TSC, ...args], { encoding: 'utf8' });
} catch (error) {
	output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
	const diagnostics = output.split('\n').filter((line) => /error TS/.test(line));
	console.error(`✗ 类型检查失败：${diagnostics.length} 条`);
	for (const line of diagnostics.slice(0, 40)) console.error(`  ${line}`);
	process.exit(1);
}

if (checkOnly) {
	console.log('✓ 类型检查通过（未写产物）');
	process.exit(0);
}

const files = [];
const walk = (dir) => {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full);
		else files.push(relative(ROOT, full).replaceAll('\\', '/'));
	}
};
walk(join(ROOT, 'dist'));
files.sort();

console.log(`✓ 构建完成：${files.length} 个文件`);
for (const file of files) console.log(`  ${file}`);
