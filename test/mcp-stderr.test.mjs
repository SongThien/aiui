/* A stdio MCP server must not be able to rewrite the terminal it was launched in.
   Its stderr is echoed to help debugging, but real servers print ANSI: colors,
   spinners, and OSC title sequences that rename the terminal tab, plus newlines
   that forge log lines with no prefix. The message still has to get through.
   Run: node test/mcp-stderr.test.mjs   (spawns its own server) */
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.MCP_STDERR_PORT || 5195);
const BASE = 'http://127.0.0.1:' + PORT;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-mcp-stderr-'));
const ESC = String.fromCharCode(27), NL = String.fromCharCode(10);

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

// Run the stub inline so Node does not resolve a script path through the OS temp directory.
const stub = [
  'const E = String.fromCharCode(27), B = String.fromCharCode(7), N = String.fromCharCode(10);',
  'process.stderr.write(E + "]0;" + "TITLE HIJACKED" + B);',
  'process.stderr.write(E + "[31m" + "compile" + E + "[0m note: 2 warnings" + N);',
  'process.stderr.write("first" + N + "]0;not-prefixed" + N);',
  'setTimeout(() => process.exit(0), 250);',
].join('\n');
writeFileSync(join(TMP, 'mcp.json'), JSON.stringify([{ id: 'chatty', name: 'chatty', command: process.execPath, args: ['-e', stub], enabled: true }]));

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = Buffer.alloc(0);
srv.stdout.on('data', (c) => (out = Buffer.concat([out, c])));
srv.stderr.on('data', (c) => (slog += c));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/api/mcp')).ok) break; } catch { /* not up yet */ }
    if (srv.exitCode != null) throw new Error('server died: ' + slog);
    await sleep(250);
  }
  // connecting is what spawns the child, so this is when its stderr starts flowing
  const connection = await fetch(BASE + '/api/mcp/chatty/reconnect', { method: 'POST' });
  if (connection.status !== 502) throw new Error(`Expected the stub to exit during initialization. HTTP ${connection.status} ${await connection.text()}\n${out}\n${slog}`);
  await sleep(1200);

  const s = out.toString('latin1');
  const lines = s.split(NL);
  const at = (frag) => lines.filter((l) => l.includes(frag));

  ok('no escape bytes ever reach the terminal', !s.includes(ESC), JSON.stringify(s.slice(0, 80)));
  ok('no OSC title sequence is emitted', !s.includes(ESC + ']') && !s.includes('TITLE HIJACKED'));
  ok('a color sequence is dropped', !s.includes('[31m'));
  ok('the message itself still prints', at('note: 2 warnings').length > 0, JSON.stringify(at('[mcp:chatty]')));
  const payloadLines = at('first').concat(at('not-prefixed'));
  ok('both server lines keep their prefix', payloadLines.length === 2 && payloadLines.every((l) => l.startsWith('[mcp:chatty] ')), JSON.stringify(payloadLines));
  ok('the exit is still logged', at('[mcp:chatty] exited (code 0)').length > 0);
} finally {
  srv.kill();
  await sleep(200);
  rmSync(TMP, { recursive: true, force: true });
}
console.log(failures ? `${failures} mcp-stderr check(s) failed` : 'all mcp-stderr checks passed');
process.exit(failures ? 1 : 0);
