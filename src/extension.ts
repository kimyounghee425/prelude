import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { claude } from './core/claude';
import { explain, PROMPT_VERSION, type View } from './core/outline';
import { skeleton, supported } from './core/skeleton';

let panel: vscode.WebviewPanel | undefined;
let doc: vscode.TextDocument | undefined;
let last: unknown; // 웹뷰가 준비되기 전에 보낸 화면을 다시 보내려고 보관
let hl: vscode.TextEditorDecorationType;
let cacheDir = '';
let timer: NodeJS.Timeout | undefined;
const pending = new Map<string, Promise<View>>(); // 같은 파일을 두 번 부르지 않게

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
    vscode.window.onDidChangeActiveTextEditor((e) => { if (panel && e && supported(e.document.fileName)) show(e.document, 1500); }),
    vscode.workspace.onDidSaveTextDocument((d) => { if (panel && d === doc) show(d); }),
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

const model = () => vscode.workspace.getConfiguration('codeLayer').get<string>('model') || 'sonnet';
const keyOf = (text: string) => crypto.createHash('sha256').update(`${PROMPT_VERSION}\0${model()}\0${text}`).digest('hex');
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
}

async function generate(d: vscode.TextDocument, text: string, key: string) {
  try {
    let p = pending.get(key);
    if (!p) {
      p = run(d, text).finally(() => pending.delete(key));
      pending.set(key, p);
    }
    const view = await p;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile(key), JSON.stringify(view));
    if (doc === d && d.getText() === text) post(d, text, view, null);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const msg = err.code === 'ENOENT'
      ? 'claude 명령을 찾지 못했습니다. Claude Code를 설치하고 로그인하거나, 설정 codeLayer.claudePath에 경로를 넣으세요.'
      : `해설을 만들지 못했습니다: ${String(err.message).slice(0, 300)}`;
    if (doc === d) post(d, text, null, msg);
  }
}

async function run(d: vscode.TextDocument, text: string) {
  const ask = claude(model(), await claudeBin());
  const { view } = await explain(vscode.workspace.asRelativePath(d.uri), text, skeleton(text, d.fileName), ask);
  return view;
}

// Dock에서 연 VS Code는 셸 PATH를 못 받을 수 있어 로그인 셸로 claude 위치를 찾음
let binOnce: Promise<string> | undefined;
function claudeBin() {
  const set = vscode.workspace.getConfiguration('codeLayer').get<string>('claudePath');
  if (set) return Promise.resolve(set);
  // PATH가 .zshrc에만 있는 경우가 많아 대화형(-i)으로 띄움. 못 찾으면 기본 설치 위치
  const fallback = path.join(process.env.HOME ?? '', '.local/bin/claude');
  return (binOnce ??= new Promise((resolve) =>
    execFile(process.env.SHELL || '/bin/zsh', ['-ilc', 'command -v claude'], { timeout: 5000 }, (_e, out) => {
      const found = String(out ?? '').trim().split('\n').pop()?.trim();
      resolve(found?.startsWith('/') ? found : fs.existsSync(fallback) ? fallback : 'claude');
    })));
}

function post(d: vscode.TextDocument, text: string, view: View | null, status: string | null) {
  last = {
    type: 'render',
    file: vscode.workspace.asRelativePath(d.uri),
    lines: text.split('\n'),
    fns: skeleton(text, d.fileName),
    view,
    status,
  };
  if (!panel) return;
  panel.title = `해설 · ${d.uri.path.split('/').pop()}`;
  panel.webview.postMessage(last);
}

async function onMessage(m: { type: string; a?: number; b?: number }) {
  if (m.type === 'ready' && last) return panel?.webview.postMessage(last);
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
</head><body><main id="story"><p class="empty">파일을 여는 중…</p></main>
<script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
}

export function deactivate() {}
