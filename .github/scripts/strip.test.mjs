import { stripTypes } from "./strip.mjs";

const cases = [
  ["参数与返回", "function f(x: number, y: string): boolean {\n\treturn x > 0;\n}\n", "function f(x, y) {\n\treturn x > 0;\n}\n"],
  ["变量标注", "const z: number = x + 1;\n", "const z = x + 1;\n"],
  ["let 标注", "let out: string[] = [];\n", "let out = [];\n"],
  ["interface 多行带 JSDoc", "/** doc */\ninterface Foo {\n\ta: string;\n\tb?: number;\n}\nconst bar = 1;\n", "const bar = 1;\n"],
  ["type 别名", "type Id = string | number;\nconst a = 1;\n", "const a = 1;\n"],
  ["as 断言", "const v = row[\"x\"] as string;\n", "const v = row[\"x\"];\n"],
  ["satisfies", "const c = { a: 1 } satisfies Record<string, number>;\n", "const c = { a: 1 };\n"],
  ["函数泛型", "function pick<T>(a: T): T {\n\treturn a;\n}\n", "function pick(a) {\n\treturn a;\n}\n"],
  ["嵌套泛型", "const m: Map<string, number[]> = new Map();\n", "const m = new Map();\n"],
  ["可选参数", "function g(a: number, b?: string) {}\n", "function g(a, b) {}\n"],
  ["箭头函数", "const f = (x: number): string => String(x);\n", "const f = (x) => String(x);\n"],
  ["类成员", "class A {\n\tprivate x: number = 1;\n\treadonly y: string = \"a\";\n\tz: number;\n\tconstructor(z: number) { this.z = z; }\n\tget v(): number { return this.x; }\n}\n", "class A {\n\tx = 1;\n\ty = \"a\";\n\tz;\n\tconstructor(z) { this.z = z; }\n\tget v() { return this.x; }\n}\n"],
  ["import type", "import type { Foo } from \"./foo.js\";\nimport { bar } from \"./bar.js\";\n", "import { bar } from \"./bar.js\";\n"],
  ["implements", "class A extends B implements Foo, Bar {\n}\n", "class A extends B {\n}\n"],
  ["extends 类型实参", "class A extends B<T> {\n}\n", "class A extends B {\n}\n"],
  ["非空断言", "const v = m.get(k)!;\n", "const v = m.get(k);\n"],
  ["类型断言尖括号", "const v = <string>row;\n", "const v = row;\n"],
  ["方法返回", "class A {\n\tm(x: number): string { return \"\"; }\n}\n", "class A {\n\tm(x) { return \"\"; }\n}\n"],
  ["索引签名", "interface M {\n\t[k: string]: number;\n}\nconst a = 1;\n", "const a = 1;\n"],
  ["declare 常量", "declare const __X: number;\nconst a = 1;\n", "const a = 1;\n"],
  ["export type", "export type { Foo };\nexport const a = 1;\n", "export const a = 1;\n"],
  ["无类型不变", "const a = 1;\nfunction f(x) { return x; }\n", "const a = 1;\nfunction f(x) { return x; }\n"],
  ["构造类型实参", "const m = new Map<string, string>(xs);\n", "const m = new Map(xs);\n"],
  ["调用类型实参", "const v = identity<Foo>(x);\n", "const v = identity(x);\n"],
  ["嵌套构造实参", "const m = new Map<string, Map<string, number>>();\n", "const m = new Map();\n"],
];

let pass = 0, fail = 0;
for (const [name, tsSrc, want] of cases) {
  let got;
  try { got = stripTypes(tsSrc); } catch (e) { got = `THREW: ${e.message}`; }
  if (got === want) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}\n      期望 ${JSON.stringify(want)}\n      实得 ${JSON.stringify(got)}`); }
}
/* 必须抛错的：有运行时语义、擦掉就是改行为的构造 */
const mustThrow = [
  ["参数属性", "class A {\n\tconstructor(private z: number) {}\n}\n"],
  ["enum", "enum E { A, B }\nconst a = 1;\n"],
  ["const enum", "const enum E { A }\nconst a = 1;\n"],
  ["namespace", "namespace N { export const a = 1; }\n"],
  ["内联 type 说明符", "import { type Foo, bar } from \"./x.js\";\n"],
];
for (const [name, src] of mustThrow) {
  let threw = false;
  try { stripTypes(src); } catch { threw = true; }
  if (threw) { pass++; console.log(`  ✓ ${name}（正确拒绝）`); }
  else { fail++; console.log(`  ✗ ${name}：应当抛错却静默通过了`); }
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);