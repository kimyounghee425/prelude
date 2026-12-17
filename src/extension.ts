import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { explain, PROMPT_VERSION, type View } from './core/outline';
import { findBin, PROVIDERS, type ProviderId } from './core/providers';
import { skeleton, supported } from './core/skeleton';

let panel: vscode.WebviewPanel | undefined;
let doc: vscode.TextDocument | undefined;
let last: unknown; // 웹뷰가 준비되기 전에 보낸 화면을 다시 보내려고 보관
let hl: vscode.TextEditorDecorationType;
let cacheDir = '';
let timer: NodeJS.Timeout | undefined;
const pending = new Map<string, Promise<View>>(); // 같은 파일을 두 번 부르지 않게
let links: unknown; // import 하는 곳·테스트 (늦게 도착)
const history: { uri: vscode.Uri; line: number }[] = []; // 돌아가기
let nextDelay: number | undefined; // 직접 눌러서 간 파일은 기다리지 않고 바로 만듦

const cfg = () => vscode.workspace.getConfiguration('codeLayer');
const providerId = () => (cfg().get<string>('provider') === 'codex' ? 'codex' : 'claude') as ProviderId;
const modelOf = (id: ProviderId) => cfg().get<string>(`${id}Model`) || PROVIDERS[id].defaultModel;
const ai = () => ({ id: providerId(), label: PROVIDERS[providerId()].label, model: modelOf(providerId()) });

export function activate(ctx: vscode.ExtensionContext) {
  cacheDir = path.join(ctx.globalStorageUri.fsPath, 'cache');
  // 패널의 선택 줄과 같은 색. 왼쪽 막대 + 스크롤바 표시
  hl = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(0, 122, 204, 0.22)',
    borderColor: new vscode.ThemeColor('focusBorder'),
    borderStyle: 'solid',
    borderWidth: '0 0 0 3px',
    overviewRulerColor: new vscode.ThemeColor('focusBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  ctx.subscriptions.push(
    hl,
    vscode.commands.registerCommand('codeLayer.open', () => open(ctx)),
    // 다른 파일로 가면 패널도 따라감. 탭을 훑고 지나갈 땐 부르지 않게 잠깐 기다림
    vscode.window.onDidChangeActiveTextEditor((e) => {
      if (!panel || !e || !supported(e.document.fileName)) return;
      show(e.document, nextDelay ?? 1500);
      nextDelay = undefined;
    }),
    vscode.workspace.onDidSaveTextDocument((d) => { if (panel && d === doc) show(d); }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (panel && doc && e.affectsConfiguration('codeLayer')) show(doc); }),
    // 에디터 커서 → 패널의 해당 줄 강조
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!panel || e.textEditor.document !== doc) return;
      e.textEditor.setDecorations(hl, []);
      panel.webview.postMessage({ type: 'cursor', line: e.selections[0].active.line + 1 });
    }),
  );
}

function open(ctx: vscode.ExtensionContext) {
  const ed = vscode.window.activeTextEditor;
  if (!ed || !supported(ed.document.fileName)) {
    vscode.window.showInformationMessage('JS/TS 파일을 연 상태에서 실행하세요.');
    return;
  }
  if (panel) panel.reveal(vscode.ViewColumn.Beside, true);
  else {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    panel = vscode.window.createWebviewPanel('codeLayer', '해설', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    panel.webview.html = html(panel.webview, media);
    panel.onDidDispose(() => { panel = undefined; doc = undefined; });
    panel.webview.onDidReceiveMessage(onMessage);
  }
  show(ed.document);
}

// 캐시 키: 파일 내용 + 프롬프트 버전 + 어느 AI·모델로 만들었는지
const keyOf = (text: string) => {
  const a = ai();
  return crypto.createHash('sha256').update(`${PROMPT_VERSION}\0${a.id}\0${a.model}\0${text}`).digest('hex');
};
const cacheFile = (key: string) => path.join(cacheDir, `${key}.json`);

function show(d: vscode.TextDocument, delay = 0) {
  doc = d;
  const text = d.getText();
  const key = keyOf(text);
  let cached: View | null = null;
  try { cached = JSON.parse(fs.readFileSync(cacheFile(key), 'utf8')); } catch { /* 없음 */ }
  post(d, text, cached, cached ? null : '해설 만드는 중…');
  clearTimeout(timer);
  if (!cached) timer = setTimeout(() => generate(d, text, key), delay);
  links = undefined;
  findLinks(d).then((l) => { if (doc === d) { links = l; panel?.webview.postMessage(l); } }, () => {});
}

const isTest = (f: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) || /[\\/]__tests__[\\/]/.test(f);

// import 하는 곳: 밖으로 내보낸 함수마다 참조 찾기. 같은 파일·테스트는 빼고,
// 다시 내보내기·import 줄만 있는 파일은 실제로 쓰는 파일이 하나도 없을 때만 보여 줌. 라우터별 규칙은 없음
async function findLinks(d: vscode.TextDocument) {
  const refs: Record<string, { path: string; rel: string; line: number; text: string }[]> = {};
  for (const f of skeleton(d.getText(), d.fileName).filter((f) => f.exported && f.at)) {
    const locs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', d.uri, new vscode.Position(...f.at!)) ?? [];
    const use = new Map<string, { path: string; rel: string; line: number; text: string }>();
    const reexport = new Map<string, { path: string; rel: string; line: number; text: string }>();
    for (const l of locs) {
      if (l.uri.toString() === d.uri.toString() || isTest(l.uri.fsPath)) continue;
      const text = (await vscode.workspace.openTextDocument(l.uri)).lineAt(l.range.start.line).text.trim();
      const item = { path: l.uri.fsPath, rel: vscode.workspace.asRelativePath(l.uri), line: l.range.start.line + 1, text };
      if (/^export\s*(\*|\{[^}]*\})\s*from\b/.test(text)) { if (!reexport.has(item.path)) reexport.set(item.path, item); }
      else if (!/^import\b/.test(text) && !use.has(item.path)) use.set(item.path, item);
    }
    refs[f.name] = [...(use.size ? use : reexport).values()];
  }
  // 테스트: 옆에 있는 X.test.tsx 같은 파일만 링크로
  const base = d.fileName.replace(/\.[cm]?[jt]sx?$/, '');
  const name = path.basename(base);
  const cands = ['test', 'spec'].flatMap((k) => ['ts', 'tsx', 'js', 'jsx'].flatMap((x) =>
    [`${base}.${k}.${x}`, path.join(path.dirname(base), '__tests__', `${name}.${k}.${x}`)]));
  const t = cands.find((c) => fs.existsSync(c));
  const tests = t ? { path: t, rel: vscode.workspace.asRelativePath(t), count: (fs.readFileSync(t, 'utf8').match(/^\s*(it|test)(\.\w+)?\(/gm) ?? []).length } : null;
  return { type: 'links', refs, tests };
}

// 다른 파일로 이동: 지금 위치를 돌아가기에 쌓고, 열린 파일은 바로 해설을 만듦
async function navigate(uri: vscode.Uri, line: number, push = true) {
  if (push && doc) {
    const ed = vscode.window.visibleTextEditors.find((e) => e.document === doc);
    history.push({ uri: doc.uri, line: ed?.selection.active.line ?? 0 });
  }
  const column = vscode.window.visibleTextEditors.find((e) => e.document === doc)?.viewColumn ?? vscode.ViewColumn.One;
  nextDelay = 0;
  const ed = await vscode.window.showTextDocument(uri, { viewColumn: column, preserveFocus: true });
  const pos = new vscode.Position(line, 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  if (doc !== ed.document) show(ed.document, 0);
  nextDelay = undefined;
}

// 다른 파일 함수로: 해설 줄(a~b) 안에서 그 글자를 찾아 정의로 이동
async function gotoDefinition(name: string, a: number, b: number) {
  if (!doc) return;
  const last = name.split('.').pop()!;
  for (let i = a - 1; i < b; i++) {
    const t = doc.lineAt(i).text;
    const at = t.indexOf(name);
    if (at < 0) continue;
    const pos = new vscode.Position(i, at + name.length - last.length);
    const defs = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', doc.uri, pos) ?? [];
    const d = defs[0];
    if (!d) break;
    const [uri, range] = 'targetUri' in d ? [d.targetUri, d.targetSelectionRange ?? d.targetRange] : [d.uri, d.range];
    if (/[\\/]node_modules[\\/]/.test(uri.fsPath)) return vscode.window.showInformationMessage(`${name}은 라이브러리 함수입니다.`);
    return navigate(uri, range.start.line);
  }
  vscode.window.showInformationMessage(`${name}의 정의를 찾지 못했습니다.`);
}

async function generate(d: vscode.TextDocument, text: string, key: string) {
  const { id, model, label } = ai();
  try {
    let p = pending.get(key);
    if (!p) {
      p = findBin(id)
        .then((bin) => explain(vscode.workspace.asRelativePath(d.uri), text, skeleton(text, d.fileName), PROVIDERS[id].ask(bin, model)))
        .then((r) => r.view)
        .finally(() => pending.delete(key));
      pending.set(key, p);
    }
    const view = await p;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile(key), JSON.stringify(view));
    if (doc === d && d.getText() === text) post(d, text, view, null);
  } catch (e) {
    // 실패하면 연결 상태부터 확인해서 할 일을 알려 줌
    const st = await PROVIDERS[id].status(await findBin(id));
    const msg = st === 'missing' ? `${label}가 설치돼 있지 않습니다. 위의 연결에서 설치하거나 다른 AI를 고르세요.`
      : st === 'login' ? `${label} 로그인이 필요합니다. 위의 연결에서 로그인하세요.`
      : `해설을 만들지 못했습니다: ${String((e as Error).message).slice(0, 300)}`;
    if (doc === d) post(d, text, null, msg, true);
  }
}

function post(d: vscode.TextDocument, text: string, view: View | null, status: string | null, failed = false) {
  last = {
    type: 'render',
    file: vscode.workspace.asRelativePath(d.uri),
    lines: text.split('\n'),
    fns: skeleton(text, d.fileName),
    view, status, failed, ai: ai(),
    back: history.length ? path.basename(history[history.length - 1].uri.fsPath) : null,
  };
  if (!panel) return;
  panel.title = `해설 · ${d.uri.path.split('/').pop()}`;
  panel.webview.postMessage(last);
}

async function providers() {
  const items = await Promise.all((Object.keys(PROVIDERS) as ProviderId[]).map(async (id) =>
    ({ id, label: PROVIDERS[id].label, model: modelOf(id), status: await PROVIDERS[id].status(await findBin(id)) })));
  panel?.webview.postMessage({ type: 'providers', items, current: providerId() });
}

const INSTALL: Record<ProviderId, string> = {
  claude: 'https://docs.anthropic.com/en/docs/claude-code/overview',
  codex: 'https://github.com/openai/codex',
};

async function onMessage(m: { type: string; a?: number; b?: number; id?: ProviderId; path?: string; line?: number; name?: string }) {
  if (m.type === 'ready' && last) { panel?.webview.postMessage(last); if (links) panel?.webview.postMessage(links); return; }
  if (m.type === 'open' && m.path) return navigate(vscode.Uri.file(m.path), (m.line ?? 1) - 1);
  if (m.type === 'goto' && m.name) return gotoDefinition(m.name, m.a!, m.b!);
  if (m.type === 'back') { const h = history.pop(); if (h) return navigate(h.uri, h.line, false); return; }
  if (m.type === 'providers') return providers();
  if (m.type === 'use' && m.id) return cfg().update('provider', m.id, vscode.ConfigurationTarget.Global);
  if (m.type === 'install' && m.id) return vscode.env.openExternal(vscode.Uri.parse(INSTALL[m.id]));
  if (m.type === 'login' && m.id) {
    // 로그인은 각 CLI에 맡김. 터미널이 닫히면(로그인 끝) 상태를 다시 확인
    const pv = PROVIDERS[m.id];
    const term = vscode.window.createTerminal({ name: `${pv.label} 로그인`, shellPath: await findBin(m.id), shellArgs: pv.loginArgs });
    term.show();
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t !== term) return;
      sub.dispose();
      providers();
      if (doc) show(doc);
    });
    return;
  }
  if (m.type !== 'reveal' || !doc) return;
  // 패널 → 에디터: 그 줄로 이동하고 강조. 포커스는 패널에 둠
  const ed = vscode.window.visibleTextEditors.find((e) => e.document === doc)
    ?? await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: true });
  const range = new vscode.Range(m.a! - 1, 0, m.b! - 1, 0);
  ed.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  ed.setDecorations(hl, [range]);
}

function html(webview: vscode.Webview, media: vscode.Uri) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const uri = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('panel.css')}">
</head><body><header id="bar"></header><main id="story"><p class="empty">파일을 여는 중…</p></main>
<script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
}

export function deactivate() {}
