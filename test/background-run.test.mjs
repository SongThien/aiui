/* End-to-end check of background runs: locking a phone (or switching apps) tears
   the page's socket down, which used to kill the provider request with it — the
   reply just stopped until the user came back and poked the page. Now the proxy
   tees the stream into a replay buffer keyed by the x-aiui-run header, keeps
   consuming the provider with nobody listening, and the page catches up over
   /api/resume/<id> when it wakes.

   Covered here, against a paced SSE mock and the real server:
   A. protocol level — a raw client hangs up mid-stream; the buffer keeps
      growing, finishes, and serves the remainder from any byte offset.
   B. provider dies mid-stream — the page resumes from the buffer, sees the
      stream is incomplete, and falls back to the ordinary rollback+resend.
   C. the lock itself — the page's socket is cut without the app's consent
      (what a lock screen does); the turn still completes in full from the
      single server-side generation, with no resend.
   D. Stop still stops — the kill order reaches the provider even though the
      proxy no longer tears a run down on socket close.
   Run: node test/background-run.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = Number(process.env.BG_PORT || 8129);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-bgrun-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* The mock: streaming chat requests say what they are in their prompt text —
   POLL (long, for the raw-socket scenario), CUTME (the first one dies mid-stream
   without [DONE], like a provider that crashed), LOCKME (long, for the lock
   scenario), STOPME (long, for Stop). Anything without stream:true (title
   helper, tokenizer probes) gets a plain JSON completion, never SSE. */
const state = { hits: 0, open: 0, cutUsed: false };
const words = (n, pre) => Array.from({ length: n }, (_, i) => `${pre}${i}`).join(' ');
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const provider = http.createServer((req, res) => {
  if (req.url === '/__state') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(state)); }
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'bg-mock' }] }));
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'no tokenizer here' } }));
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (!/"stream"\s*:\s*true/.test(raw)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Side words' } }] }));
    }
    // the marker rides the LAST user message: the request body carries the whole
    // history, so a plain regex over it would match earlier turns' markers
    let prompt = '';
    try { prompt = (JSON.parse(raw).messages || []).filter((m) => m.role === 'user').pop()?.content || ''; } catch { /* fall through */ }
    const mode = /LOCKME/.test(prompt) ? { n: 300, pre: 'lk', ms: 8 }
      : /CUTME/.test(prompt) ? { n: 200, pre: state.cutUsed ? 'ok' : 'cut', ms: 10, cut: !state.cutUsed }
      : /STOPME/.test(prompt) ? { n: 300, pre: 'st', ms: 10 }
      : { n: 200, pre: 'a', ms: 15 }; // POLL
    if (mode.cut) state.cutUsed = true;
    state.hits++;
    state.open++;
    let i = 0;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const t = setInterval(() => {
      if (i < mode.n) return sse(res, { choices: [{ delta: { content: `${mode.pre}${i++} ` } }] });
      clearInterval(t);
      sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.end('data: [DONE]\n\n');
    }, mode.ms);
    // the response's close, never the request's: consuming the request body
    // fires IncomingMessage 'close' at once and would stop the stream cold
    res.on('close', () => { clearInterval(t); state.open--; });
    // CUTME's first attempt crashes the provider mid-stream, socket and all
    if (mode.cut) setTimeout(() => { clearInterval(t); res.destroy(); }, Math.min(45, mode.n) * mode.ms);
  });
});

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT, AIUI_DATA: TMP, AIUI_MCP: path.join(TMP, 'mcp.json'), AIUI_PROVIDERS: path.join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (c) => (log += c));
srv.stderr.on('data', (c) => (log += c));

const mockState = async () => await (await fetch(`http://127.0.0.1:${provider.address().port}/__state`)).json();

const browser = await chromium.launch();
try {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not yet */ }
    if (!up) await sleep(250);
  }
  if (!up) { console.error('server never came up:\n' + log); process.exit(1); }
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));

  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'bg', providers: [{ id: 'bg', name: 'BG mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: 'k', model: 'bg-mock', useProxy: true, models: [], supportsTools: false, supportsVision: false, supportsAudio: false }] }),
  });

  /* ---------------- A. the client hangs up; the run keeps going ---------------- */
  {
    const body = JSON.stringify({ model: 'bg-mock', stream: true, messages: [{ role: 'user', content: 'POLL please' }] });
    let received = 0, events = 0;
    await new Promise((resolve) => {
      const req = http.request(`${BASE}/proxy/http/127.0.0.1:${provider.address().port}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-aiui-run': 'bgrunpoll1' },
      }, (urs) => {
        urs.on('data', (c) => { received += c.length; if (++events >= 8) { req.destroy(); resolve(); } });
        urs.on('error', () => {}); // the destroy lands here
        urs.on('end', resolve);
      });
      req.on('error', () => {});
      req.end(body);
    });
    ok(`hung up after ${events} chunks / ${received} bytes — what locking a phone does`);

    await sleep(600); // the provider keeps pacing while nobody listens
    const resume = async (from) => await (await fetch(`${BASE}/api/resume/bgrunpoll1?from=${from}`)).json();
    let j = await resume(received);
    j.bytes > received
      ? ok(`generation continued server-side past the hangup (${j.bytes} bytes buffered)`)
      : fail(`the buffer stopped at the hangup (${j.bytes} bytes — old behaviour)`);

    for (let i = 0; i < 100 && !j.done; i++) { await sleep(200); j = await resume(received); }
    j.done ? ok('the run finished even though its client never came back') : fail('the run never finished');
    const tail = await resume(received);
    /a19\d /.test(tail.text) && tail.text.includes('data: [DONE]')
      ? ok('the tail replays from the byte the client died on, [DONE] included')
      : fail(`the tail is wrong (${tail.text.length} bytes)`);

    const head = await resume(0);
    head.text.startsWith('data: ')
      ? ok('from=0 replays the whole stream from the top')
      : fail('from=0 replay does not start at the first frame');
    const half = await resume(Math.floor(received / 2));
    half.next <= head.bytes && head.bytes - half.next <= 3
      ? ok(`the server answers with its own codepoint-safe offset (next=${half.next}/${head.bytes})`)
      : fail(`offset bookkeeping is off (next=${half.next}, bytes=${head.bytes})`);

    const del = await (await fetch(`${BASE}/api/resume/bgrunpoll1`, { method: 'DELETE' })).json();
    del.deleted ? ok('DELETE drops the buffer') : fail('DELETE found nothing to drop');
    const gone = await resume(0);
    gone.gone ? ok('a dropped run reports gone (client falls back to resend)') : fail('a dropped run still serves data');
  }

  /* ------------------- browser scenarios ------------------- */
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 640 } });
  // what a lock does, reproduced: a decoy controller owns the real socket, so a
  // test can tear it down without the app's Stop flow ever being involved
  await ctx.addInitScript(() => {
    const real = window.fetch.bind(window);
    window.fetch = (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const run = args[1]?.headers?.['x-aiui-run'];
      if (!url.includes('/chat/completions') || !run) return real(...args);
      const decoy = new AbortController();
      const app = args[1].signal;
      if (app) {
        const pass = () => decoy.abort(app.reason);
        if (app.aborted) pass(); else app.addEventListener('abort', pass, { once: true });
      }
      return real(args[0], { ...args[1], signal: decoy.signal }).then((res) => {
        window.__cutStream = () => decoy.abort(Object.assign(new TypeError('simulated lock screen'), { name: 'TypeError' }));
        return res;
      });
    };
  });
  await ctx.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no welcome modal over the UI
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  const send = async (text) => {
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 30000 });
    await page.fill('#input', text);
    await page.click('#btnSend');
    await page.waitForSelector('.msg.assistant .typing', { timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && !document.querySelector('.msg.assistant .typing'), null, { timeout: 90000 });
    await sleep(300); // debounced saveChats + final repaint land
  };
  const reply = () => page.evaluate(() => {
    const all = document.querySelectorAll('.msg.assistant .content');
    return (all[all.length - 1]?.textContent || '').trim();
  });

  /* B. provider crashes mid-stream: resume finds an incomplete stream and the
        ordinary rollback+resend finishes the turn with the second attempt only. */
  {
    const before = (await mockState()).hits;
    await send('CUTME please');
    const text = await reply();
    text.startsWith('ok0 ') && text.endsWith('ok199') && !/cut\d/.test(text)
      ? ok('a provider crash mid-stream still ends in exactly the resent answer')
      : fail(`the crashed attempt leaked or the answer is truncated: "${text.slice(0, 60)}…" (${text.length} chars)`);
    const hits = (await mockState()).hits - before;
    hits === 2 ? ok(`the crashed round was resent once (${hits} provider hits)`) : fail(`expected 2 provider hits, got ${hits}`);
    errors.length ? fail('page errors: ' + errors.join('\n')) : ok('no page errors');
  }

  /* C. the lock: the page's socket dies without consent; the single
        server-side generation is caught up on return — no resend at all. */
  {
    const before = (await mockState()).hits;
    await page.fill('#input', 'LOCKME please');
    await page.click('#btnSend');
    await page.waitForFunction(() => {
      const all = document.querySelectorAll('.msg.assistant .content');
      return (all[all.length - 1]?.textContent || '').includes('lk5');
    }, null, { timeout: 20000 });
    await page.evaluate(() => window.__cutStream()); // 🔒
    const text = await reply(); // while "locked": nothing more may arrive here…
    await page.waitForFunction((prev) => {
      const all = document.querySelectorAll('.msg.assistant .content');
      return (all[all.length - 1]?.textContent || '') === prev;
    }, text, { timeout: 4000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && !document.querySelector('.msg.assistant .typing'), null, { timeout: 90000 });
    const full = await reply();
    full === words(300, 'lk') + ' ' || full === words(300, 'lk')
      ? ok(`the locked phone came back to the full answer, resumed mid-word (${full.length} chars, 1 generation)`)
      : fail(`the answer is not the full single generation: "${full.slice(0, 60)}…" / "${full.slice(-40)}" (${full.length} chars)`);
    const hits = (await mockState()).hits - before;
    hits === 1 ? ok(`no resend happened — the server owned the generation (${hits} provider hit)`) : fail(`expected exactly 1 provider hit, got ${hits}`);
    errors.length ? fail('page errors: ' + errors.join('\n')) : ok('no page errors');
  }

  /* D. Stop: the kill order must reach the provider even though socket close
        no longer tears a run down. */
  {
    await page.fill('#input', 'STOPME please');
    await page.click('#btnSend');
    await page.waitForFunction(() => {
      const all = document.querySelectorAll('.msg.assistant .content');
      return (all[all.length - 1]?.textContent || '').includes('st3');
    }, null, { timeout: 20000 });
    await page.evaluate(() => document.getElementById('btnStop').click()); // how the other tests stop a turn
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 20000 });
    const s1 = await mockState();
    s1.open === 0 ? ok('Stop killed the server-side run (provider socket closed)') : fail(`the provider is still streaming to nobody (${s1.open} open)`);
    const c1 = await reply();
    await sleep(900);
    const c2 = await reply();
    c1 === c2 ? ok('nothing further arrives after Stop') : fail('text kept growing after Stop');
    errors.length ? fail('page errors: ' + errors.join('\n')) : ok('no page errors');
  }

  await ctx.close();
} finally {
  await browser.close();
  provider.close();
  srv.kill();
}
