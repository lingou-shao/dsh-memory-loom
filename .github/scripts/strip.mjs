/*
 * 类型剥离：按 AST 精确删除类型跨度，不占位、不重排版。
 *
 * 为什么不用 Node 自带的 stripTypeScriptTypes：
 *   strip 模式把类型替换成等长空格（保留位置），transform 模式重排版。
 *   两者都改字节。本项目的契约是产物逐字节不变，所以只能「删掉插入的那段」。
 *
 * 安全性由两道闸保证：
 *   1. 删完的结果必须与对应 .jsfrag 逐字节相同（build.mjs 里硬断言）。
 *   2. 结果再按 JS 解析一遍，有诊断就抛——漏删的 TS 语法过不去。
 */
import ts from "typescript";

const SF = (src) => ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

export function stripTypes(src) {
  const sf = SF(src);
  const cuts = [];
  const add = (start, end) => {
    if (end > start) cuts.push([start, end]);
  };
  const startOf = (n) => n.getStart(sf);

  /* 删掉 `: T`，连同冒号；冒号与类型之间可能有空格。 */
  const cutAnnotation = (typeNode) => {
    if (!typeNode) return;
    let i = startOf(typeNode) - 1;
    while (i >= 0 && /\s/.test(src[i])) i--;
    add(src[i] === ":" ? i : startOf(typeNode), typeNode.end);
  };

  /* 整条声明删除：连同它自己的 JSDoc、行首缩进、行尾换行。 */
  const cutStatement = (node) => {
    let s = node.pos;
    while (s < node.end && /\s/.test(src[s])) s++;
    while (s > 0 && src[s - 1] !== "\n") s--;
    let e = node.end;
    while (e < src.length && src[e] !== "\n" && /\s/.test(src[e])) e++;
    if (src[e] === "\r") e++;
    if (src[e] === "\n") e++;
    add(s, e);
  };

  const cutTypeParameters = (list) => {
    if (!list || !list.length) return;
    const lt = src.lastIndexOf("<", startOf(list[0]));
    const gt = src.indexOf(">", list[list.length - 1].end);
    if (lt < 0 || gt < 0) throw new Error("找不到泛型尖括号");
    add(lt, gt + 1);
  };

  const ERASABLE_MODIFIERS = new Set([
    ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.PublicKeyword,
    ts.SyntaxKind.ReadonlyKeyword, ts.SyntaxKind.AbstractKeyword, ts.SyntaxKind.OverrideKeyword,
    ts.SyntaxKind.DeclareKeyword, ts.SyntaxKind.AccessorKeyword,
  ]);

  const visit = (node) => {
    /* 整条擦除的声明 */
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      cutStatement(node);
      return;
    }
    /* 枚举与命名空间有运行时语义，擦掉就是改行为——禁止出现。 */
    if (ts.isEnumDeclaration(node)) throw new Error("enum 不是可擦除语法，请改用联合类型 + 常量对象");
    if (ts.isModuleDeclaration(node)) throw new Error("namespace 不是可擦除语法");
    if ((ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(node) && node.isTypeOnly)) {
      cutStatement(node);
      return;
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      if (node.isTypeOnly) throw new Error("不支持内联 type 说明符，请改用独立的 import type 语句");
    }
    if (ts.isIndexSignatureDeclaration(node)) {
      let s = startOf(node);
      while (s > 0 && src[s - 1] !== "\n") s--;
      let e = node.end;
      while (e < src.length && src[e] !== "\n" && /\s/.test(src[e])) e++;
      if (src[e] === "\r") e++;
      if (src[e] === "\n") e++;
      add(s, e);
      return;
    }

    /* 参数属性会生成 this.x = x 赋值，属运行时语义，禁止。 */
    if (ts.isParameter(node) && node.modifiers?.length) {
      throw new Error("参数属性（constructor(private x)）不是可擦除语法，请显式写字段与赋值");
    }

    /* 修饰符 */
    if (node.modifiers) {
      for (const m of node.modifiers) {
        if (m.kind === ts.SyntaxKind.AccessorKeyword) throw new Error("auto-accessor 不是可擦除语法");
        if (!ERASABLE_MODIFIERS.has(m.kind)) continue;
        if (m.kind === ts.SyntaxKind.DeclareKeyword) { cutStatement(node); return; }
        let e = m.end;
        if (src[e] === " ") e++;
        add(startOf(m), e);
      }
    }

    /* 各类类型标注 */
    if (ts.isParameter(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node) ||
        ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ||
        ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      cutAnnotation(node.type);
    }
    if (ts.isParameter(node) && node.questionToken) add(startOf(node.questionToken), node.questionToken.end);
    if (ts.isPropertyDeclaration(node) && node.exclamationToken) add(startOf(node.exclamationToken), node.exclamationToken.end);
    if (ts.isPropertySignature(node) && node.questionToken) add(startOf(node.questionToken), node.questionToken.end);
    if (node.typeParameters) cutTypeParameters(node.typeParameters);
    /* 调用 / 构造 / 标签模板上的类型实参 */
    if ((ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) && node.typeArguments) {
      cutTypeParameters(node.typeArguments);
    }

    /* 断言 */
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) add(node.expression.end, node.end);
    if (ts.isTypeAssertionExpression(node)) add(startOf(node), startOf(node.expression));
    if (ts.isNonNullExpression(node)) add(node.expression.end, node.end);

    /* implements 子句；extends 上的类型实参 */
    if (node.heritageClauses) {
      for (const h of node.heritageClauses) {
        if (h.token === ts.SyntaxKind.ImplementsKeyword) {
          let s = startOf(h);
          while (s > 0 && /[ \t]/.test(src[s - 1])) s--;
          add(s, h.end);
        } else {
          for (const t of h.types) cutTypeParameters(t.typeArguments);
        }
      }
    }
    if (ts.isExpressionWithTypeArguments(node)) cutTypeParameters(node.typeArguments);

    ts.forEachChild(node, visit);
  };
  visit(sf);

  /* 重叠跨度合并后一次性删除 */
  cuts.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "";
  let cur = 0;
  for (const [s, e] of cuts) {
    if (s < cur) { if (e > cur) { out += src.slice(cur, s); cur = e; } continue; }
    out += src.slice(cur, s);
    cur = e;
  }
  out += src.slice(cur);

  /* 第二道闸：结果必须是合法 JS */
  const js = ts.createSourceFile("x.js", out, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const diags = js.parseDiagnostics ?? [];
  if (diags.length) {
    const d = diags[0];
    const p = js.getLineAndCharacterOfPosition(d.start);
    throw new Error(`剥离后仍有 TS 语法或非法 JS：${ts.flattenDiagnosticMessageText(d.messageText, " ")} @${p.line + 1}:${p.character + 1}`);
  }
  return out;
}