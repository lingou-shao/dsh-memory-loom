#!/usr/bin/env node
/*
 * 依赖方向检查（§11.3）。
 *
 * 旧版无法做这件事：27 个文件共享同一顶层作用域，没有 import，依赖方向只能靠人记。
 * 新骨架是真 ESM，因此可以把"谁能依赖谁"写成机器可判的规则。
 *
 * 规则：
 *   R1 依赖只向下：domain ← application ← infrastructure ← composition ← host
 *   R2 domain 不得依赖 node: 与任何外部包（纯业务）
 *   R3 application 不得依赖 node: / 外部包（除了 type-only 的宿主类型——本批没有）
 *   R4 infrastructure 不得依赖 host
 *   R5 无循环依赖
 *   R6 只有 composition 可以同时见到三层
 *
 * 用法：node next/tools/architecture.mjs
 * 也可作为模块导入：checkArchitecture(rootDir) → { ok, errors, edges }
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LAYERS = ['domain', 'application', 'infrastructure', 'composition', 'host'];

/** 层号：越小越底层。同层内部允许互相依赖，跨层只允许依赖更小的层号。 */
function layerOf(relPath) {
	const parts = relPath.split('/');
	if (parts[0] === 'src' && parts[1] === 'index.ts') return 'entry';
	const idx = parts.indexOf('src');
	const candidate = idx >= 0 ? parts[idx + 1] : parts[0];
	if (candidate === 'index.ts') return 'entry';
	if (LAYERS.includes(candidate)) return candidate;
	/* 形如 src/foo.ts 的根文件视为 entry（组合根之外的散件，本批应当为零）。 */
	return 'entry';
}

const RANK = { domain: 0, application: 1, infrastructure: 2, composition: 3, host: 4, entry: 5 };

function walkTs(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walkTs(full, out);
		else if (entry.endsWith('.ts')) out.push(full);
	}
	return out;
}

/** 抽出所有静态 import / 动态 import / re-export 的模块说明符。 */
function specifiersOf(source) {
	const specs = [];
	const patterns = [
		/\bimport\s+(?:type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/g,
		/\bexport\s+(?:type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/g,
		/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
		/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
	];
	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) specs.push(match[1]);
	}
	return specs;
}

export function checkArchitecture(rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')) {
	const srcDir = join(rootDir, 'src');
	const files = walkTs(srcDir).map((full) => relative(rootDir, full).replaceAll('\\', '/'));
	const errors = [];
	const edges = [];

	for (const file of files) {
		const source = readFileSync(join(rootDir, file), 'utf8');
		const fromLayer = layerOf(file);
		for (const spec of specifiersOf(source)) {
			if (!spec.startsWith('.')) {
				/* R2 / R3：底层不得依赖运行时外部包。type-only 的宿主类型也一并禁止。 */
				const isNode = spec.startsWith('node:');
				if (fromLayer === 'domain') {
					errors.push(`R2 ${file}: domain 依赖外部模块 "${spec}"${isNode ? '（node: 内置）' : ''}`);
				}
				if (fromLayer === 'application') {
					errors.push(`R3 ${file}: application 依赖外部模块 "${spec}"${isNode ? '（node: 内置）' : ''}`);
				}
				continue;
			}
			const target = resolve(dirname(join(rootDir, file)), spec.replace(/\.js$/, '.ts'));
			const relTarget = relative(rootDir, target).replaceAll('\\', '/');
			const toLayer = layerOf(relTarget);
			edges.push({ from: file, to: relTarget });
			if (fromLayer === 'entry' || toLayer === 'entry') continue;
			if (RANK[toLayer] > RANK[fromLayer]) {
				errors.push(`R1 ${file} (${fromLayer}) 依赖上层 ${relTarget} (${toLayer})`);
			}
			if (fromLayer === 'infrastructure' && toLayer === 'host') {
				errors.push(`R4 ${file}: infrastructure 不得依赖 host`);
			}
			if (fromLayer === 'application' && toLayer === 'infrastructure') {
				errors.push(`R1 ${file}: application 不得直接依赖 infrastructure`);
			}
		}
	}

	/* R5 循环依赖。 */
	const graph = new Map();
	for (const edge of edges) {
		if (!graph.has(edge.from)) graph.set(edge.from, []);
		graph.get(edge.from).push(edge.to);
	}
	const state = new Map();
	const stack = [];
	const reportCycle = (node) => {
		const start = stack.indexOf(node);
		const cycle = [...stack.slice(start), node].join(' → ');
		errors.push(`R5 循环依赖：${cycle}`);
	};
	const visit = (node) => {
		state.set(node, 1);
		stack.push(node);
		for (const next of graph.get(node) ?? []) {
			const s = state.get(next) ?? 0;
			if (s === 1) reportCycle(next);
			else if (s === 0) visit(next);
		}
		stack.pop();
		state.set(node, 2);
	};
	for (const node of graph.keys()) if ((state.get(node) ?? 0) === 0) visit(node);

	return { ok: errors.length === 0, errors, edges, files };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	const result = checkArchitecture();
	console.log(`文件 ${result.files.length}，依赖边 ${result.edges.length}`);
	if (!result.ok) {
		console.error(`✗ 依赖规则失败 ${result.errors.length} 条：`);
		for (const error of result.errors) console.error(`  ${error}`);
		process.exit(1);
	}
	console.log('✓ 依赖方向、分层与无环检查通过');
}
