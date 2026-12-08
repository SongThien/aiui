/* Regenerate must fire exactly one model request per click — even two clicks
   in quick succession. The rewind → run handoff awaits the canvas revert while
   `busy` is still false; without a guard, the second click in that gap starts a
   whole second turn (the request storm + old-model LRU thrash a llama.cpp
   server logs when Regenerate is double-fired).
   Run: node test/regen.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5181;
const MOCK = 5199;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-regen-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

let mlog = '', slog = '';
const mock = spawn(process.execPath, ['test/mock-provider.js'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: ['ignore', 'pipe', 'pipe'] });
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
mock.stdout.on('data', (c) => (mlog += c)); mock.stderr.on('data', (c) => (mlog += c));
srv.stdout.on('data', (c) => (slog += c)); srv.stderr.on('data', (c) => (slog += c));

const waitUp = async (url, proc, what, log) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (proc.exitCode != null) throw new Error(`${what} died:\n${log()}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} never came up:\n${log()}`);
};

const browser = await chromium.launch();
try {
  // the mock provider is configured server-side before the page loads
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [] }] }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  const completions = [];
  page.on('request', (r) => { if (r.url().endsWith('/v1/chat/completions')) completions.push(r.url()); });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  // one exchange
  await page.fill('#input', 'hello there');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    const bubbles = document.querySelectorAll('.msg .content');
    return stop && stop.classList.contains('hidden') && bubbles.length >= 2;
  }, null, { timeout: 30000 });
  const afterSend = completions.length;
  ok('one send = one completion request', afterSend === 1, `got ${afterSend}`);

  // double Regenerate: two calls in the same tick, exactly like two fast clicks
  const dbl = await page.evaluate(async () => {
    const { regenerate } = await import('/js/chat.js');
    const { chat } = await import('/js/state.js');
    const a = chat().messages.find((m) => m.role === 'assistant');
    regenerate(a.id);   // not awaited — the click handler never awaits
    regenerate(a.id);   // fires while the first is still reverting the canvas
    return true;
  });
  ok('double regenerate dispatched', dbl);
  await page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    return stop && stop.classList.contains('hidden');
  }, null, { timeout: 30000 });
  await page.waitForTimeout(1500); // let any second run show itself
  const afterRegen = completions.length - afterSend;
  ok('double regenerate = exactly one new request', afterRegen === 1, `got ${afterRegen}`);
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
console.log(failures ? `${failures} regen check(s) failed` : 'all regen checks passed');
process.exit(failures ? 1 : 0);
