// 구조 뽑기 → claude -p 한 번 → 대조(틀리면 한 번 재호출) → 화면
// node llm.mjs <repo> <file> <out.html>
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [repo, file, out] = process.argv.slice(2);
const MODEL = process.env.MODEL;
const HERE = path.dirname(new URL(import.meta.url).pathname);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'code-layer-'));
const gen = (html, env = {}) => execFileSync('node', [path.join(HERE, 'gen-ts.mjs'), repo, file, html],
  { env: { ...process.env, TEMPLATE: 'simple.html', ...env }, stdio: ['ignore', 'ignore', 'inherit'] });

// 1. 구조 뽑기 (기존 생성기 출력에서 뼈대만)
gen(path.join(TMP, 'skel.html'), { OUTLINE: '/dev/null/none' });
const D = JSON.parse(fs.readFileSync(path.join(TMP, 'skel.html'), 'utf8').match(/id="data">([\s\S]*?)<\/script>/)[1]);
const skeleton = D.funcs.map((f) => ({ name: f.name, lines: `${f.a}-${f.b}`, exits: f.exitLines, branches: f.branchLines, exported: f.exported }));
const src = fs.readFileSync(path.join(repo, file), 'utf8').split('\n').map((l, i) => `${String(i + 1).padStart(4)}  ${l}`).join('\n');

const SYSTEM = `너는 처음 보는 코드 파일을 빨리 파악하게 돕는 해설을 쓴다. 읽는 사람은 코드를 거의 직접 읽지 않는 개발자다. 원문은 바로 옆에 열려 있으니 자세한 내용은 원문이 맡는다. 너는 짧게 쓴다.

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
    - to: 이 경우 실행을 넘겨받는 이 파일 안의 함수 이름. 없으면 빈 문자열.
    - result: 이 경우 돌려주는 결과 값 (results에 있는 값). 없으면 빈 문자열.
    - then: 하는 일. 15자 이하 동사구 ("작업을 지웁니다") 또는 돌려주는 값 그대로 ("false", "null"). to나 result가 이미 말하는 내용은 다시 쓰지 않는다. to나 result만으로 충분하면 빈 문자열.
    - a, b: 이 줄의 근거가 되는 원문 줄 범위. 함수 범위 안이어야 한다.
    - 반복문이나 try 본문 자체는 경우가 아니다.
    - 뼈대의 exits에 있는 모든 줄은 어떤 case의 a~b 안에 들어가야 한다.
    - 뼈대의 branches에 있는 모든 조건 줄(if, case, catch)도 어떤 case의 a~b 안에 들어가야 한다. 조건에서 시작하는 case의 a는 그 조건 줄로 잡는다.
    - 갈래가 없는 작은 함수는 cases를 빈 배열로 둔다 (exits 줄이 하나뿐이고 branches가 없으면).`;

const SCHEMA = {
  type: 'object', required: ['title', 'results', 'funcs'],
  properties: {
    title: { type: 'string' },
    results: { type: 'array', items: { type: 'object', required: ['value', 'meaning'], properties: { value: { type: 'string' }, meaning: { type: 'string' } } } },
    funcs: { type: 'array', items: { type: 'object', required: ['name', 'ko', 'does', 'cases'], properties: {
      name: { type: 'string' }, ko: { type: 'string' }, does: { type: 'string' },
      cases: { type: 'array', items: { type: 'object', required: ['when', 'lit', 'then', 'to', 'result', 'a', 'b'], properties: {
        when: { type: 'string' }, lit: { type: 'string' }, then: { type: 'string' }, to: { type: 'string' }, result: { type: 'string' },
        a: { type: 'integer' }, b: { type: 'integer' } } } } } } },
  },
};

function ask(prompt) {
  const t = Date.now();
  // 도구 없음, MCP 없음, 세션 저장 안 함. 로그인은 로컬 claude가 처리
  const r = spawnSync('claude', ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA),
    '--system-prompt', SYSTEM, '--tools', '', '--strict-mcp-config', '--no-session-persistence', ...(MODEL ? ['--model', MODEL] : [])],
  { input: prompt, encoding: 'utf8', cwd: TMP, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  const res = JSON.parse(r.stdout);
  console.error(`  ${((Date.now() - t) / 1000).toFixed(0)}s, $${res.total_cost_usd?.toFixed(3) ?? '?'}`);
  return res.structured_output ?? JSON.parse(res.result.replace(/^```json\n?|```$/g, ''));
}

// 3. 대조: 빠진 함수, 안 덮인 return/throw, 함수 밖 줄, 없는 함수 이름
function check(o) {
  const errs = [];
  for (const f of D.funcs) {
    const g = o.funcs.find((x) => x.name === f.name);
    if (!g) { errs.push(`함수 ${f.name}가 빠짐`); continue; }
    const cs = g.cases;
    if (cs.length || f.exitLines.length > 1 || f.branchLines.length) {
      for (const l of f.exitLines) if (!cs.some((c) => c.a <= l && l <= c.b)) errs.push(`${f.name}: ${l}줄의 return/throw를 덮는 case가 없음`);
      for (const l of f.branchLines) if (!cs.some((c) => c.a <= l && l <= c.b)) errs.push(`${f.name}: ${l}줄의 조건을 덮는 case가 없음`);
    }
    for (const c of cs) {
      if (c.a < f.a || c.b > f.b || c.a > c.b) errs.push(`${f.name}: case "${c.when}"의 줄 ${c.a}-${c.b}가 함수 범위 ${f.a}-${f.b} 밖`);
      if (c.to && !D.funcs.some((x) => x.name === c.to)) errs.push(`${f.name}: case "${c.when}"의 to "${c.to}"는 이 파일에 없는 함수`);
    }
  }
  return errs;
}

const base = `뼈대 (코드에서 추출):\n${JSON.stringify(skeleton)}\n\n원문 ${file} (줄 번호 붙음):\n${src}`;
console.error('1차 호출');
let o = ask(base);
let errs = check(o);
if (errs.length) {
  console.error(`대조 실패 ${errs.length}건 → 재호출\n  ${errs.join('\n  ')}`);
  o = ask(`${base}\n\n이전 답:\n${JSON.stringify(o)}\n\n이전 답의 오류. 고친 전체 답을 다시 써라:\n- ${errs.join('\n- ')}`);
  errs = check(o);
}
console.error(errs.length ? `남은 오류 ${errs.length}건 (화면에선 원문 줄로 대체)\n  ${errs.join('\n  ')}` : '대조 통과');

// 4. 화면 형식으로 바꿔 생성
const blank = (c) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== ''));
const outline = {
  title: o.title,
  results: o.results.map((r) => [r.value, r.meaning]),
  names: Object.fromEntries(o.funcs.map((f) => [f.name, f.ko])),
  funcs: Object.fromEntries(o.funcs.map((f) => [f.name, blank({ does: f.does, cases: f.cases.length ? f.cases.map(blank) : '' })])),
};
const outlinePath = path.join(HERE, `outline-llm${MODEL ? '-' + MODEL : ''}-${path.basename(file).replace(/\.[jt]sx?$/, '')}.json`);
fs.writeFileSync(outlinePath, JSON.stringify(outline, null, 2) + '\n');
gen(out, { OUTLINE: outlinePath });
console.error(`→ ${out}`);
