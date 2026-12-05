/*
 * 类型检查：片段共享同一顶层作用域，所以按 manifest 顺序拼成一个程序再查，
 * 不能逐文件孤立查（那样每个文件都会报「找不到名字」）。
 * 报错行号映射回 src 文件内的局部行号，便于定位。
 *
 * 用法：node .github/scripts/typecheck.mjs [打印条数]
 * 口径：strict:false / noImplicitAny:false（见 tsconfig.check.json）。
 * 内部局部变量仍是隐式 any，这是刻意的取舍，不是遗漏。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'parts/manifest.json'), 'utf8'));
const lines = [];
const owner = [];
const localNo = [];
const counters = new Map();
const push = (text, from) => {
	for (const l of text.split('\n')) {
		lines.push(l);
		owner.push(from);
		/* region 标记不属于任何片段，单独记账，否则片段内行号会整体偏移一行 */
		if (from !== '(marker)') counters.set(from, (counters.get(from) ?? 0) + 1);
		localNo.push(from === '(marker)' ? 0 : counters.get(from));
	}
};
const body = (rel) => readFileSync(join(ROOT, rel), 'utf8').replaceAll('\r\n', '\n').replace(/\n$/, '');

push(body(manifest.header), manifest.header);
for (const p of manifest.parts) {
	push(`//#region ${p.src}`, '(marker)');
	push(body(p.src), p.src);
	push('//#endregion', '(marker)');
}
push(body(manifest.footer), manifest.footer);

mkdirSync(join(ROOT, 'build/check'), { recursive: true });
writeFileSync(join(ROOT, 'build/check/all.ts'), lines.join('\n'), 'utf8');

let out = '';
try {
	out = execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(ROOT, 'tsconfig.check.json'), '--pretty', 'false'], { encoding: 'utf8' });
} catch (e) {
	out = (e.stdout ?? '') + (e.stderr ?? '');
}

const errs = out.replaceAll('\r', '').split('\n').filter((l) => /error TS/.test(l));
const byFile = new Map();
for (const l of errs) {
	const m = l.match(/^.*all\.ts\((\d+),\d+\): (error TS\d+:.*)$/);
	if (!m) continue;
	const o = owner[+m[1] - 1] ?? '?';
	byFile.set(o, (byFile.get(o) ?? 0) + 1);
}
console.log(`类型错误 ${errs.length} 条（strict:false / noImplicitAny:false）`);
for (const [f, n] of [...byFile].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${f}`);
const limit = process.argv[2] === undefined ? 15 : +process.argv[2];
if (limit > 0) {
	console.log(`\n前 ${limit} 条（行号为 src 文件内局部行号）:`);
	for (const l of errs.slice(0, limit)) {
		const m = l.match(/^.*all\.ts\((\d+),(\d+)\): (error TS\d+:.*)$/);
		if (m) console.log(`  ${owner[+m[1] - 1]}:${localNo[+m[1] - 1]}  ${m[3].slice(0, 150)}`);
		else console.log(`  ${l.slice(0, 150)}`);
	}
}
writeFileSync(join(ROOT, 'build/check/errors.txt'), out, 'utf8');
process.exit(errs.length ? 1 : 0);