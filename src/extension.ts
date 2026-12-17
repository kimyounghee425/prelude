import * as vscode from 'vscode';
import { skeleton, supported } from './core/skeleton';
import type { View } from './core/outline';

let panel: vscode.WebviewPanel | undefined;
let doc: vscode.TextDocument | undefined;
let last: unknown; // 웹뷰가 준비되기 전에 보낸 화면을 다시 보내려고 보관
let hl: vscode.TextEditorDecorationType;

export function activate(ctx: vscode.ExtensionContext) {
  hl = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
  });
  ctx.subscriptions.push(
    hl,
    vscode.commands.registerCommand('codeLayer.open', () => open(ctx)),
    // 다른 파일로 가면 패널도 따라감
    vscode.window.onDidChangeActiveTextEditor((e) => { if (panel && e && supported(e.document.fileName)) show(e.document); }),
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

function show(d: vscode.TextDocument, view: View | null = null) {
  doc = d;
  const text = d.getText();
  last = {
    type: 'render',
    file: vscode.workspace.asRelativePath(d.uri),
    lines: text.split('\n'),
    fns: skeleton(text, d.fileName),
    view,
  };
  panel!.title = `해설 · ${d.uri.path.split('/').pop()}`;
  panel!.webview.postMessage(last);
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
  const nonce = Math.random().toString(36).slice(2);
  const uri = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('panel.css')}">
</head><body><main id="story"><p class="empty">파일을 여는 중…</p></main>
<script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
}

export function deactivate() {}
