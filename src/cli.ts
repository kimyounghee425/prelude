// 익스텐션 없이 core 시험용
//   node out/cli.js <file>                    뼈대만
//   node out/cli.js <file> --llm [--model sonnet]  해설까지
import fs from 'node:fs';
import { claude } from './core/claude';
import { explain } from './core/outline';
import { skeleton } from './core/skeleton';

const [file, ...rest] = process.argv.slice(2);
if (!file) { console.error('사용법: node out/cli.js <file> [--llm] [--model sonnet]'); process.exit(1); }
const text = fs.readFileSync(file, 'utf8');
const fns = skeleton(text, file);
if (!rest.includes('--llm')) {
  for (const f of fns) console.log(`${f.name.padEnd(32)} ${f.a}-${f.b}  exits ${f.exits.join(',')}  br ${f.branches.join(',')}${f.exported ? '  export' : ''}`);
} else {
  const model = rest[rest.indexOf('--model') + 1];
  const t = Date.now();
  explain(file, text, fns, claude(rest.includes('--model') ? model : undefined)).then(({ view, errors }) => {
    console.log(JSON.stringify(view, null, 2));
    console.error(`${((Date.now() - t) / 1000).toFixed(0)}s, ${errors.length ? `남은 오류 ${errors.length}건\n  ${errors.join('\n  ')}` : '대조 통과'}`);
  });
}
