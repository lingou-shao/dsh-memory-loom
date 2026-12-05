#!/usr/bin/env node
/**
 * 把 parts/ 里的片段拼回 lib/index.js。
 *
 * 为什么需要它：lib/index.js 是唯一的运行入口（`main` / `exports` 都指着它），
 * 但它有一万八千行，改一行要在里面按行号找位置。片段化的目的只是「改哪块就开哪个
 * 文件」，不是拆模块——片段之间共享同一个顶层作用域，没有 import/export，
 * 顺序由 manifest 决定，调换顺序会改变行为。
 *
 * 唯一权威源是 src/*.ts：parts/*.jsfrag 是生成中间层，lib/index.js 是生成产物，
 * 两者都不要手改（见 parts/README.md）。改代码请改对应的 TS 文件，再跑
 * `npm run build` 重新生成片段与产物；只校验不写用 `npm run build:check`。
 * 本脚本只守「片段 → 产物」这一段；「源 → 片段」那一段由 build.mjs --check 守。
 *
 * 用法：
 *   node .github/scripts/assemble-bundle.mjs          # 写回 lib/index.js
 *   node .github/scripts/assemble-bundle.mjs --check   # 只校验，不写（CI 用）
 *
 * 契约（三条都不能改，改了就不是逐字节一致）：
 *   1. 片段以 LF 存储，末尾恰好一个换行；空片段可以是空文件。
 *   2. 产物用 CRLF 拼接，末尾没有换行。
 *   3. `//#region` / `//#endregion` 由本脚本按 manifest 注入，片段里不写。
 *      标记里的路径重复两遍会漂移，`parts[].src` 是唯一真源。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLE = join(ROOT, 'lib/index.js');
const MANIFEST = join(ROOT, 'parts/manifest.json');
const EOL = '\r\n';

/** 读一个片段，返回它的行（不含末尾那一个换行，不保留 CR）。 */
function readFragment(rel) {
	const path = join(ROOT, rel);
	if (!existsSync(path)) throw new Error(`缺少片段：${rel}`);
	const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
	if (text.length === 0) return [];
	/*
	 * 只去掉末尾**一个**换行：片段最后一行可以是空行（文件头就是 5 行 import
	 * 加一个空行，那个空行是产物的一部分）。去掉一个之后剩下几个 `\n` 就是
	 * 几个空行，不能多去也不能少去。
	 */
	const body = text.endsWith('\n') ? text.slice(0, -1) : text;
	return body.split('\n');
}

const checkOnly = process.argv.includes('--check');
if (!existsSync(MANIFEST)) {
	console.error('✗ 找不到 parts/manifest.json');
	process.exit(1);
}
const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
if (manifest.format !== 'jsfrag-v1') {
	console.error(`✗ 不认识的 manifest 格式：${manifest.format}`);
	process.exit(1);
}

/** 每一行都记住它来自哪个片段，差异报告才能指到文件。 */
const lines = [];
const owner = [];
const push = (text, from) => {
	lines.push(text);
	owner.push(from);
};
for (const line of readFragment(manifest.header)) push(line, manifest.header);
for (const part of manifest.parts) {
	push(`//#region ${part.src}`, part.file);
	for (const line of readFragment(part.file)) push(line, part.file);
	push('//#endregion', part.file);
}
for (const line of readFragment(manifest.footer)) push(line, manifest.footer);

const assembled = lines.join(EOL);

if (!checkOnly) {
	writeFileSync(BUNDLE, assembled, 'utf8');
	console.log(`✓ 已拼装 lib/index.js：${manifest.parts.length} 段，${lines.length} 行，${Buffer.byteLength(assembled)} 字节`);
	process.exit(0);
}

if (!existsSync(BUNDLE)) {
	console.error('✗ 找不到 lib/index.js');
	process.exit(1);
}
const actual = readFileSync(BUNDLE, 'utf8');
if (actual === assembled) {
	console.log(`✓ 产物与片段一致：${manifest.parts.length} 段，${lines.length} 行，${Buffer.byteLength(assembled)} 字节`);
	process.exit(0);
}

/*
 * 不一致时要说清三件事：第一处差在第几行、那一行属于哪个片段、两边各是什么。
 * 只说「hash 不匹配」等于让人去 18,000 行里找，找了也未必找得到——最常见的
 * 事故是有人直接改了产物，而产物下次拼装就会被覆盖。
 */
const actualLines = actual.split(EOL);
const limit = Math.max(actualLines.length, lines.length);
let first = -1;
for (let index = 0; index < limit; index++) {
	if (actualLines[index] !== lines[index]) {
		first = index;
		break;
	}
}
const show = (value) => (value === undefined ? '（没有这一行）' : JSON.stringify(value).slice(0, 160));
console.error('✗ lib/index.js 与片段拼装结果不一致');
if (first < 0) {
	console.error('  行数相同但字节不同：多半是换行符（产物应为 CRLF、末尾无换行）');
} else {
	console.error(`  第一处差异：第 ${first + 1} 行（片段 ${owner[first] ?? '超出片段范围'}）`);
	console.error(`    产物：${show(actualLines[first])}`);
	console.error(`    拼装：${show(lines[first])}`);
	for (let index = first + 1; index < Math.min(limit, first + 4); index++) {
		if (actualLines[index] !== lines[index]) {
			console.error(`    第 ${index + 1} 行（片段 ${owner[index] ?? '超出片段范围'}）产物 ${show(actualLines[index])} / 拼装 ${show(lines[index])}`);
		}
	}
	console.error(`  产物 ${actualLines.length} 行 / 拼装 ${lines.length} 行`);
}
console.error('  修法：改对应的 src/*.ts（唯一权威源），再跑 npm run build 重新生成片段与产物。');
console.error('  不要手改 parts/*.jsfrag——build.mjs --check 会拒绝并指名文件行号；也不要手改 lib/index.js——下次拼装即被覆盖。');
process.exit(1);
