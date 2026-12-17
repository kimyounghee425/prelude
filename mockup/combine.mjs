// 파일별 화면 여러 개를 한 HTML로 묶음 (왼쪽 파일 목록 + 오른쪽 화면)
// node combine.mjs <out.html> <page.html>...
import fs from 'node:fs';
import path from 'node:path';

const [out, ...pages] = process.argv.slice(2);
const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const files = pages.map((p) => {
  const html = fs.readFileSync(p, 'utf8');
  const d = JSON.parse(html.match(/id="data">([\s\S]*?)<\/script>/)[1]);
  return { file: d.file, html };
});
// ponytail: 파일마다 iframe srcdoc. 파일 하나짜리 화면을 그대로 재사용
fs.writeFileSync(out, `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>code-layer 목업</title>
<style>
  html, body { margin: 0; height: 100%; background: #1e1e1e; color: #d4d4d4; font: 13px/1.5 -apple-system, "Apple SD Gothic Neo", sans-serif; }
  body { display: grid; grid-template-columns: 240px 1fr; }
  nav { background: #181818; border-right: 1px solid #2f2f2f; padding: 10px 0; overflow: auto; }
  nav h2 { margin: 0 14px 8px; font: 600 11px/1.4 inherit; color: #8a8a8a; }
  nav button { display: block; width: 100%; text-align: left; background: none; border: 0; color: #c8c8c8; padding: 5px 14px; cursor: pointer; font: 12.5px ui-monospace, Menlo, monospace; }
  nav button small { display: block; color: #6a6a6a; font: 11px -apple-system, sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  nav button:hover { background: #262626; }
  nav button.on { background: #37373d; color: #fff; }
  iframe { width: 100%; height: 100%; border: 0; display: none; }
  iframe.on { display: block; }
</style></head><body>
<nav><h2>파일</h2>${files.map((f, i) => `<button data-i="${i}" class="${i ? '' : 'on'}">${path.basename(f.file)}<small>${path.dirname(f.file).replace(/^apps\/mobile\/src\//, '')}</small></button>`).join('')}</nav>
<main>${files.map((f, i) => `<iframe class="${i ? '' : 'on'}" srcdoc="${attr(f.html)}"></iframe>`).join('')}</main>
<script>
const bs = document.querySelectorAll('nav button'), fs = document.querySelectorAll('iframe');
bs.forEach((b) => b.onclick = () => { bs.forEach((x, i) => { x.classList.toggle('on', x === b); fs[i].classList.toggle('on', x === b); }); });
</script></body></html>
`);
console.error(`${files.length} files → ${out}`);
