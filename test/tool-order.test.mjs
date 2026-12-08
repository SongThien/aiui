/* The bug this covers: a model answers, then calls a tool in the same round
   ("Let me check — [tool running]"). The card is mounted while the text is
   still streaming, and any later delta of that same round's text used to
   re-append the text segment below the card — so the pending tool read as the
   question and the answer as its result. The order must stay: text, then the
   card, then the next round's answer — live and in the finished replay.
   Drives the production path end-to-end: paced SSE provider (text → tool call
   → more text → finish) and the browser-side alarm__list tool, so nothing
   touches real providers.json/mcp.json.
   Run: node test/tool-order.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8125;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-tool-order-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PRE = 'Let me check the time first';
const POST = 'asking the clock right now'; // same round, after the call was named
const FINAL = "It is twelve o'clock";

/* Paced provider: round 1 streams text, names the tool, then keeps streaming
   text — the interleaving that used to flip the order. Round 2 answers.
   The script follows the request count (module-level), not the connection:
   every round is its own /chat/completions request. */
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const ROUND1 = [
  { reasoning_content: 'the user wants the time ' },
  ...PRE.split(' ').map((w) => ({ content: w + ' ' })),
  { tool_calls: [{ index: 0, id: 'call_ord1', type: 'function', function: { name: 'alarm__list', arguments: '' } }] },
  { tool_calls: [{ index: 0, function: { arguments: '{}' } }] },
  ...POST.split(' ').map((w) => ({ content: w + ' ' })),
  { finish_reason: 'tool_calls' },
];
const ROUND2 = [...FINAL.split(' ').map((w) => ({ content: w + ' ' })), { finish_reason: 'stop' }];
let hits = 0; // real completions only — the token-meter probes must not eat a script
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'ord-mock' }] }));
  }
  if (!req.url.endsWith('/chat/completions')) { // tokenizer probe: nothing to stream
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'no tokenizer here' } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const queue = (hits++ === 0 ? ROUND1 : ROUND2).slice();
  const t = setInterval(() => {
    if (queue.length) sse(res, { choices: [{ delta: queue.shift() }] });
    else { clearInterval(t); res.end('data: [DONE]\n\n'); }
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
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not yet */ }
    if (!up) await sleep(250);
  }
  if (!up) { console.error('server never came up:\n' + log); process.exit(1); }
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const provPort = provider.address().port;

  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'ord', providers: [{ id: 'ord', name: 'Order mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'k', model: 'ord-mock', useProxy: true, models: [], supportsTools: true, supportsVision: false, supportsAudio: false }] }),
  });

  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no welcome modal
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  await page.fill('#input', 'hey, what time is it?');
  await page.click('#btnSend');

  // mid-round: the card named by the model is mounted while the turn runs —
  // inside the collapsed live run strip, which is the whole point of the fold
  await page.waitForSelector('.msg.assistant .tool-item', { state: 'attached', timeout: 20000 });
  const mid = () => page.evaluate(() => {
    const body = document.querySelector('.msg.assistant .msg-body');
    const text = body.querySelector('.content');
    const card = body.querySelector('.tool-item');
    const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const tail = [...body.querySelectorAll('.content')].find((c) => c.textContent.includes('asking the clock'));
    const run = body.querySelector('.run.live');
    return {
      running: !!document.querySelector('.msg.assistant .typing'),
      live: !!run && !run.open && /Working/.test(run.querySelector('summary .tlabel')?.textContent || ''),
      cardInFold: !!run && run.querySelector('.run-inner > .tool-item') === card,
      text: text?.textContent || '',
      textFirst: !!(text && card && after(text, card)),
      tailBelowCard: !!(tail && card && after(card, tail)),
      cardPending: !card.querySelector('.badge.err'),
    };
  });
  let m = await mid();
  m.running ? ok('the turn is still running while the card shows') : fail('the turn already finished before the mid-stream check');
  m.live ? ok('the running turn is folded behind a collapsed "Working…" strip') : fail('no collapsed live run strip while the turn runs');
  m.cardInFold ? ok('the pending tool card streams inside the fold') : fail('the pending tool card is outside the run fold');
  m.cardPending ? ok('the tool card is still running (no error result)') : fail('the card already shows a result');
  m.textFirst && m.text.includes('Let me check')
    ? ok(`text segment stays above the card while it streams ("${m.text.trim().slice(0, 40)}…")`)
    : fail(`the pending card is above the streamed text — order flipped (text: "${m.text.trim()}")`);

  // more deltas of the same round arrive after the card: order must not flip —
  // captured at the moment the post-call text first shows, while round 1 is
  // still streaming (once the round folds, its whole text replays above the
  // card, which the rounds model stores as one block per round)
  const caught = await page.waitForFunction(() => {
    const body = document.querySelector('.msg.assistant .msg-body');
    const tail = [...body.querySelectorAll('.content')].find((c) => c.textContent.includes('asking the clock'));
    if (!tail) return null;
    const card = body.querySelector('.tool-item');
    const text = body.querySelector('.content');
    const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return {
      running: !!document.querySelector('.msg.assistant .typing'),
      textFirst: !!(text && card && after(text, card)),
      tailBelowCard: !!(card && after(card, tail)),
    };
  }, null, { timeout: 20000 });
  const m2 = await caught.jsonValue();
  m2.running && m2.textFirst && m2.tailBelowCard
    ? ok('post-call text streams below the pending card while the round is still live')
    : fail(`mid-round order broke (running: ${m2.running}, text first: ${m2.textFirst}, tail below card: ${m2.tailBelowCard})`);

  // the second round answers after the tool executed; the finished replay
  // (rebuilt from rounds) must read in the same order
  await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 30000 });
  await page.waitForFunction(() => (document.querySelector('.msg.assistant .msg-body')?.textContent || '').includes('twelve'), null, { timeout: 20000 });
  const done = await page.evaluate(() => {
    const body = document.querySelector('.msg.assistant .msg-body');
    const text = body.querySelector('.content');
    const card = body.querySelector('.tool-item');
    const final = [...body.querySelectorAll('.content')].find((c) => c.textContent.includes('twelve'));
    const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return {
      textFirst: !!(text && card && after(text, card)),
      finalAfterCard: !!(final && card && after(card, final)),
      runFold: !!body.querySelector('.run'),
    };
  });
  done.textFirst ? ok('finished replay keeps the text above its tool call') : fail('the replayed turn puts the tool call above the text that asked for it');
  done.finalAfterCard ? ok('the answer after the tools follows the card') : fail('the post-tool answer did not stay below the card');
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  provider.close();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
