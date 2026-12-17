// 해설 패널. 뼈대(fns)는 항상, LLM 해설(view)은 있으면 그림
const vscode = acquireVsCodeApi();
const story = document.getElementById('story');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
let S = null;

window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'render') {
    S = m;
    render();
    if (m.failed && !barOpen) toggleBar(); // 실패하면 연결 상태를 바로 펼침
    else renderBar();
  }
  if (m.type === 'providers') { pv = m; renderBar(); }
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
  let h = `<button class="ai" data-act="toggle">${esc(S.ai.label)} · ${esc(S.ai.model)} <span class="caret">${barOpen ? '▴' : '▾'}</span></button>`;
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
    if (c.a < f.a || c.b > f.b || (c.to && !fns.some((g) => g.name === c.to))) return raw(c.a);
    const parts = [];
    if (c.then) parts.push(esc(c.then));
    if (c.to) parts.push(`<button class="go" data-go="${esc(c.to)}">${esc(ko(c.to) || c.to)}</button>`);
    let then = parts.join('<span class="sep">·</span>');
    if (c.result) then += (then ? '<span class="sep">·</span>' : '') + `<code>${esc(c.result)}</code>`;
    return `<div class="c" data-a="${c.a}" data-b="${c.b}"><span>${esc(c.when)}${c.lit ? ` <code>'${esc(c.lit)}'</code>` : ''}</span><span class="ar">→</span><span>${then}</span></div>`;
  }

  let h = `<p class="path">${esc(file)}</p>`;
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
      <div class="fh" data-a="${f.a}" data-b="${f.b}">${ko(f.name) ? `<span class="kname">${esc(ko(f.name))}</span>` : ''}<span class="fname">${esc(shown(f.name))}</span>${f.exported ? '<span class="ext">밖에서 부름</span>' : ''}</div>
      ${o.does ? `<p class="does">${esc(o.does)}</p>` : ''}
      ${rows.length ? `<div class="cases">${rows.join('')}</div>` : ''}</section>`;
  }
  story.innerHTML = h;
}

function pick(row) {
  story.querySelectorAll('.on').forEach((x) => x.classList.remove('on'));
  row.classList.add('on');
}

story.addEventListener('click', (e) => {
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
