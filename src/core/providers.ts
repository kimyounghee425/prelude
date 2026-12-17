// AI 연결부. 나머지 코드는 Ask(프롬프트 → JSON)만 앎. 로그인·과금은 각 CLI가 처리
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA, SYSTEM, type Ask } from './outline';

export type ProviderId = 'claude' | 'codex';
export type Status = 'ok' | 'login' | 'missing';

export interface Provider {
  id: ProviderId;
  label: string;
  defaultModel: string;
  loginArgs: string[];
  status(bin: string): Promise<Status>;
  ask(bin: string, model: string): Ask;
}

function run(bin: string, args: string[], input: string, cwd = os.tmpdir()): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error((err || out).trim().slice(-500) || `종료 코드 ${code}`))));
    p.stdin.end(input);
  });
}

const exec = (bin: string, args: string[]) => new Promise<{ ok: boolean; out: string }>((resolve) =>
  execFile(bin, args, { timeout: 15000 }, (e, out, err) => resolve({ ok: !e, out: `${out ?? ''}${err ?? ''}` })));

// OpenAI의 JSON 강제는 모든 객체에 additionalProperties:false가 있어야 함
const strict = (s: any): any => Array.isArray(s) ? s : s && typeof s === 'object'
  ? Object.fromEntries([...Object.entries(s).map(([k, v]) => [k, strict(v)]), ...(s.type === 'object' ? [['additionalProperties', false]] : [])])
  : s;

export const PROVIDERS: Record<ProviderId, Provider> = {
  claude: {
    id: 'claude', label: 'Claude Code', defaultModel: 'sonnet', loginArgs: ['auth', 'login'],
    async status(bin) {
      const r = await exec(bin, ['auth', 'status']);
      if (!r.ok && !r.out) return 'missing';
      try { return JSON.parse(r.out).loggedIn ? 'ok' : 'login'; } catch { return 'login'; }
    },
    // 기본 지침·설정·도구 끔. --bare는 구독 로그인을 안 읽으니 쓰지 않음
    ask: (bin, model) => async (prompt) => {
      const out = await run(bin, ['-p', '--model', model, '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA),
        '--system-prompt', SYSTEM, '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'], prompt);
      const r = JSON.parse(out);
      return r.structured_output ?? JSON.parse(String(r.result).replace(/^```json\n?|```$/g, ''));
    },
  },
  codex: {
    id: 'codex', label: 'Codex', defaultModel: 'gpt-6-luna', loginArgs: ['login'],
    async status(bin) {
      const r = await exec(bin, ['login', 'status']);
      if (!r.ok && !r.out) return 'missing';
      return /logged in/i.test(r.out) && !/not logged in/i.test(r.out) ? 'ok' : 'login';
    },
    // ponytail: Codex 자체 에이전트 지침·도구는 그대로 둠 (끄는 설정이 복잡). 사용자 설정·AGENTS.md·안내 블록만 끔
    ask: (bin, model) => async (prompt) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-layer-'));
      try {
        fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify(strict(SCHEMA)));
        await run(bin, ['exec', '-m', model, '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
          '--ignore-user-config', '--ignore-rules', '-c', 'project_doc_max_bytes=0', '-c', 'web_search=disabled',
          '-c', 'include_permissions_instructions=false', '-c', 'include_apps_instructions=false',
          '-c', 'include_environment_context=false', '-C', dir, '--output-schema', 'schema.json', '-o', 'out.json', '-'],
        `${SYSTEM}\n\n${prompt}`, dir);
        return JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  },
};

// Dock에서 연 VS Code는 셸 PATH를 못 받음. 대화형 셸로 찾고, 못 찾으면 흔한 설치 위치
const found = new Map<string, Promise<string>>();
export function findBin(name: string): Promise<string> {
  if (!found.has(name)) found.set(name, new Promise((resolve) =>
    execFile(process.env.SHELL || '/bin/zsh', ['-ilc', `command -v ${name}`], { timeout: 5000 }, (_e, out) => {
      const p = String(out ?? '').trim().split('\n').pop()?.trim();
      const local = path.join(os.homedir(), '.local/bin', name);
      resolve(p?.startsWith('/') ? p : fs.existsSync(local) ? local : name);
    })));
  return found.get(name)!;
}
