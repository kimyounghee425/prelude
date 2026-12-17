// 해설 패널. 뼈대(fns)는 항상, LLM 해설(view)은 있으면 그림
const vscode = acquireVsCodeApi();
const story = document.getElementById('story');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
let S = null;
let links = null; // import 하는 곳·테스트 (늦게 도착)
let openRefs = null; // 펼친 import 하는 곳 목록의 함수 이름

window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'render') {
    if (S?.file !== m.file) { links = null; openRefs = null; }
    S = m;
    render();
    if (m.failed && !barOpen) toggleBar(); // 실패하면 연결 상태를 바로 펼침
    else renderBar();
  }
  if (m.type === 'providers') { pv = m; renderBar(); }
  if (m.type === 'links') { links = m; if (S) render(); }
  if (m.type === 'cursor') mark(m.line);
});
vscode.postMessage({ type: 'ready' });

// 연결 막대: 평소엔 "Claude Code · sonnet" 한 줄, 누르면 AI별 상태와 로그인
const bar = document.getElementById('bar');
let barOpen = false;
let pv = null;
const ST = { ok: '로그인됨', login: '로그인 필요', missing: '설치 안 됨' };

function toggleBar() {
  barOpen = !barOpen;
  if (barOpen) { pv = null; vscode.postMessage({ type: 'providers' }); }
  renderBar();
}

function renderBar() {
  if (!S?.ai) return;
  let h = S.back ? `<button class="back" data-act="back">← ${esc(S.back)}</button>` : '';
  h += `<button class="ai" data-act="toggle">${esc(S.ai.label)} · ${esc(S.ai.model)} <span class="caret">${barOpen ? '▴' : '▾'}</span></button>`;
  if (barOpen) {
    h += !pv ? '<p class="pv-wait">연결 확인 중…</p>' : `<ul class="pv">${pv.items.map((p) => {
      const cur = p.id === pv.current;
      const act = p.status === 'login' ? `<button class="btn" data-act="login" data-id="${p.id}">로그인</button>`
        : p.status === 'missing' ? `<button class="btn" data-act="install" data-id="${p.id}">설치 안내</button>`
        : cur ? '<span class="tag">사용 중</span>' : `<button class="btn" data-act="use" data-id="${p.id}">사용</button>`;
      return `<li class="${cur ? 'cur' : ''}"><span class="dot ${p.status}"></span><b>${esc(p.label)}</b><span class="m">${esc(p.model)}</span><span class="st">${ST[p.status]}</span>${act}</li>`;
    }).join('')}</ul>`;
  }
  bar.innerHTML = h;
}

bar.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  if (b.dataset.act === 'toggle') return toggleBar();
  if (b.dataset.act === 'back') return vscode.postMessage({ type: 'back' });
  vscode.postMessage({ type: b.dataset.act, id: b.dataset.id });
  if (b.dataset.act === 'use') { barOpen = false; renderBar(); }
});

function render() {
  const { fns, view: V, lines, file } = S;
  const ko = (n) => V?.names?.[n];
  const shown = (n) => n.replace(/:\d+$/, ''); // useEffect:60 → useEffect
  const raw = (l) => `<div class="c raw" data-a="${l}" data-b="${l}">${esc(lines[l - 1].trim())}</div>`;

  function caseRow(c, f) {
    // 대조에 어긋난 줄은 문장 대신 원문 줄
    if (c.a < f.a || c.b > f.b) return raw(c.a);
    const parts = [];
    if (c.then) parts.push(esc(c.then));
    if (c.to) parts.push(fns.some((g) => g.name === c.to)
      ? `<button class="go" data-go="${esc(c.to)}">${esc(ko(c.to) || c.to)}</button>`
      : `<button class="go far" data-far="${esc(c.to)}" data-a="${c.a}" data-b="${c.b}" title="다른 파일로 이동">${esc(c.to)} ↗</button>`);
    let then = parts.join('<span class="sep">·</span>');
    if (c.result) then += (then ? '<span class="sep">·</span>' : '') + `<code>${esc(c.result)}</code>`;
    return `<div class="c" data-a="${c.a}" data-b="${c.b}"><span>${esc(c.when)}${c.lit ? ` <code>'${esc(c.lit)}'</code>` : ''}</span><span class="ar">→</span><span>${then}</span></div>`;
  }

  const t = links?.tests;
  // 갈 파일을 미리 보여 줌. __tests__ 폴더면 폴더까지
  const tname = t && t.path.split(/[\\/]/).slice(-2).filter((x, i) => i === 1 || x === '__tests__').join('/');
  let h = `<p class="path">${esc(file)}${t ? ` <button class="link" data-open="${esc(t.path)}" data-line="1">테스트 ${t.count}개 · ${esc(tname)} →</button>` : ''}</p>`;
  if (V) h += `<h1>${esc(V.title)}</h1>${V.results.length ? `<p class="results">${V.results.map(([v, t]) => `<span><code>${esc(v)}</code> ${esc(t)}</span>`).join('')}</p>` : ''}`;
  if (S.status) h += `<p class="status ${V ? '' : 'wait'}">${esc(S.status)}</p>`;
  if (!fns.length) h += `<p class="empty">함수가 없습니다.</p>`;

  for (const f of fns) {
    const o = V?.funcs?.[f.name] || {};
    const marks = [...new Set([...f.exits, ...f.branches])].sort((x, y) => x - y);
    let rows;
    if (V) {
      const cs = o.cases || [];
      const uncovered = cs.length || marks.length > 1 ? marks.filter((l) => !cs.some((c) => c.a <= l && l <= c.b)) : [];
      rows = cs.map((c) => caseRow(c, f)).concat(uncovered.map(raw));
    } else rows = marks.length > 1 || f.branches.length ? marks.map(raw) : [];
    h += `<section class="f ${rows.length || o.does ? '' : 'small'}" id="f-${esc(f.name)}">
      <div class="fh" data-a="${f.a}" data-b="${f.b}">${ko(f.name) ? `<span class="kname">${esc(ko(f.name))}</span>` : ''}<span class="fname">${esc(shown(f.name))}</span>${refsTag(f)}</div>${refList(f)}
      ${o.does ? `<p class="does">${esc(o.does)}</p>` : ''}
      ${rows.length ? `<div class="cases">${rows.join('')}</div>` : ''}</section>`;
  }
  story.innerHTML = h;
}

function refsTag(f) {
  if (!f.exported) return '';
  const r = links?.refs?.[f.name];
  if (!r) return '<span class="ext dim">import 하는 곳…</span>';
  if (!r.length) return '<span class="ext dim">import 하는 곳 없음</span>';
  return `<button class="ext" data-refs="${esc(f.name)}">import 하는 곳 ${r.length} ${openRefs === f.name ? '▴' : '▾'}</button>`;
}

function refList(f) {
  const r = links?.refs?.[f.name];
  if (openRefs !== f.name || !r?.length) return '';
  return `<ul class="reflist">${r.map((x) => `<li><button data-open="${esc(x.path)}" data-line="${x.line}"><span class="rp">${esc(x.rel)}:${x.line}</span><span class="rt">${esc(x.text)}</span></button></li>`).join('')}</ul>`;
}

function pick(row) {
  story.querySelectorAll('.on').forEach((x) => x.classList.remove('on'));
  row.classList.add('on');
}

story.addEventListener('click', (e) => {
  const open = e.target.closest('[data-open]');
  if (open) return vscode.postMessage({ type: 'open', path: open.dataset.open, line: +open.dataset.line });
  const far = e.target.closest('[data-far]');
  if (far) return vscode.postMessage({ type: 'goto', name: far.dataset.far, a: +far.dataset.a, b: +far.dataset.b });
  const rf = e.target.closest('[data-refs]');
  if (rf) {
    openRefs = openRefs === rf.dataset.refs ? null : rf.dataset.refs;
    return render();
  }
  const go = e.target.closest('[data-go]');
  const row = go ? document.getElementById(`f-${go.dataset.go}`)?.querySelector('.fh') : e.target.closest('.c, .fh');
  if (!row) return;
  if (go) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  pick(row);
  vscode.postMessage({ type: 'reveal', a: +row.dataset.a, b: +row.dataset.b });
});

// 에디터 커서 줄 → 그 줄을 품은 가장 좁은 해설 줄
function mark(n) {
  const row = [...story.querySelectorAll('.c, .fh')].filter((r) => +r.dataset.a <= n && n <= +r.dataset.b)
    .sort((x, y) => (x.dataset.b - x.dataset.a) - (y.dataset.b - y.dataset.a))[0];
  if (!row) return;
  pick(row);
  row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
