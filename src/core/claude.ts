// 로컬 claude CLI 호출. 로그인·과금은 CLI가 처리. --bare는 구독 로그인을 안 읽으니 쓰지 않음
import { spawn } from 'node:child_process';
import os from 'node:os';
import { SCHEMA, SYSTEM, type Ask } from './outline';

export function claude(model?: string, bin = 'claude'): Ask {
  return (prompt) => new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA), '--system-prompt', SYSTEM,
      '--tools', '', '--strict-mcp-config', '--no-session-persistence', ...(model ? ['--model', model] : [])];
    // 사용자 레포의 CLAUDE.md를 안 읽게 임시 폴더에서 실행
    const p = spawn(bin, args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(err || out || `claude 종료 코드 ${code}`));
      try {
        const r = JSON.parse(out);
        resolve(r.structured_output ?? JSON.parse(String(r.result).replace(/^```json\n?|```$/g, '')));
      } catch (e) { reject(e); }
    });
    p.stdin.end(prompt);
  });
}
