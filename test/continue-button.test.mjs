/* /continue is gone as a command: the last assistant message carries a Continue
   button instead, and one click starts a model request in the existing assistant
   message. It is hidden while a turn streams, and only the newest assistant turn
   wears it.
   Run: node test/continue-button.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.CONTINUE_PORT || 5186);
const MOCK = Number(process.env.CONTINUE_MOCK || 5203);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-continue-'));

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
const idle = (page) => page.waitForFunction(() => document.getElementById('btnStop').classList.contains('hidden'), null, { timeout: 30000 });
const bubbles = (page) => page.$$eval('.msg.assistant', (ms) => ms.length);

const browser = await chromium.launch();
try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'demo', useProxy: true, model: 'mock-mini', models: [] }] }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const src = readFileSync(join(ROOT, 'js', 'chat.js'), 'utf8');
  ok('/continue is no longer a command', !/\n\s*continue:\s*async/.test(src));
  ok('continueChat is exported for the button', /export \{[^}]*\bcontinueChat\b/.test(src));

  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const completions = [];
  page.on('request', (r) => { if (r.url().endsWith('/v1/chat/completions')) completions.push(r.url()); });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // the first-run settings sheet pops open 400 ms after boot (no key in
  // localStorage yet): it covers the thread, and the provider arrives from the
  // server a moment later — shut the sheet, then wait for the provider
  await page.waitForTimeout(900);
  await page.evaluate(async () => { (await import('/js/settings.js')).closeSettings(); });
  await page.waitForFunction(async () => {
    const { prov } = await import('/js/state.js');
    return !!prov().baseUrl && document.getElementById('settings').classList.contains('hidden');
  }, null, { timeout: 15000 });

  // one exchange, so there is an assistant turn to continue from
  await page.fill('#input', 'hello there');
  await page.press('#input', 'Enter');
  await idle(page);
  await page.waitForFunction(() => document.querySelectorAll('.msg.assistant').length >= 1);
  ok('the send reached the model', completions.length >= 1, `got ${completions.length}`);

  // exactly one Continue button, on the newest assistant message
  const placed = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('.msg-head .act .cont')];
    const assistants = [...document.querySelectorAll('.msg.assistant')];
    return {
      n: btns.length,
      onLast: btns.length === 1 && btns[0].closest('.msg') === assistants[assistants.length - 1],
      label: btns[0]?.querySelector('.sr-only')?.textContent || '',
    };
  });
  ok('one Continue button on the last assistant message', placed.n === 1 && placed.onLast, JSON.stringify(placed));
  ok('the button is labelled', /Continue/.test(placed.label), placed.label);

  // the send: the button is hidden while the reply streams (a mid-run "continue"
  // would race the running turn), and comes back when the turn is done
  await page.fill('#input', 'and again');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => !document.getElementById('btnStop').classList.contains('hidden'));
  const midRun = await page.evaluate(() => {
    const b = document.querySelector('.msg-head .act .cont');
    return { exists: !!b, shown: !!b && !!b.offsetParent, runClass: !!document.body.classList.contains('run-active') };
  });
  ok('hidden while a turn is in flight', midRun.runClass && (!midRun.exists || !midRun.shown), JSON.stringify(midRun));
  await idle(page);

  // Continue appends a round to the existing assistant message.
  const usersBefore = await page.$$eval('.msg.user', (ms) => ms.length);
  const assistantsBefore = await bubbles(page);
  const assistantBefore = await page.evaluate(async () => (await import('/js/state.js')).chat().messages.at(-1));
  const requestsBefore = completions.length;
  const continuedRequest = page.waitForRequest((r) => r.url().endsWith('/v1/chat/completions'));
  await page.click('.msg-head .act .cont');
  await continuedRequest;
  await idle(page);
  const usersAfter = await page.$$eval('.msg.user', (ms) => ms.length);
  const assistantsAfter = await bubbles(page);
  const fired = completions.length - requestsBefore;
  ok('one click = exactly one completion request', fired === 1, `got ${fired}`);
  ok('continue adds no user message', usersAfter === usersBefore, `${usersBefore} → ${usersAfter}`);
  const assistantAfter = await page.evaluate(async () => (await import('/js/state.js')).chat().messages.at(-1));
  ok('continue extends the existing assistant turn', assistantsAfter === assistantsBefore && assistantAfter.id === assistantBefore.id
    && assistantAfter.rounds.length > assistantBefore.rounds.length && assistantAfter.content.startsWith(assistantBefore.content), `${assistantsBefore} → ${assistantsAfter}`);

  // it belongs to the new last turn too
  const repainted = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('.msg-head .act .cont')];
    const assistants = [...document.querySelectorAll('.msg.assistant')];
    return btns.length === 1 && btns[0].closest('.msg') === assistants[assistants.length - 1];
  });
  ok('button follows the newest assistant turn', repainted);

  // the note a run shows when it stops at the tool-round limit carries the same button
  const note = await page.evaluate(async () => {
    const { roundsCapNote } = await import('/js/render.js');
    const el = roundsCapNote(3);
    return { buttons: el.querySelectorAll('button.cont').length, text: el.textContent };
  });
  ok('the cap note offers Continue', note.buttons === 1 && /Continue 3 more/.test(note.text), JSON.stringify(note));

  // the old command text is now just a message: it goes to the model, it does not
  // silently re-run the last turn
  const beforeCmd = completions.length;
  await page.fill('#input', '/continue');
  await page.press('#input', 'Enter');
  await idle(page);
  const asMessage = await page.evaluate(() => [...document.querySelectorAll('.msg.user .content')].some((c) => c.textContent.trim() === '/continue'));
  ok('/continue is sent as a plain message', asMessage && completions.length > beforeCmd, `requests ${beforeCmd} → ${completions.length}`);

  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
console.log(failures ? `${failures} continue-button check(s) failed` : 'all continue-button checks passed');
process.exit(failures ? 1 : 0);
