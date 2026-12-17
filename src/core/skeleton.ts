// 뼈대 추출: 함수 목록, 줄 범위, 끝나는 줄(return/throw), 조건 줄. 구문만 보고 타입 검사는 안 함
import ts from 'typescript';

export interface Fn {
  name: string;
  parent: string | null;
  a: number;
  b: number;
  exported: boolean;
  exits: number[];
  branches: number[];
  at?: [number, number]; // 이름 위치 (0부터 센 줄, 칸). 참조 찾기용
}

const kindOf = (file: string) =>
  file.endsWith('.tsx') ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;

export const supported = (file: string) => /\.(tsx?|jsx?|mjs|cjs)$/.test(file) && !file.endsWith('.d.ts');

type FnNode = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

export function skeleton(text: string, file: string): Fn[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindOf(file));
  const line = (n: ts.Node, end = false) => sf.getLineAndCharacterOfPosition(end ? n.end : n.getStart(sf)).line + 1;
  const skip = (e: ts.Node): ts.Node => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) e = e.expression;
    return e;
  };
  const hasBody = (n: ts.Node | undefined): n is FnNode => !!n && ts.isFunctionLike(n) && !!(n as ts.FunctionLikeDeclaration).body;

  // 함수로 칠 것: 맨 위 함수/화살표 const, 그 안의 블록 본문 함수, 컴포넌트가 훅에 넘긴 함수
  const cards: { fn: FnNode; name: string; parent: string | null; stmt: ts.Statement; id?: ts.Node }[] = [];
  const collect = (stmts: readonly ts.Statement[], parent: string | null) => {
    for (const s of stmts) {
      const decl = ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0] : null;
      if (parent) {
        const c = skip(ts.isExpressionStatement(s) ? s.expression : decl?.initializer ?? s);
        const arg = ts.isCallExpression(c) && /^use[A-Z]/.test(c.expression.getText(sf)) ? c.arguments.map(skip).find((a) => hasBody(a) && ts.isBlock(a.body)) : undefined;
        if (arg && hasBody(arg)) {
          cards.push({ fn: arg, name: `${(c as ts.CallExpression).expression.getText(sf)}:${line(s)}`, parent, stmt: s });
          collect((arg.body as ts.Block).statements, parent);
          continue;
        }
      }
      let fn: FnNode | null = null;
      let name = '';
      let id: ts.Node | undefined;
      if (ts.isFunctionDeclaration(s) && s.body) [fn, name, id] = [s as FnNode, s.name?.text ?? 'default', s.name];
      const init = decl?.initializer && skip(decl.initializer);
      if (init && hasBody(init) && (!parent || ts.isBlock(init.body))) [fn, name, id] = [init, decl!.name.getText(sf), decl!.name];
      if (!fn) continue;
      cards.push({ fn, name, parent, stmt: s, id });
      if (ts.isBlock(fn.body)) collect(fn.body.statements, name);
    }
  };
  collect(sf.statements, null);
  const own = new Set<ts.Node>(cards.map((c) => c.fn));

  // ponytail: 호출을 고르는 삼항만 갈래로 셈. 값만 고르는 삼항(로그 문구 등)은 제외
  const hasCall = (x: ts.Node): boolean => ts.isCallExpression(x) || !!ts.forEachChild(x, (c) => (!ts.isFunctionLike(c) && hasCall(c)) || undefined);

  return cards.map(({ fn, name, parent, stmt, id }) => {
    const exits: number[] = [];
    const branches: number[] = [];
    // 콜백(.then, .map 등) 안도 이 함수 몫. 따로 잡힌 함수만 건너뜀
    const walk = (n: ts.Node) => {
      if (n !== fn && own.has(n)) return;
      if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) exits.push(line(n));
      if (ts.isIfStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n) || (ts.isConditionalExpression(n) && [n.whenTrue, n.whenFalse].some(hasCall))) branches.push(line(n));
      ts.forEachChild(n, walk);
    };
    walk(fn);
    return {
      name, parent, a: line(stmt), b: line(stmt, true),
      exported: !!ts.getModifiers(stmt as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
      exits: [...new Set(exits)], branches: [...new Set(branches)],
      ...(id ? { at: ((p) => [p.line, p.character] as [number, number])(sf.getLineAndCharacterOfPosition(id.getStart(sf))) } : {}),
    };
  });
}
