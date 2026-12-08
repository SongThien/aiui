/* End-to-end check of the streaming repaint path: while a provider streams an
   answer, the finished part of the bubble must not be torn down on every delta.
   Three symptoms are asserted:
   1. a rendered block above the growing tail keeps its DOM node (no flicker,
      KaTeX/tables/code are not rebuilt every frame)
   2. a code block's copy button stays the same node — the global click handler
      would never fire on a node replaced between mousedown and mouseup
   3. a text selection made mid-stream survives later deltas
   Also verifies the typing indicator exists while streaming and is gone after.
   Self-contained like smoke.js: its own server on a throwaway data dir plus a
   paced SSE provider, so a run can never touch real providers.json/mcp.json.
   Run: node test/stream-stability.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-stream-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);

/* The paced provider: streams a fixed markdown answer word by word (40ms), the
   way the project's own mock-provider does, so many repaint frames happen while
   the answer is still growing. */
const REPLY = 'Stable intro paragraph that must not flicker.\n\n```js\nconst x = 1;\nconst y = 2;\n```\n\nAnd a closing paragraph after the code block that keeps streaming word by word for a good while longer, so the mid-stream checks below run while the answer is still growing and the final rebuild has not happened yet, with plenty of extra tail words to keep the stream alive.';
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'stream-mock' }] }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, { choices: [{ delta: { reasoning_content: 'thinking first ' } }] });
  const words = REPLY.split(' ');
  let i = 0;
  const t = setInterval(() => {
    if (i < words.length) sse(res, { choices: [{ delta: { content: words[i++] + ' ' } }] });
    else { clearInterval(t); sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] }); res.end('data: [DONE]\n\n'); }
  }, 40);
  req.on('close', () => clearInterval(t));
});

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT, AIUI_DATA: TMP, AIUI_MCP: path.join(TMP, 'mcp.json'), AIUI_PROVIDERS: path.join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (c) => (log += c));
srv.stderr.on('data', (c) => (log += c));

const browser = await chromium.launch();
try {
  // wait for both servers
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  if (!up) { console.error('server never came up:\n' + log); process.exit(1); }
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const provPort = provider.address().port;

  // one provider pointing at the paced SSE endpoint; active from the first boot
  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'sm', providers: [{ id: 'sm', name: 'Stream mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'k', model: 'stream-mock', useProxy: true, models: [], supportsTools: false, supportsVision: false, supportsAudio: false }] }),
  });
  const page = await (await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // a fresh profile auto-opens the welcome settings modal — it would intercept
  // clicks later in the test, so opt out before the app's boot script runs
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  await page.fill('#input', 'hello');
  await page.click('#btnSend');
  // the code fence closes well before the stream ends → its <pre> is a stable block
  await page.waitForSelector('.msg.assistant .content pre', { timeout: 20000 });

  // identity of a stable early node + the copy button, then select text mid-stream.
  // Node identity is checked with expando markers: a rebuilt DOM produces equal
  // HTML but fresh node objects, so the marker is gone.
  const before = await page.evaluate(() => {
    const content = document.querySelector('.msg.assistant .content');
    const first = content.querySelector('p, h1, h2, h3, h4, ul, ol, blockquote');
    const pre = content.querySelector('pre');
    const copy = pre.querySelector('.copy');
    first.__mark = 1; pre.__mark = 1; copy.__mark = 1;
    const sel = document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(first);
    sel.removeAllRanges();
    sel.addRange(range);
    return {
      firstHtml: first.outerHTML,
      preHtml: pre.outerHTML,
      typed: !!document.querySelector('.msg.assistant .typing'),
    };
  });

  await page.waitForTimeout(1200); // many repaint frames over the growing tail

  const after = await page.evaluate(() => {
    const content = document.querySelector('.msg.assistant .content');
    const first = content.querySelector('p, h1, h2, h3, h4, ul, ol, blockquote');
    const pre = content.querySelector('pre');
    return {
      firstSame: first.__mark === 1,
      preSame: pre?.__mark === 1,
      copySame: pre?.querySelector('.copy')?.__mark === 1,
      selected: String(document.getSelection()),
      typed: !!document.querySelector('.msg.assistant .typing'),
      streaming: !document.querySelector('.msg.assistant .run:not(.live)'), // the folded finished render is not up yet
    };
  });

  before.typed ? ok('typing indicator visible while streaming') : fail('no typing indicator during stream');
  after.firstSame
    ? ok('finished block above the tail kept its DOM node')
    : fail('finished block above the tail was torn down while streaming');
  after.preSame
    ? ok('closed code block kept its DOM node')
    : fail('closed code block was torn down while streaming');
  after.copySame
    ? ok('code copy button is the same node across frames')
    : fail('code copy button is recreated on every frame — clicks can never land');
  after.selected.length > 0
    ? ok(`text selection survived streaming (${after.selected.length} chars)`)
    : fail('text selection was discarded while streaming');
  after.streaming || after.typed
    ? ok('checks ran mid-stream (no final rebuild yet)')
    : fail('stream finished before the mid-stream checks ran — lengthen REPLY');

  // the exact user-facing symptom: pressing a rendered button while streaming
  await page.click('.msg.assistant .content pre .copy');
  const copied = await page.evaluate(() => document.querySelector('.msg.assistant .content pre .copy')?.textContent);
  copied === 'copied' ? ok('copy button press landed mid-stream') : fail(`copy click did not land (button shows "${copied}")`);

  // the finished turn is re-rendered from history; the indicator must be gone
  await page.waitForFunction(() => !document.querySelector('.msg.assistant .typing') && !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 30000 });
  const closed = await page.evaluate(() => document.querySelector('.msg.assistant .content pre')?.textContent);
  (closed?.includes('const x = 1;')) ? ok('final render keeps the code block') : fail('final render lost the code block');
  ok('typing indicator removed after the stream finished');
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  provider.close();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
