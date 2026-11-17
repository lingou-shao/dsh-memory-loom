#!/usr/bin/env node
/**
 * 代码地图骨架提取器 —— 零依赖，只认 lib/index.js 的 //#region 边界。
 *
 * 两种用法：
 *   node bench-hmb/code-map-skeleton.mjs             重建 docs/CODE_MAP/symbols.json
 *   node bench-hmb/code-map-skeleton.mjs --check     只校验，漂移时退出码 1
 *
 * 它只负责"骨架保真"：region 边界、符号名、行号。功能语义写在 docs/CODE_MAP/*.md，
 * 由人（或 AI 一段一段）写。--check 会同时核对那些 md 里反引号引用的符号是否真实存在，
 * 这样地图不会像 README 里的行号表那样悄悄过期。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcPath = join(root, "lib/index.js");
const dir = join(root, "docs/CODE_MAP");
const outPath = join(dir, "symbols.json");
const checkOnly = process.argv.includes("--check");

const lines = readFileSync(srcPath, "utf8").split("\n");

// ── 1. region 边界（成对校验，缺一个就报错，不静默跳过） ────────────────
const regions = [];
let current = null;
for (let i = 0; i < lines.length; i++) {
	const no = i + 1;
	const open = lines[i].match(/^\/\/#region\s+(.+?)\s*$/u);
	if (open !== null) {
		if (current !== null) {
			console.error(`✗ L${no}: 上一个 region ${current.file} 没有 //#endregion`);
			process.exit(1);
		}
		current = { file: open[1], start: no, end: null, symbols: [] };
		regions.push(current);
		continue;
	}
	if (/^\/\/#endregion\b/u.test(lines[i])) {
		if (current === null) {
			console.error(`✗ L${no}: //#endregion 没有配对的 //#region`);
			process.exit(1);
		}
		current.end = no;
		current = null;
	}
}
if (current !== null) {
	console.error(`✗ region ${current.file} 没有 //#endregion`);
	process.exit(1);
}

// ── 2. 符号提取 ────────────────────────────────────────────────────────
// esbuild 打包风格：顶层声明无缩进，类成员一个 tab。只认确定的声明形式，宁可漏不可猜。
const TOP_FN = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/u;
const TOP_CLASS = /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/u;
// esbuild 把 `class X {}` 打成 `var X = class X {` 或 `var X = class {`，两者都要认。
const VAR_CLASS = /^var\s+([A-Za-z_$][\w$]*)\s*=\s*class(?:\s+[A-Za-z_$][\w$]*)?/u;
const TOP_CONST = /^const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/u;
const MEMBER = /^\t(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/u;
const KEYWORDS = new Set([
	"if", "for", "while", "switch", "catch", "return", "function", "constructor",
	"else", "do", "try", "typeof", "new", "delete", "void", "with", "yield", "await"
]);

for (const region of regions) {
	let inClass = false;
	for (let i = region.start; i < region.end - 1; i++) {
		const line = lines[i];
		const no = i + 1;
		const cls = line.match(TOP_CLASS) ?? line.match(VAR_CLASS);
		if (cls !== null) {
			inClass = true;
			region.symbols.push({ kind: "class", name: cls[1], line: no, signature: line.trim().slice(0, 120) });
			continue;
		}
		if (/^\};?\s*$/u.test(line)) inClass = false;
		const fn = line.match(TOP_FN);
		if (fn !== null) {
			region.symbols.push({ kind: "function", name: fn[1], line: no, signature: line.trim().slice(0, 120) });
			continue;
		}
		const cst = line.match(TOP_CONST);
		if (cst !== null) {
			region.symbols.push({ kind: "const", name: cst[1], line: no, signature: line.trim().slice(0, 120) });
			continue;
		}
		if (inClass) {
			const mem = line.match(MEMBER);
			if (mem !== null && !KEYWORDS.has(mem[1])) {
				region.symbols.push({ kind: "method", name: mem[1], line: no, signature: line.trim().slice(0, 120) });
			}
		}
	}
}

const index = {
	generatedFrom: "lib/index.js",
	note: "机器生成的骨架。语义摘要见同目录 *.md；--check 会核对 md 里的符号引用。",
	regions: regions.map((r) => ({ file: r.file, start: r.start, end: r.end, lines: r.end - r.start + 1, symbols: r.symbols }))
};
const byName = new Map();
for (const r of index.regions) for (const s of r.symbols) {
	if (!byName.has(s.name)) byName.set(s.name, []);
	byName.get(s.name).push({ region: r.file, line: s.line });
}

// ── 3. 输出 / 校验 ─────────────────────────────────────────────────────
if (!checkOnly) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(outPath, JSON.stringify(index, null, 2) + "\n", "utf8");
	const total = index.regions.reduce((n, r) => n + r.symbols.length, 0);
	console.log(`✓ ${index.regions.length} 个 region / ${total} 个符号 → docs/CODE_MAP/symbols.json`);
	for (const r of index.regions) console.log(`  ${String(r.lines).padStart(5)} 行  ${r.file.padEnd(34)} ${r.symbols.length} 符号`);
	process.exit(0);
}

if (!existsSync(outPath)) {
	console.error("✗ docs/CODE_MAP/symbols.json 不存在，先跑一次不带 --check 的命令");
	process.exit(1);
}
const saved = JSON.parse(readFileSync(outPath, "utf8"));
const problems = [];
const savedByFile = new Map(saved.regions.map((r) => [r.file, r]));
for (const r of index.regions) {
	const s = savedByFile.get(r.file);
	if (s === undefined) { problems.push(`新 region：${r.file}`); continue; }
	if (s.start !== r.start || s.end !== r.end) problems.push(`${r.file} 行界漂移 L${s.start}-${s.end} → L${r.start}-${r.end}`);
	const old = new Set(s.symbols.map((x) => `${x.kind}:${x.name}`));
	const now = new Set(r.symbols.map((x) => `${x.kind}:${x.name}`));
	for (const x of now) if (!old.has(x)) problems.push(`${r.file} 新增符号 ${x}`);
	for (const x of old) if (!now.has(x)) problems.push(`${r.file} 消失符号 ${x}`);
	for (const x of r.symbols) {
		const prev = s.symbols.find((y) => y.kind === x.kind && y.name === x.name);
		if (prev !== undefined && prev.line !== x.line) problems.push(`${r.file} ${x.name} 行号 ${prev.line} → ${x.line}`);
	}
}
for (const f of savedByFile.keys()) if (!index.regions.some((r) => r.file === f)) problems.push(`region 消失：${f}`);

/*
 * 摘要文档里的反引号引用分两类：
 *   1. 函数/类名 —— 必须能在符号表里找到（拼错就报）；
 *   2. 配置键、参数名、字符串值（gapMinutes / bound / other）—— 只要在源码里出现过就算合法。
 * 用「源码标识符全集」当第二道白名单，才不会把配置字段误报成坏引用。
 */
if (existsSync(dir)) {
	const srcText = lines.join("\n");
	const inSource = new Set([...srcText.matchAll(/[A-Za-z_$][\w$]*/gu)].map((m) => m[0]));
	const noise = /^(src\/|lib\/|docs\/|L\d|-{3,}|--?[a-z]|npm|node|\d)/u;
	for (const name of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
		const text = readFileSync(join(dir, name), "utf8");
		for (const m of text.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?`/gu)) {
			const ref = m[1];
			if (noise.test(ref) || byName.has(ref) || inSource.has(ref)) continue;
			problems.push(`${name} 引用了源码中不存在的名字 \`${ref}\``);
		}
	}
}

/*
 * 目录里的每个跳转都必须真的能到：
 *   - 全局锚点 <a id="..."></a> 收集成集合；
 *   - markdown 链接 ](#x) 查本文件，](file.md#x) 查目标文件；
 *   - 外链 http(s) 跳过。
 * 锚点用显式 HTML 而不是标题自动 slug —— 中文标题的 slug 各渲染器不一致。
 */
if (existsSync(dir)) {
	const mdFiles = readdirSync(dir).filter((f) => f.endsWith(".md"));
	const anchorsByFile = new Map();
	for (const name of mdFiles) {
		const text = readFileSync(join(dir, name), "utf8");
		anchorsByFile.set(name, new Set([...text.matchAll(/<a id="([^"]+)"\s*><\/a>/gu)].map((m) => m[1])));
	}
	for (const name of mdFiles) {
		const text = readFileSync(join(dir, name), "utf8");
		for (const m of text.matchAll(/\]\(([^)]+)\)/gu)) {
			const target = m[1];
			if (/^https?:/u.test(target)) continue;
			const hash = target.indexOf("#");
			if (hash < 0) continue;
			const filePart = target.slice(0, hash);
			const anchor = target.slice(hash + 1);
			if (anchor === "") continue;
			const destName = filePart === "" ? name : filePart.replace(/^.*\//u, "");
			const dest = anchorsByFile.get(destName);
			if (dest === undefined) { problems.push(`${name} 链接到不存在的文档 ${filePart}`); continue; }
			if (!dest.has(anchor)) problems.push(`${name} 的跳转 #${anchor} 在 ${destName} 里没有锚点`);
		}
	}
}

if (problems.length > 0) {
	console.error(`✗ 代码地图漂移（${problems.length} 条）：`);
	for (const p of [...new Set(problems)].slice(0, 40)) console.error(`  · ${p}`);
	if (problems.length > 40) console.error(`  … 另有 ${problems.length - 40} 条`);
	process.exit(1);
}
console.log(`✓ 代码地图与源码一致：${index.regions.length} 个 region，${byName.size} 个符号，摘要引用的符号全部存在`);
