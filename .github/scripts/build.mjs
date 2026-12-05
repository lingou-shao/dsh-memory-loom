/*
 * 构建：src/*.ts --剥类型--> parts/*.jsfrag --拼装--> lib/index.js
 *
 * 权威源是 src/*.ts。parts/*.jsfrag 与 lib/index.js 都是生成物，不要手改。
 *
 * 用法：
 *   node .github/scripts/build.mjs            # 生成：写 parts/ 与 lib/
 *   node .github/scripts/build.mjs --check    # 只校验，不写（CI 用）
 *   node .github/scripts/build.mjs store      # 只处理路径含 store 的片段（调试用）
 *
 * --check 的三道闸，任何一道不过就停：
 *   1. 每个 src 文件剥离后必须与已提交的 .jsfrag 逐字节相同。
 *      这一闸是「片段不可手改」的执行者：手改片段必然在这里红，并指名文件与行号。
 *   2. 拼装器（原样复用 assemble-bundle.mjs）退出码必须为 0。
 *   3. 沙箱产物必须与已提交的 lib/index.js 逐字节相同。
 *
 * --check 全程只写 build/（已 gitignore），不碰 parts/ 与 lib/。
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stripTypes } from './strip.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST = join(ROOT, 'parts/manifest.json');
const ASSEMBLER = join(ROOT, '.github/scripts/assemble-bundle.mjs');
const BUILD = join(ROOT, 'build');

const argv = process.argv.slice(2);
const checkOnly = argv.includes('--check');
const only = argv.filter((a) => !a.startsWith('-'));
const norm = (s) => s.replaceAll('\r\n', '\n');
const sha = (s) => createHash('sha256').update(s).digest('hex');

if (!existsSync(MANIFEST)) {
	console.error('✗ 找不到 parts/manifest.json');
	process.exit(1);
}
const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));

/** 剥离一个源文件，失败时返回 null 并把原因记进 failures。 */
const failures = [];
const stripPart = (part) => {
	const tsPath = join(ROOT, part.src);
	if (!existsSync(tsPath)) {
		failures.push(`${part.src}：源文件不存在`);
		return null;
	}
	try {
		return stripTypes(readFileSync(tsPath, 'utf8'));
	} catch (e) {
		failures.push(`${part.src}：剥离抛错 ${e.message}`);
		return null;
	}
};

const firstDiff = (a, b, eol) => {
	const x = a.split(eol), y = b.split(eol);
	let i = 0;
	while (i < Math.min(x.length, y.length) && x[i] === y[i]) i++;
	return { line: i + 1, got: x[i], want: y[i] };
};
const show = (v) => (v === undefined ? '（没有这一行）' : JSON.stringify(v).slice(0, 140));

if (!checkOnly) {
	/* 生成模式：src → parts → lib。片段契约是 LF 存储、末尾恰好一个换行。 */
	let written = 0;
	for (const part of manifest.parts) {
		if (only.length && !only.some((o) => part.src.includes(o))) continue;
		const stripped = stripPart(part);
		if (stripped === null) continue;
		const dest = join(ROOT, part.file);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, stripped, 'utf8');
		written++;
	}
	if (failures.length) {
		for (const f of failures) console.error(`  ✗ ${f}`);
		process.exit(1);
	}
	console.log(`✓ 已生成 ${written}/${manifest.parts.length} 个片段`);
	let asm;
	try {
		asm = execFileSync(process.execPath, [ASSEMBLER], { encoding: 'utf8' });
	} catch (e) {
		console.error(`拼装器失败\n${e.stdout ?? ''}${e.stderr ?? ''}`);
		process.exit(1);
	}
	console.log(asm.trim());
	const product = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');
	console.log(`  产物 sha256 ${sha(product)}`);
	process.exit(0);
}

/* 校验模式：在 build/ 沙箱里重建，再与已提交的片段和产物比对。 */
let checked = 0;
for (const part of manifest.parts) {
	if (only.length && !only.some((o) => part.src.includes(o))) continue;
	const stripped = stripPart(part);
	if (stripped === null) continue;
	const fragPath = join(ROOT, part.file);
	if (!existsSync(fragPath)) {
		failures.push(`${part.file}：片段不存在`);
		continue;
	}
	const golden = readFileSync(fragPath, 'utf8');
	if (norm(stripped) !== norm(golden)) {
		const d = firstDiff(norm(stripped), norm(golden), '\n');
		failures.push(`${part.src}：剥离后与 ${part.file} 不一致，第一处差在第 ${d.line} 行\n      剥离 ${show(d.got)}\n      片段 ${show(d.want)}`);
		continue;
	}
	const dest = join(BUILD, part.file);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, stripped, 'utf8');
	checked++;
}

/* header / footer 仍是手写的纯 JS，原样复制进沙箱 */
for (const rel of [manifest.header, manifest.footer]) {
	const dest = join(BUILD, rel);
	mkdirSync(dirname(dest), { recursive: true });
	copyFileSync(join(ROOT, rel), dest);
}
mkdirSync(join(BUILD, 'parts'), { recursive: true });
copyFileSync(MANIFEST, join(BUILD, 'parts/manifest.json'));
mkdirSync(join(BUILD, '.github/scripts'), { recursive: true });
mkdirSync(join(BUILD, 'lib'), { recursive: true });
copyFileSync(ASSEMBLER, join(BUILD, '.github/scripts/assemble-bundle.mjs'));

console.log(`闸 1：${checked}/${manifest.parts.length} 个片段剥离后逐字节一致`);
if (failures.length) {
	for (const f of failures) console.error(`  ✗ ${f}`);
	process.exit(1);
}
if (checked !== manifest.parts.length) {
	console.error('✗ 未覆盖全部片段');
	process.exit(1);
}

let asm;
try {
	asm = execFileSync(process.execPath, [join(BUILD, '.github/scripts/assemble-bundle.mjs')], { encoding: 'utf8' });
} catch (e) {
	console.error(`闸 2：拼装器失败\n${e.stdout ?? ''}${e.stderr ?? ''}`);
	process.exit(1);
}
console.log(`闸 2：${asm.trim()}`);

const got = readFileSync(join(BUILD, 'lib/index.js'), 'utf8');
const want = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');
if (got !== want) {
	const d = firstDiff(got, want, '\r\n');
	console.error(`闸 3：沙箱产物与 lib/index.js 不一致，第一处差在第 ${d.line} 行\n  沙箱 ${show(d.got)}\n  产物 ${show(d.want)}`);
	process.exit(1);
}
console.log(`闸 3：产物逐字节一致 ✓  ${Buffer.byteLength(got)} 字节 / ${got.split('\r\n').length} 行`);
console.log(`  sha256 ${sha(got)}`);