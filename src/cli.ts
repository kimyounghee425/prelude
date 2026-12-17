// 익스텐션 없이 core 시험용
//   node out/cli.js <file>                                       뼈대만
//   node out/cli.js <file> --llm [--provider codex] [--model gpt-6-luna]  해설까지
import fs from 'node:fs';
import { explain } from './core/outline';
import { findBin, PROVIDERS, type ProviderId } from './core/providers';
import { skeleton } from './core/skeleton';

const [file, ...rest] = process.argv.slice(2);
const opt = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
if (!file) { console.error('사용법: node out/cli.js <file> [--llm] [--provider claude|codex] [--model ...]'); process.exit(1); }
const text = fs.readFileSync(file, 'utf8');
const fns = skeleton(text, file);
if (!rest.includes('--llm')) {
  for (const f of fns) console.log(`${f.name.padEnd(32)} ${f.a}-${f.b}  exits ${f.exits.join(',')}  br ${f.branches.join(',')}${f.exported ? '  export' : ''}`);
} else {
  const pv = PROVIDERS[(opt('--provider') ?? 'claude') as ProviderId];
  const t = Date.now();
  findBin(pv.id).then((bin) => explain(file, text, fns, pv.ask(bin, opt('--model') ?? pv.defaultModel))).then(({ view, errors }) => {
    console.log(JSON.stringify(view, null, 2));
    console.error(`${((Date.now() - t) / 1000).toFixed(0)}s, ${errors.length ? `남은 오류 ${errors.length}건\n  ${errors.join('\n  ')}` : '대조 통과'}`);
  });
}
