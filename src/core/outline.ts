// LLM 해설: 프롬프트, 출력 모양, 대조(틀리면 한 번 재호출)
import type { Fn } from './skeleton';

export const PROMPT_VERSION = 3;

export const SYSTEM = `너는 처음 보는 코드 파일을 빨리 파악하게 돕는 해설을 쓴다. 읽는 사람은 코드를 거의 직접 읽지 않는 개발자다. 원문은 바로 옆에 열려 있으니 자세한 내용은 원문이 맡는다. 너는 짧게 쓴다.

문체 (ASD-STE100):
- 한 문장에 사실 하나. 주어와 동사를 쓴다. 문장은 "~합니다"로 끝낸다.
- 괄호 곁가지, 쉼표로 이어 붙인 나열, 수식어를 쓰지 않는다. 한 낱말은 한 뜻으로만 쓴다.
- 주석은 낡았을 수 있다. 코드만 근거로 쓴다.
- 코드 용어(PUT, phase, 매핑 같은 것)는 우리말로 푼다 ("PUT 단계"가 아니라 "사진 올리는 중"). 원래 글자는 lit, result, 함수 이름에만 쓴다. URL, ID 같은 흔한 낱말은 그대로 쓴다.

출력 항목과 길이:
- title: 파일이 하는 일 한 문장. 파일이 끝나는 주요 경로를 빠뜨리지 않는다. 50자 이하.
- results: 파일의 공개 함수가 돌려주는 결과 값(문자열 리터럴)과 그 뜻. meaning은 문장이 아닌 2~4단어 명사구 ("분석 중", "업로드 실패"). 없으면 빈 배열.
- funcs: 뼈대의 모든 함수를 원문 순서대로.
  - name: 원래 이름 그대로.
  - "useEffect:59"처럼 훅 이름과 줄로 된 name은 컴포넌트가 훅에 넘긴 함수다. ko는 언제 무엇을 하는지 쓴다 ("화면 열릴 때 복구 확인", "대기 중 화면 이동 막기").
  - ko: 짧은 한글 이름. "~하기"를 붙이지 않은 명사형 ("사진 한 장 올리기"는 되고 "사진 한 장 올리기 처리하기"는 안 됨). 12자 이하.
  - does: 함수가 하는 일 한 문장. 30자 이하. ko를 되풀이하는 문장이면 빈 문자열.
  - cases: 한 줄에 "경우 → 하는 일" 하나.
    - when: 경우. 명사구로 12자 이하 ("첫 시도 성공", "404 오류"). 부정형("409가 아님") 대신 "그 밖의 오류"처럼 쓴다. 조건에 안 걸린 기본 경로는 "그 밖"으로 시작한다.
    - lit: 경우가 특정 문자열 값이면 그 값 (따옴표 없이). 아니면 빈 문자열.
    - to: 이 경우 실행을 넘겨받는 함수. 이 파일 안의 함수면 그 이름. 이 프로젝트의 다른 파일(./, ../, @/, ~/ 경로)에서 import한 함수나 메서드면 원문에 쓰인 글자 그대로 ("photoUploadService.resume"). 그 글자는 a~b 줄 안에 있어야 한다. 라이브러리(react, expo-router 등 패키지)에서 가져온 것은 쓰지 않는다. 없으면 빈 문자열.
    - result: 이 경우 돌려주는 결과 값 (results에 있는 값). 없으면 빈 문자열.
    - then: 하는 일. 15자 이하 동사구 ("작업을 지웁니다") 또는 돌려주는 값 그대로 ("false", "null"). to나 result가 이미 말하는 내용은 다시 쓰지 않는다. to나 result만으로 충분하면 빈 문자열.
    - a, b: 이 줄의 근거가 되는 원문 줄 범위. 함수 범위 안이어야 한다.
    - 반복문이나 try 본문 자체는 경우가 아니다.
    - 뼈대의 exits에 있는 모든 줄은 어떤 case의 a~b 안에 들어가야 한다.
    - 뼈대의 branches에 있는 모든 조건 줄(if, case, catch)도 어떤 case의 a~b 안에 들어가야 한다. 조건에서 시작하는 case의 a는 그 조건 줄로 잡는다.
    - 갈래가 없는 작은 함수는 cases를 빈 배열로 둔다 (exits 줄이 하나뿐이고 branches가 없으면).`;

const str = { type: 'string' };
export const SCHEMA = {
  type: 'object', required: ['title', 'results', 'funcs'],
  properties: {
    title: str,
    results: { type: 'array', items: { type: 'object', required: ['value', 'meaning'], properties: { value: str, meaning: str } } },
    funcs: { type: 'array', items: { type: 'object', required: ['name', 'ko', 'does', 'cases'], properties: {
      name: str, ko: str, does: str,
      cases: { type: 'array', items: { type: 'object', required: ['when', 'lit', 'then', 'to', 'result', 'a', 'b'], properties: {
        when: str, lit: str, then: str, to: str, result: str, a: { type: 'integer' }, b: { type: 'integer' } } } } } } },
  },
};

interface RawCase { when: string; lit: string; then: string; to: string; result: string; a: number; b: number }
interface Raw { title: string; results: { value: string; meaning: string }[]; funcs: { name: string; ko: string; does: string; cases: RawCase[] }[] }

export interface Case { when: string; lit?: string; then?: string; to?: string; result?: string; a: number; b: number }
export interface View {
  title: string;
  results: [string, string][];
  names: Record<string, string>;
  funcs: Record<string, { does?: string; cases?: Case[] }>;
}

export type Ask = (prompt: string) => Promise<unknown>;

// 대조: 빠진 함수, 안 덮인 return/throw와 조건, 함수 밖 줄, 없는 함수 이름
// 프로젝트 안 경로에서 import한 이름들. 패키지(react, expo-router…)는 제외
// ponytail: './', '@/', '~/', '#' 로 시작하는 경로만 프로젝트로 봄. 모노레포 내부 패키지(@scope/pkg)는 빠짐
export function localImports(text: string): Set<string> {
  const names = new Set<string>();
  for (const [, clause, spec] of text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    if (!/^(\.|@\/|~\/|#)/.test(spec)) continue;
    const braces = clause.match(/\{([\s\S]*)\}/)?.[1] ?? '';
    for (const part of braces.split(',')) {
      const n = part.replace(/^\s*type\s+/, '').split(/\s+as\s+/).pop()!.trim();
      if (n) names.add(n);
    }
    const head = clause.replace(/\{[\s\S]*\}/, '').replace(/\*\s+as\s+/, '').split(',').map((x) => x.trim()).filter(Boolean);
    head.forEach((n) => names.add(n));
  }
  return names;
}

export function check(o: Raw, fns: Fn[], text: string): string[] {
  const errs: string[] = [];
  const lines = text.split('\n');
  const local = localImports(text);
  for (const f of fns) {
    const g = o.funcs.find((x) => x.name === f.name);
    if (!g) { errs.push(`함수 ${f.name}가 빠짐`); continue; }
    const cs = g.cases;
    const covered = (l: number) => cs.some((c) => c.a <= l && l <= c.b);
    if (cs.length || f.exits.length > 1 || f.branches.length) {
      for (const l of f.exits) if (!covered(l)) errs.push(`${f.name}: ${l}줄의 return/throw를 덮는 case가 없음`);
      for (const l of f.branches) if (!covered(l)) errs.push(`${f.name}: ${l}줄의 조건을 덮는 case가 없음`);
    }
    for (const c of cs) {
      if (c.a < f.a || c.b > f.b || c.a > c.b) errs.push(`${f.name}: case "${c.when}"의 줄 ${c.a}-${c.b}가 함수 범위 ${f.a}-${f.b} 밖`);
      if (!c.then && !c.to && !c.result) errs.push(`${f.name}: case "${c.when}"의 하는 일(then, to, result)이 모두 비어 있음`);
      if (c.to && !fns.some((x) => x.name === c.to)) {
        if (!local.has(c.to.split('.')[0])) errs.push(`${f.name}: case "${c.when}"의 to "${c.to}"는 이 파일 함수도, 프로젝트에서 import한 이름도 아님 (라이브러리면 빈 문자열)`);
        else if (!lines.slice(c.a - 1, c.b).join('\n').includes(c.to)) errs.push(`${f.name}: case "${c.when}"의 to "${c.to}"가 ${c.a}-${c.b}줄에 없음`);
      }
    }
  }
  return errs;
}

const blank = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '')) as Partial<T>;

function toView(o: Raw): View {
  return {
    title: o.title,
    results: o.results.map((r) => [r.value, r.meaning]),
    names: Object.fromEntries(o.funcs.map((f) => [f.name, f.ko])),
    funcs: Object.fromEntries(o.funcs.map((f) => [f.name, blank({ does: f.does, cases: f.cases.length ? (f.cases.map(blank) as Case[]) : '' }) as View['funcs'][string]])),
  };
}

export async function explain(file: string, text: string, fns: Fn[], ask: Ask): Promise<{ view: View; errors: string[] }> {
  const numbered = text.split('\n').map((l, i) => `${String(i + 1).padStart(4)}  ${l}`).join('\n');
  const bones = fns.map((f) => ({ name: f.name, lines: `${f.a}-${f.b}`, exits: f.exits, branches: f.branches, exported: f.exported }));
  const base = `뼈대 (코드에서 추출):\n${JSON.stringify(bones)}\n\n원문 ${file} (줄 번호 붙음):\n${numbered}`;
  let o = (await ask(base)) as Raw;
  let errors = check(o, fns, text);
  if (errors.length) {
    o = (await ask(`${base}\n\n이전 답:\n${JSON.stringify(o)}\n\n이전 답의 오류. 고친 전체 답을 다시 써라:\n- ${errors.join('\n- ')}`)) as Raw;
    errors = check(o, fns, text);
  }
  return { view: toView(o), errors };
}
