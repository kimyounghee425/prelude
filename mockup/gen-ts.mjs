// TS/JS 파일 → 목업 HTML. LLM 없음, 주석 안 봄
// 사용: node gen-ts.mjs <repo> <file> <out.html> [glossary.json]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [rootArg, target, outArg, glossArg] = process.argv.slice(2);
const root = path.resolve(rootArg);
const ts = createRequire(path.join(root, 'package.json'))('typescript');

// 대상 파일에서 가장 가까운 tsconfig로 프로그램 구성 (타입 정보까지)
const abs = path.resolve(root, target);
let dir = path.dirname(abs);
while (!fs.existsSync(path.join(dir, 'tsconfig.json'))) dir = path.dirname(dir);
const cfg = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const program = ts.createProgram(cfg.fileNames, cfg.options);
const checker = program.getTypeChecker();
const isTest = (f) => /\.test\.|\.spec\.|__tests__|\/tests?\//.test(f);
const real = new Map();
const realOf = (f) => real.get(f) ?? real.set(f, fs.existsSync(f) ? fs.realpathSync(f) : f).get(f);
const rootLow = root.toLowerCase() + '/';  // macOS는 대소문자 구분 안 함
const isProject = (f) => { const r = realOf(f).toLowerCase(); return r.startsWith(rootLow) && !r.includes('/node_modules/') && !r.endsWith('.d.ts'); };
const files = program.getSourceFiles().filter((s) => isProject(s.fileName) && !isTest(s.fileName));
const sf = program.getSourceFile(abs);
const line = (n, end = false) => { const s = n.getSourceFile(); return s.getLineAndCharacterOfPosition(end ? n.end : n.getStart(s)).line + 1; };
const rel = (f) => path.relative(root, f);

// ── 효과 ──────────────────────────────────────────────
// 라이브러리 표: 레포와 무관한 일반 표만
const LIB = [
  [/\/openapi-fetch\//, 'http'], [/\/expo\/(build\/winter\/)?fetch/, 'http'], [/\/axios\//, 'http'],
  [/expo-file-system/, 'file'], [/async-storage/, 'file'], [/expo-secure-store/, 'file'], [/react-native-mmkv/, 'file'],
  [/expo-notifications|expo-router|react-native-webview|@react-native-firebase/, 'ext'],
];
const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'set', 'delete', 'add', 'clear']);
const skip = (e) => { while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) e = e.expression; return e; };
const hasBody = (n) => n && ts.isFunctionLike(n) && n.body;
const empty = () => ({ fx: new Set(), why: [] });
const unknown = (why) => ({ fx: new Set(['unknown']), why: [why] });
const merge = (a, b) => { b.fx.forEach((x) => a.fx.add(x)); a.why.push(...b.why); return a; };
const flatText = (t) => t.replace(/\s*\n\s*/g, ' ').replace(/\?\./g, '.');

function symOf(node) {
  let s = checker.getSymbolAtLocation(node);
  if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
  return s;
}
const declOf = (node) => symOf(node)?.declarations?.[0];
function rootIdent(e) {
  e = skip(e);
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e : null;
}
const isModuleVar = (d) => d && ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && ts.isSourceFile(d.parent.parent.parent) && isProject(d.getSourceFile().fileName);
const isModuleState = (e) => { const id = rootIdent(e); return !!id && isModuleVar(declOf(id)); };
function fnOf(d) {
  if (!d) return null;
  if (hasBody(d)) return d;
  const init = (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer ? skip(d.initializer) : null;
  return hasBody(init) ? init : null;
}
const calleeName = (call) => { const c = skip(call.expression); return ts.isPropertyAccessExpression(c) ? c.name : c; };
const calleeText = (call) => flatText(skip(call.expression).getText());

const memo = new Map(), busy = new Set();
function fnEffects(fn) {
  if (memo.has(fn)) return memo.get(fn);
  if (busy.has(fn)) return empty();
  busy.add(fn);
  const r = walkFx(fn.body);
  busy.delete(fn);
  memo.set(fn, r);
  return r;
}

// 문장/식 하나의 효과. 안쪽 함수 정의는 건너뜀 (부를 때 셈). 호출에 넘긴 콜백은 실행된다고 봄
function walkFx(node) {
  const r = empty();
  const visit = (n) => {
    if (n !== node && ts.isFunctionLike(n)) {
      const p = n.parent;
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(n) && n.body) merge(r, walkFx(n.body));
      return;
    }
    if (ts.isCallExpression(n)) merge(r, callFx(n));
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && isModuleState(n.left)) r.fx.add('mem');
    if ((ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator) && isModuleState(n.operand)) r.fx.add('mem');
    ts.forEachChild(n, visit);
  };
  if (node) visit(node);
  return r;
}

function callFx(call) {
  const r = empty();
  const c = skip(call.expression);
  if (ts.isPropertyAccessExpression(c) && MUTATORS.has(c.name.text) && isModuleState(c.expression)) r.fx.add('mem');
  const d = declOf(calleeName(call));
  if (!d) return merge(r, unknown(`${calleeText(call)}()`));
  return merge(r, declFx(d, call));
}

function declFx(d, call) {
  const f = d.getSourceFile().fileName;
  if (!isProject(f)) {
    const r = libFx(f, call);
    for (const a of call.arguments) {  // 라이브러리에 넘긴 함수 값 (Array.from(…, worker))
      const fn = ts.isIdentifier(a) && fnOf(declOf(a));
      if (fn && isProject(fn.getSourceFile().fileName)) merge(r, fnEffects(fn));
    }
    return r;
  }
  const fn = fnOf(d);
  if (fn) return fnEffects(fn);
  if (ts.isParameter(d)) return paramFx(d);
  if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) return implFx(d, call);
  if (ts.isShorthandPropertyAssignment(d)) return valueFx(d.name);
  const alias = aliasOf(d);
  if (alias) return valueFx(alias);
  return unknown(`${calleeText(call)}()`);
}
function aliasOf(d) {
  if (!ts.isVariableDeclaration(d) || !d.initializer) return null;
  const init = skip(d.initializer);
  if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) return init;
  if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === 'bind') return init.expression.expression;
  return null;
}

function libFx(f, call) {
  const c = skip(call.expression);
  const name = calleeName(call).getText();
  if (name === 'fetch') return { fx: new Set(['http']), why: [] };
  if (ts.isPropertyAccessExpression(c) && rootIdent(c.expression)?.text === 'console') return empty();
  if (/\/typescript\/lib\/lib\.|@types\/node\//.test(f)) return empty();  // 언어 기본. 전역 바꾸기는 위에서 따로
  for (const [re, fx] of LIB) if (re.test(f)) return { fx: new Set([fx]), why: [] };
  return unknown(`${calleeText(call)}()`);
}

// 매개변수로 받은 함수: 모든 호출처가 넘긴 값을 따라감
const parBusy = new Set();
function paramFx(p) {
  const fn = p.parent, i = fn.parameters.indexOf(p);
  const sites = callIndex().get(fn) ?? [];
  if (!sites.length || parBusy.has(p)) return sites.length ? empty() : unknown(`${p.name.getText()}() (매개변수)`);
  parBusy.add(p);
  const r = empty();
  for (const c of sites) if (c.arguments[i]) merge(r, valueFx(c.arguments[i]));
  parBusy.delete(p);
  return r;
}
function valueFx(a) {
  a = skip(a);
  if (hasBody(a)) return walkFx(a.body);
  const nameNode = ts.isPropertyAccessExpression(a) ? a.name : a;
  const d = ts.isIdentifier(nameNode) ? declOf(nameNode) : null;
  if (d && !isProject(d.getSourceFile().fileName) && d.name?.getText() === 'fetch') return { fx: new Set(['http']), why: [] };
  if (!d || !isProject(d.getSourceFile().fileName)) return unknown(flatText(a.getText()));
  if (aliasOf(d)) return valueFx(aliasOf(d));
  const fn = fnOf(d);
  if (fn) return fnEffects(fn);
  if (ts.isParameter(d)) return paramFx(d);
  if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) return implFx(d, null, a.getText());
  return unknown(flatText(a.getText()));
}

// 인터페이스 멤버 → 그 인터페이스로 만든 객체 리터럴의 구현 (의존성 주입 따라가기)
function implFx(member, call, text = call && calleeText(call)) {
  const impls = sameMembers(member).flatMap((m) => implIndex().get(m) ?? []);
  if (!impls.length) return unknown(`${text}() (구현 못 찾음)`);
  const r = empty();
  for (const p of impls) merge(r, ts.isShorthandPropertyAssignment(p) ? valueFx(p.name) : fnEffects(fnOf(p) ?? p));
  return r;
}

let _impl, _calls, _groups;
function sameMembers(member) {
  if (!_groups) {
    _groups = new Map();
    const link = (decls) => {
      const all = new Set(decls.flatMap((d) => [...(_groups.get(d) ?? [d])]));
      for (const d of all) _groups.set(d, all);
    };
    eachNode((n) => {
      if (!ts.isInterfaceDeclaration(n) || !n.heritageClauses) return;
      const type = checker.getTypeAtLocation(n.name);
      const bases = checker.getBaseTypes(type);
      for (const p of checker.getPropertiesOfType(type)) {
        link([...(p.declarations ?? []), ...bases.flatMap((b) => checker.getPropertyOfType(b, p.name)?.declarations ?? [])]);
      }
    });
  }
  return [...(_groups.get(member) ?? [member])];
}
function eachNode(fn) { for (const s of files) { const v = (n) => { fn(n, s); ts.forEachChild(n, v); }; v(s); } }
function implIndex() {
  if (_impl) return _impl;
  _impl = new Map();
  eachNode((n) => {
    if (!ts.isObjectLiteralExpression(n)) return;
    const ctype = checker.getContextualType(n);
    if (!ctype) return;
    for (const p of n.properties) {
      if (!p.name || !(ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isShorthandPropertyAssignment(p))) continue;
      if (ts.isPropertyAssignment(p) && !fnOf(p)) continue;
      const prop = checker.getPropertyOfType(ctype, p.name.getText());
      for (const d of prop?.declarations ?? []) if (d !== p) (_impl.get(d) ?? _impl.set(d, []).get(d)).push(p);
    }
  });
  return _impl;
}
// 함수 노드 → 그것을 부르는 호출식들 (테스트 제외)
function callIndex() {
  if (_calls) return _calls;
  _calls = new Map();
  eachNode((n) => {
    if (!ts.isCallExpression(n)) return;
    const fn = fnOf(declOf(calleeName(n)));
    if (fn) (_calls.get(fn) ?? _calls.set(fn, []).get(fn)).push(n);
  });
  return _calls;
}
const fxOf = (node) => { const r = walkFx(node); return { fx: [...r.fx].sort(), why: [...new Set(r.why)].sort() }; };

// ── 새는 예외 ──────────────────────────────────────────
// 던질 수 있는 호출: 효과 있는 라이브러리 호출, 새는 예외가 있는 프로젝트 함수(주입·매개변수 따라감)
const thrMemo = new Map();
function mayThrow(fn) {
  if (thrMemo.has(fn)) return thrMemo.get(fn);
  thrMemo.set(fn, false);  // 순환이면 false
  const l = leaks(fn);
  const r = l.throws || l.calls.length > 0;
  thrMemo.set(fn, r);
  return r;
}
function leaks(fn) {
  const out = { throws: false, calls: [] };
  const visit = (n, g) => {
    if (n !== fn.body && ts.isFunctionLike(n)) {
      const p = n.parent;
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(n) && n.body) visit(n.body, g);
      return;
    }
    if (ts.isTryStatement(n)) {
      visit(n.tryBlock, g || !!n.catchClause);
      if (n.catchClause) visit(n.catchClause.block, g);
      if (n.finallyBlock) visit(n.finallyBlock, g);
      return;
    }
    if (ts.isThrowStatement(n) && !g) out.throws = true;
    if (ts.isCallExpression(n) && !g && !caught(n) && callThrows(n)) out.calls.push(n);
    ts.forEachChild(n, (c) => visit(c, g));
  };
  if (fn.body) visit(fn.body, false);
  return out;
}
// x.catch(...)로 바로 받는 호출
const caught = (call) => ts.isPropertyAccessExpression(call.parent) && call.parent.name.text === 'catch' && ts.isCallExpression(call.parent.parent);
function callThrows(call) {
  const d = declOf(calleeName(call));
  if (!d) return false;
  if (!isProject(d.getSourceFile().fileName)) {
    if (calleeName(call).getText() === 'fetch' || libFx(d.getSourceFile().fileName, call).fx.size) return true;
    return call.arguments.some((a) => { const fn = ts.isIdentifier(a) && fnOf(declOf(a)); return fn && isProject(fn.getSourceFile().fileName) && mayThrow(fn); });
  }
  return valueThrows(d);
}
const thrBusy = new Set();
function valueThrows(d) {
  if (!d || thrBusy.has(d)) return false;
  thrBusy.add(d);
  try {
    const fn = fnOf(d);
    if (fn) return mayThrow(fn);
    if (aliasOf(d)) { const a = aliasOf(d); const n = ts.isPropertyAccessExpression(a) ? a.name : a; return valueThrows(declOf(n)) || (!isProject(declOf(n)?.getSourceFile().fileName ?? '') && n.getText() === 'fetch'); }
    if (ts.isParameter(d)) {
      const f = d.parent, i = f.parameters.indexOf(d);
      return (callIndex().get(f) ?? []).some((c) => {
        const a = c.arguments[i] && skip(c.arguments[i]);
        if (!a) return false;
        if (hasBody(a)) return mayThrow(a);
        const n = ts.isPropertyAccessExpression(a) ? a.name : a;
        return ts.isIdentifier(n) && valueThrows(declOf(n));
      });
    }
    if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) {
      return sameMembers(d).flatMap((m) => implIndex().get(m) ?? []).some((p) => ts.isShorthandPropertyAssignment(p) ? valueThrows(declOf(p.name)) : mayThrow(fnOf(p) ?? p));
    }
    return false;
  } finally { thrBusy.delete(d); }
}

// ── 글자 ──────────────────────────────────────────────
// 원문 글자 그대로. 길면 템플릿 문자열·객체·블록 함수 → …, 그래도 길면 호출 인자 → (…)
function short(node, limit = 72) {
  const s = node.getSourceFile();
  const flat = (t) => t.replace(/\s*\n\s*/g, ' ').replace(/\(\s+/g, '(').replace(/,?\s+\)/g, ')').replace(/,?\s+]/g, ']').replace(/\s{2,}/g, ' ');
  const txt = (n, rule, top) => {
    if (n !== top) { const r = rule(n); if (r != null) return r; }
    let out = '', pos = n.getStart(s);
    n.forEachChild((c) => { const cs = c.getStart(s); out += s.text.slice(pos, cs).replace(/\/\/[^\n]*\n|\/\*[\s\S]*?\*\//g, ' ') + txt(c, rule, top); pos = c.end; });
    return out + s.text.slice(pos, n.end);
  };
  const r1 = (n) => ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) ? '`…`'
    : ts.isStringLiteral(n) && n.text.length > 20 ? `'…'`
    : ts.isObjectLiteralExpression(n) && n.properties.length ? '{…}'
    : hasBody(n) && ts.isBlock(n.body) ? `${n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : ''}(${n.parameters.map((p) => p.name.getText()).join(', ')}) => {…}`
    : null;
  const r2 = (n) => r1(n) ?? (ts.isCallExpression(n) && n.arguments.length ? `${txt(n.expression, r1, n)}(…)` : null);
  for (const [rule, top] of [[() => null, node], [r1, node], [r2, node], [r2, null]]) {
    const t = flat(txt(node, rule, top));
    if (t.length <= limit) return t;
  }
  return flat(txt(node, r2, null)).slice(0, limit - 1) + '…';
}

// ── 구조 ──────────────────────────────────────────────
const stmtsOf = (n) => (n ? (ts.isBlock(n) ? [...n.statements] : [n]) : []);
function ends(stmts) {
  const last = stmts.at(-1);
  if (!last) return false;
  if (ts.isBlock(last)) return ends([...last.statements]);
  return ts.isReturnStatement(last) || ts.isThrowStatement(last);
}
const nameOf = (fn) => fn.name?.getText() ?? (ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText() : '(익명)');

// 카드로 만들 함수: 맨 위 함수/화살표 const, 그 안의 블록 본문 함수
const cards = [];
function collect(stmts, parent) {
  for (const s of stmts) {
    let fn = null;
    // 컴포넌트 안 훅에 넘긴 함수(useEffect, useState 초기값 등)도 카드로. 이름은 훅:줄
    if (parent) {
      const d = ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0].initializer : null;
      const c = skip((ts.isExpressionStatement(s) ? s.expression : d) ?? s);
      const arg = ts.isCallExpression(c) && /^use[A-Z]/.test(c.expression.getText()) && c.arguments.map(skip).find((a) => hasBody(a) && ts.isBlock(a.body));
      if (arg) {
        cards.push({ fn: arg, name: `${c.expression.getText()}:${line(s)}`, parent, stmt: s });
        collect(arg.body.statements, parent);
        continue;
      }
    }
    if (ts.isFunctionDeclaration(s) && s.body) fn = s;
    if (ts.isVariableStatement(s) && s.declarationList.declarations.length === 1) {
      const init = s.declarationList.declarations[0].initializer && skip(s.declarationList.declarations[0].initializer);
      if (hasBody(init) && (!parent || ts.isBlock(init.body))) fn = init;
    }
    if (!fn) continue;
    cards.push({ fn, name: nameOf(fn), parent, stmt: s });
    if (ts.isBlock(fn.body)) collect(fn.body.statements, nameOf(fn));
  }
}
collect(sf.statements, null);
const cardOf = new Map(cards.map((c) => [c.fn, c]));
const cardNames = new Set(cards.map((c) => c.name));

class Builder {
  function(card) {
    const fn = card.fn;
    this.fn = fn;
    this.leak = leaks(fn);
    this.hinted = new Set();
    this.dead = paramConstants(fn);
    const body = ts.isBlock(fn.body) ? [...fn.body.statements] : null;
    let rows, hidden;
    if (body) [rows, hidden] = this.top(body);
    else [rows, hidden] = [[this.row('return', short(fn.body, 70), fn.body, { end: true })], 0];
    const { fx, why } = fxOf(fn.body);
    if (this.leak.throws || this.leak.calls.length) fx.push('throw');
    let exits = 0;
    const exitLines = [], branchLines = [];
    // ponytail: 호출을 고르는 삼항만 갈래로 셈. 값만 고르는 삼항(로그 문구 등)은 제외
    const hasCall = (x) => ts.isCallExpression(x) || !!ts.forEachChild(x, (c) => !ts.isFunctionLike(c) && hasCall(c) || undefined);
    const count = (n) => { if (n !== fn && ts.isFunctionLike(n) && cardOf.has(n)) return; if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) { exits++; exitLines.push(line(n)); } if (ts.isIfStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n) || (ts.isConditionalExpression(n) && [n.whenTrue, n.whenFalse].some(hasCall))) branchLines.push(line(n)); ts.forEachChild(n, count); };
    count(fn);
    if (!body) exits = 1;
    return {
      name: card.name, sig: `${card.name}(${fn.parameters.map((p) => p.name.getText()).join(', ')})`,
      a: line(card.stmt), b: line(card.stmt, true),
      async: !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword), parent: card.parent,
      exits, falls: body ? !ends(body) : false, fx, why, rows, hidden, exitLines, branchLines,
      exported: !!card.stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    };
  }

  top(body) {
    const guard = (s) => ts.isIfStatement(s) && !s.elseStatement && ends(stmtsOf(s.thenStatement));
    const first = body.findIndex(guard);
    if (first < 0) return this.block(body, true);
    let last = first;
    while (last + 1 < body.length && guard(body[last + 1])) last++;
    const rows = [];
    let hidden = 0;
    if (first > 0) {
      const [r, h] = this.block(body.slice(0, first));
      hidden += h;
      if (r.length) rows.push({ group: 'setup', rows: r });
    }
    const guards = [];
    for (const s of body.slice(first, last + 1)) { const [r, h] = this.block([s]); hidden += h; guards.push(...r); }
    rows.push({ group: 'guards', rows: guards });
    const [rest, h] = this.block(body.slice(last + 1), true);
    return [rows.concat(rest), hidden + h];
  }

  block(stmts, top = false) {
    const rows = [];
    let hidden = 0;
    for (let i = 0; i < stmts.length; i++) {
      const [r, h] = this.stmt(stmts[i]);
      hidden += h;
      if (!r) continue;
      if (r.kind === 'flat') { rows.push(...r.rows); continue; }
      // 일부 갈래만 끝나고 뒤에 문장이 있으면: 갈래 + 이어서
      if (top && r.kind === 'branch' && r.arms.length > 1 && i + 1 < stmts.length) {
        const open = r.arms.map((a, n) => (a.end ? 0 : n + 1)).filter(Boolean);
        if (open.length && open.length < r.arms.length) {
          rows.push({ group: 'chain', rows: [r] });
          const [tail, h2] = this.block(stmts.slice(i + 1));
          rows.push({ group: 'then', from: open, rows: tail });
          return [rows, hidden + h2];
        }
      }
      rows.push(r.kind === 'branch' && r.switch ? { group: 'chain', rows: [r] } : r);
    }
    return [rows, hidden];
  }

  leaksIn(node) { return this.leak.calls.some((c) => c.pos >= node.pos && c.end <= node.end); }

  row(kind, text, node, extra = {}) {
    const { fx, why } = fxOf(extra.fxNode ?? node);
    if (this.leaksIn(extra.fxNode ?? node)) fx.push('throw');
    delete extra.fxNode;
    const act = (kind === 'stmt' || kind === 'return') && fx.length ? this.act(node) : null;
    return { kind, text, a: line(node), b: line(node, true), fx, why, ...(act ? { act } : {}), ...extra };
  }

  // 문장의 동작 이름: 바뀌는 전역이면 NAME =, 아니면 효과 있는 가장 바깥 호출
  act(s) {
    let found = null;
    const visit = (n) => {
      if (found || (n !== s && ts.isFunctionLike(n) && !ts.isCallExpression(n.parent))) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isModuleState(n.left)) { found = `${rootIdent(n.left).text} =`; return; }
      if (ts.isCallExpression(n) && callFx(n).fx.size) {
        const d = declOf(calleeName(n));
        const lib = d && !isProject(d.getSourceFile().fileName);
        const passed = lib && n.arguments.find((a) => ts.isIdentifier(a) && fnOf(declOf(a)));
        found = passed ? passed.text : calleeText(n).split('.').slice(-2).join('.');
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(s);
    return found;
  }

  stmt(s) {
    const lines = line(s, true) - line(s) + 1;
    if (ts.isVariableStatement(s) && cardOf.has(skip(s.declarationList.declarations[0]?.initializer ?? s))) {
      const fn = skip(s.declarationList.declarations[0].initializer);
      return [{ kind: 'def', text: short(s.declarationList, 50), a: line(s), b: line(s, true), fx: [], why: [], ref: cardOf.get(fn).name }, 0];
    }
    if (ts.isFunctionDeclaration(s) && cardOf.has(s)) return [{ kind: 'def', text: `function ${s.name.text}(…)`, a: line(s), b: line(s, true), fx: [], why: [], ref: s.name.text }, 0];
    if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEmptyStatement(s)) return [null, 0];
    if (ts.isVariableStatement(s) || ts.isExpressionStatement(s)) {
      const node = ts.isVariableStatement(s) ? s.declarationList : s.expression;
      return fxOf(s).fx.length ? [this.row('stmt', short(node), s), 0] : [null, lines];
    }
    if (ts.isReturnStatement(s)) return [this.row('return', 'return' + (s.expression ? ' ' + short(s.expression) : ''), s, { end: true }), 0];
    if (ts.isThrowStatement(s)) return [this.row('raise', 'throw ' + short(s.expression), s, { end: true }), 0];
    if (ts.isContinueStatement(s) || ts.isBreakStatement(s)) return [this.row('stmt', s.getText().replace(/;$/, ''), s), 0];
    if (ts.isIfStatement(s)) return [this.branch(s), 0];
    if (ts.isBlock(s)) { const [r, h] = this.block([...s.statements]); return [r.length ? { kind: 'flat', rows: r } : null, h]; }
    if (ts.isIterationStatement(s, false)) {
      const [kids, h] = this.block(stmtsOf(s.statement));
      const head = ts.isDoStatement(s) ? `do … while (${short(s.expression, 40)})` : flatText(sf.text.slice(s.getStart(sf), s.statement.getStart(sf))).trim();
      const fxNode = s.expression ?? s.initializer ?? s.condition;
      return [this.row('loop', head, s, { fxNode, kids, hidden: h, end: false }), 0];
    }
    if (ts.isSwitchStatement(s)) {
      const arms = s.caseBlock.clauses.map((c) => {
        const [kids, h] = this.block([...c.statements]);
        const isCase = ts.isCaseClause(c);
        return { kw: isCase ? 'case' : 'default', test: isCase ? short(c.expression, 60) : '', a: line(c), b: line(c, true), kids, hidden: h, end: ends([...c.statements]), fx: [], why: [] };
      });
      return [{ kind: 'branch', switch: true, head: `switch (${short(s.expression, 40)})`, arms, a: line(s), b: line(s, true) }, 0];
    }
    if (ts.isTryStatement(s)) {
      const arms = [];
      let [kids, h] = this.block([...s.tryBlock.statements]);
      arms.push({ kw: 'try', test: '', a: line(s), b: line(s.tryBlock, true), kids, hidden: h, end: ends([...s.tryBlock.statements]) });
      if (s.catchClause) {
        [kids, h] = this.block([...s.catchClause.block.statements]);
        const v = s.catchClause.variableDeclaration;
        arms.push({ kw: 'catch', test: v ? `(${v.name.getText()})` : '', a: line(s.catchClause), b: line(s.catchClause, true), kids, hidden: h, end: ends([...s.catchClause.block.statements]) });
      }
      if (s.finallyBlock) {
        [kids, h] = this.block([...s.finallyBlock.statements]);
        arms.push({ kw: 'finally', test: '', a: line(s.finallyBlock), b: line(s.finallyBlock, true), kids, hidden: h, end: false });
      }
      return [{ kind: 'branch', arms, a: line(s), b: line(s, true) }, 0];
    }
    return [this.row('stmt', short(s), s), 0];
  }

  branch(s) {
    const arms = [];
    let node = s, kw = 'if';
    for (;;) {
      const [kids, h] = this.block(stmtsOf(node.thenStatement));
      const t = fxOf(node.expression);
      if (this.leaksIn(node.expression)) t.fx.push('throw');
      arms.push({ kw, test: `(${short(node.expression, 90)})`, a: line(node), b: line(node.thenStatement, true), kids, hidden: h,
        end: ends(stmtsOf(node.thenStatement)), fx: t.fx, why: t.why, ...this.notes(node.expression) });
      const e = node.elseStatement;
      if (e && ts.isIfStatement(e)) { node = e; kw = 'else if'; continue; }
      if (e) {
        const [k2, h2] = this.block(stmtsOf(e));
        arms.push({ kw: 'else', test: '', a: line(e), b: line(e, true), kids: k2, hidden: h2, end: ends(stmtsOf(e)) });
      }
      break;
    }
    return { kind: 'branch', arms, a: line(s), b: line(s, true) };
  }

  // 조건 옆 표시: 멀리서 정한 const, 늘 같은 값이 오는 매개변수
  notes(test) {
    const out = {};
    const top = ts.isBlock(this.fn.body) ? this.fn.body.statements : [];
    const visit = (n) => {
      if (ts.isIdentifier(n) && !this.hinted.has(n.text)) {
        const d = declOf(n);
        const st = d && ts.isVariableDeclaration(d) && d.parent.parent;
        if (st && top.includes(st) && d.parent.flags & ts.NodeFlags.Const && d.initializer && line(test) - line(st, true) > 2 && !hasBody(skip(d.initializer)) && !fxOf(st).fx.length) {
          const rhs = short(d.initializer, 70);
          if (rhs.length <= 70) { out.def = { text: `${n.text} = ${rhs}`, line: line(st) }; this.hinted.add(n.text); }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(test);
    const mark = (n) => { if (ts.isIdentifier(n)) this.hinted.add(n.text); ts.forEachChild(n, mark); };
    mark(test);
    const e = skip(test);
    const id = ts.isIdentifier(e) ? e : ts.isPrefixUnaryExpression(e) && ts.isIdentifier(e.operand) ? e.operand : null;
    if (id && this.dead[id.text]) out.dead = { param: id.text, ...this.dead[id.text] };
    return out;
  }
}

// 제품 코드의 모든 호출이 같은 리터럴을 넘기는 매개변수 (안 넘기면 undefined)
function paramConstants(fn) {
  const sites = callIndex().get(fn) ?? [];
  const out = {};
  if (!sites.length) return out;
  const lit = (a) => {
    if (!a) return 'undefined';
    a = skip(a);
    if (ts.isStringLiteral(a)) return JSON.stringify(a.text);
    if (ts.isNumericLiteral(a)) return a.text;
    if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(a.kind)) return a.getText();
    if (ts.isIdentifier(a) && a.text === 'undefined') return 'undefined';
    return null;
  };
  fn.parameters.forEach((p, i) => {
    const vals = sites.map((c) => lit(c.arguments[i]));
    if (vals.every((v) => v !== null && v === vals[0])) out[p.name.getText()] = { value: vals[0], lines: sites.map((c) => `${rel(c.getSourceFile().fileName)}:${line(c)}`) };
  });
  return out;
}

// 부르는 곳: 직접 호출 + 값으로 넘기기
function owner(n) {
  for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p) && (p.name || ts.isVariableDeclaration(p.parent))) return nameOf(p);
  return '(module)';
}
function callers(card) {
  const out = [];
  for (const c of callIndex().get(card.fn) ?? []) {
    const same = c.getSourceFile() === sf;
    out.push({ by: same ? owner(c) : `${path.basename(c.getSourceFile().fileName)} › ${owner(c)}`, how: 'call', line: line(c) });
  }
  eachNode((n, s) => {
    if (s !== sf || !ts.isIdentifier(n) || !ts.isCallExpression(n.parent) || !n.parent.arguments.includes(n)) return;
    if (fnOf(declOf(n)) === card.fn) out.push({ by: owner(n), how: calleeText(n.parent), line: line(n) });
  });
  return out;
}

// ── 조립 ──────────────────────────────────────────────
const b = new Builder();
const funcs = cards.map((c) => ({ ...b.function(c), callers: callers(c) }));

const consts = {}, state = new Set(), carriers = new Set(cardNames);
const visit = (n) => {
  if (ts.isIdentifier(n)) {
    const d = declOf(n);
    if (isModuleVar(d) && d.parent.flags & ts.NodeFlags.Const && d.initializer) {
      const v = skip(d.initializer);
      if (ts.isStringLiteral(v) && v.text.length <= 30) consts[n.text] = v.text;
      else if (ts.isNumericLiteral(v)) consts[n.text] = Number(v.text);
    }
  }
  if ((ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && isModuleState(n.left))) state.add(rootIdent(n.left).text);
  if (ts.isCallExpression(n)) {
    const c = skip(n.expression);
    if (ts.isPropertyAccessExpression(c) && MUTATORS.has(c.name.text) && isModuleState(c.expression)) state.add(rootIdent(c.expression).text);
    const d = declOf(calleeName(n));
    if (d && isProject(d.getSourceFile().fileName)) carriers.add(calleeName(n).getText());
  }
  ts.forEachChild(n, visit);
};
visit(sf);

// 주요 흐름: 밖에서 부르는 export 함수에서 가장 큰 호출 대상을 따라감. 지금의 절반보다 작으면 멈춤
const size = Object.fromEntries(funcs.map((f) => [f.name, f.b - f.a]));
const callees = Object.fromEntries(funcs.map((f) => [f.name, funcs.filter((g) => g.callers.some((c) => c.by === f.name)).map((g) => g.name)]));
const flow = [];
for (const card of cards) {
  if (card.parent || !card.stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
  const outside = funcs.find((f) => f.name === card.name).callers.filter((c) => c.by.includes(' › '));
  const p = [card.name];
  let cur = card.name;
  for (;;) {
    const next = [...callees[cur]].sort((x, y) => size[y] - size[x])[0];
    if (!next || p.includes(next) || size[next] < size[cur] / 2) break;
    p.push(next);
    cur = next;
  }
  flow.push({ entry: card.name, via: [...new Set(outside.map((c) => c.by.split(' › ')[0]))].join(', ') || 'export', path: p });
}

const data = {
  repo: path.basename(root), lang: 'ts', file: target, lines: sf.text.split('\n').length - (sf.text.endsWith('\n') ? 1 : 0),
  funcs, consts, carriers: [...carriers].sort(), flow,
  state: [...state].map((name) => ({ name, saved: false })),
};
// LLM 요약을 코드에서 뽑은 사실과 대조
const sumPath = path.join(HERE, `summary-${path.basename(target).replace(/\.[jt]sx?$/, '')}.json`);
if (fs.existsSync(sumPath)) {
  const S = JSON.parse(fs.readFileSync(sumPath, 'utf8'));
  const byName = Object.fromEntries(funcs.map((f) => [f.name, f]));
  const idents = new Set();
  const grab = (n) => { if (ts.isIdentifier(n)) idents.add(n.text); if (ts.isStringLiteral(n)) idents.add(n.text); ts.forEachChild(n, grab); };
  grab(sf);
  const fxName = { mem: '메모리', file: '파일', http: 'HTTP', ext: '외부', db_r: 'DB읽기', db_w: 'DB쓰기', unknown: '?' };
  let pass = 0, total = 0;
  const check = (item, scope) => {
    const why = [], c = item.claims ?? {};
    const f = c.fn ? byName[c.fn] : scope;
    if (c.fn && !f) why.push(`없는 함수: ${c.fn}`);
    for (const [a, b] of item.refs ?? []) {
      if (a < 1 || b > data.lines) why.push(`없는 줄: L${a}`);
      else if (scope && (a < scope.a || b > scope.b)) why.push(`L${a}이 ${scope.name} 밖`);
    }
    if (f) {
      if (c.exits != null && c.exits !== f.exits) why.push(`끝 수가 다름: 요약 ${c.exits}, 코드 ${f.exits}`);
      const code = f.fx.filter((x) => x !== 'throw').sort();
      if (c.fx && c.fx.slice().sort().join() !== code.join()) why.push(`효과가 다름: 요약 [${c.fx.map((x) => fxName[x]).join(' ')}], 코드 [${code.map((x) => fxName[x]).join(' ')}]`);
      if (c.throws != null && c.throws !== f.fx.includes('throw')) why.push(`밖으로 새는 예외: 요약 ${c.throws ? '있음' : '없음'}, 코드 ${c.throws ? '없음' : '있음'}`);
    }
    for (const t of [[item.ko].flat().join(' '), [item.en].flat().join(' ')]) for (const m of (t ?? '').matchAll(/`([^`]+)`/g)) if (!m[1].split('.').every((w) => idents.has(w))) why.push(`원문에 없는 이름: ${m[1]}`);
    total++;
    if (!why.length) pass++;
    return { ok: !why.length, why: [...new Set(why)] };
  };
  S.file.result.check = check(S.file.result);
  for (const pt of S.file.points) pt.check = check(pt);
  for (const [name, item] of Object.entries(S.funcs)) item.check = byName[name] ? check(item, byName[name]) : { ok: false, why: [`없는 함수: ${name}`] };
  // 갈래 라벨: 그 줄에 실제 갈래가 있는지, 빠진 갈래는 없는지
  const armsOf = (rows, out = []) => {
    for (const r of rows) {
      if (r.group) { armsOf(r.rows, out); continue; }
      if (r.kind === 'branch') for (const a of r.arms) { out.push(a); armsOf(a.kids, out); }
      if (r.kind === 'loop') { out.push(r); armsOf(r.kids, out); }
    }
    return out;
  };
  const missing = [];
  for (const f of funcs) {
    const lines = new Set(armsOf(f.rows).map((a) => a.a));
    for (const key of Object.keys(S.arms)) {
      const [fn, ln] = key.split(':');
      if (fn === f.name) { total++; if (lines.has(+ln)) { pass++; S.arms[key].ok = true; } else S.arms[key].ok = false; }
    }
    for (const ln of lines) if (!S.arms[`${f.name}:${ln}`]) missing.push(`${f.name}:${ln}`);
  }
  S.key = S.key.filter((n) => byName[n]);
  data.summary = { ...S, stats: { pass, total, missing } };
}

const outPath = process.env.OUTLINE ?? path.join(HERE, `outline-${path.basename(target).replace(/\.[jt]sx?$/, '')}.json`);
if (fs.existsSync(outPath)) {
  const O = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  for (const f of funcs) {
    const cases = O.funcs[f.name]?.cases;
    f.uncovered = cases ? f.exitLines.filter((l) => !cases.some((c) => c.a <= l && l <= c.b)) : [];
    for (const c of cases ?? []) c.bad = c.a < f.a || c.b > f.b || (c.to && !funcs.some((g) => g.name === c.to));
  }
  data.outline = O;
}

const glossPath = glossArg ? path.resolve(glossArg) : path.join(HERE, `glossary-${path.basename(target).replace(/\.[jt]sx?$/, '')}.json`);
const glossary = fs.existsSync(glossPath) ? fs.readFileSync(glossPath, 'utf8') : '{"words":{},"symbols":{}}';
if (sf.text.includes('</script')) throw new Error('원문에 </script 가 있음');
const html = fs.readFileSync(path.join(HERE, process.env.TEMPLATE ?? 'template.html'), 'utf8')
  .replace('__DATA__', () => JSON.stringify(data))
  .replace('__GLOSSARY__', () => glossary)
  .replace('__SRC__', () => sf.text);
fs.writeFileSync(path.resolve(outArg), html);
console.log(`${funcs.length} functions → ${outArg}`);
