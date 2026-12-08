/* End-to-end check that a turn's user message is an ordinary thread row: it
   scrolls away with the reply it asked for (no sticky header, no jump icon, no
   fold of a long prompt), while the turn wrapper still groups question + reply.
   Self-contained like the other tests: its own server on a throwaway data dir
   plus a paced SSE provider.
   Run: node test/turn-scroll.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = Number(process.env.TURN_PORT || 8126);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-turn-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Long enough that the thread scrolls and a prompt runs well past the 240px a
   pinned header used to hold; paced so the checks run against a finished thread. */
const REPLY = Array.from({ length: 260 }, (_, i) => 'word' + i).join(' ');
const LONG_PROMPT = Array.from({ length: 300 }, (_, i) => 'q' + i).join(' ');
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'turn-mock' }] }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const words = REPLY.split(' ');
  let i = 0;
  const t = setInterval(() => {
    if (i < words.length) sse(res, { choices: [{ delta: { content: words[i++] + ' ' } }] });
    else { clearInterval(t); sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] }); res.end('data: [DONE]\n\n'); }
  }, 12);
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
    body: JSON.stringify({ active: 'tn', providers: [{ id: 'tn', name: 'Turn mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'k', model: 'turn-mock', useProxy: true, models: [], supportsTools: false, supportsVision: false, supportsAudio: false }] }),
  });

  const ctx = await browser.newContext({ viewport: { width: 1000, height: 520 } });
  await ctx.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no welcome modal over the UI
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // instant jumps: an animated scroll would make every measurement below a race
  await page.addStyleTag({ content: '#thread { scroll-behavior: auto !important; }' });

  const send = async (text) => {
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 30000 });
    await page.fill('#input', text);
    await page.click('#btnSend');
    await page.waitForSelector('.msg.assistant .typing', { timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && !document.querySelector('.msg.assistant .typing'), null, { timeout: 60000 });
    await sleep(300); // debounced saveChats + final repaint land
  };

  /* The user rows' geometry relative to the scroll container, with the chrome a
     pin would have added. */
  const rows = () => page.evaluate(() => {
    const box = document.getElementById('thread');
    const top = box.getBoundingClientRect().top;
    return [...document.querySelectorAll('.turn > .msg.user')].map((r) => {
      const bub = r.querySelector('.content');
      const after = getComputedStyle(bub, '::after');
      return {
        pos: getComputedStyle(r).position,
        pinned: r.classList.contains('pinned'),
        clipped: r.classList.contains('clipped'),
        jump: !!r.querySelector('.msg-head .jump'),
        top: Math.round(r.getBoundingClientRect().top - top),
        bubH: Math.round(bub.getBoundingClientRect().height),
        maxH: getComputedStyle(bub).maxHeight,
        openH: bub.scrollHeight - bub.clientHeight,   // px of the prompt hidden by a fold
        fade: after.content,
      };
    });
  });
  /* Scroll so turn i is read `into` px past its question. The container is
     measured, not the row: a clamped (sticky) row's rect says nothing about
     where the scroll is. */
  const scrollToTurn = (i, into) => page.evaluate(([i, into]) => {
    const box = document.getElementById('thread');
    const turn = document.querySelectorAll('.turn')[i];
    const h = turn.querySelector('.msg.user').getBoundingClientRect().height;
    box.scrollTop += (turn.getBoundingClientRect().top - box.getBoundingClientRect().top) + h + into;
  }, [i, into]);

  await send('What is the first thing?');
  const horizontal = await page.evaluate(() => {
    const thread = document.querySelector('#thread');
    const content = document.querySelector('.msg.assistant .content');
    const table = document.createElement('table');
    table.innerHTML = '<tr>' + Array.from({ length: 30 }, (_, i) => `<td>Column ${i}</td>`).join('') + '</tr>';
    content.appendChild(table);
    const userContent = document.querySelector('.msg.user .content');
    const code = document.createElement('pre');
    code.textContent = '<svg ' + 'x'.repeat(5000) + '>';
    userContent.appendChild(code);
    const result = { tableOverflow: getComputedStyle(table).overflowX,
      tableScrollable: table.scrollWidth > table.clientWidth, tableWidth: table.getBoundingClientRect().width, threadWidth: thread.clientWidth,
      threadScrollWidth: thread.scrollWidth, codeScrollable: code.scrollWidth > code.clientWidth,
      bubbleWidth: userContent.getBoundingClientRect().width, bodyWidth: userContent.parentElement.clientWidth };
    code.remove();
    table.remove();
    return result;
  });
  horizontal.tableOverflow === 'auto' && horizontal.tableScrollable && horizontal.tableWidth <= horizontal.threadWidth
    && horizontal.codeScrollable && horizontal.bubbleWidth <= horizontal.bodyWidth && horizontal.threadScrollWidth <= horizontal.threadWidth
    ? ok('wide tables and user code scroll locally without widening the chat')
    : fail('horizontal overflow: ' + JSON.stringify(horizontal));
  await send('And the second?');
  await send(LONG_PROMPT);
  await sleep(250);

  const n = await page.evaluate(() => document.querySelectorAll('.turn').length);
  n === 3 ? ok(`${n} turns, each user message opening its own container`) : fail(`expected 3 .turn containers, found ${n}`);
  const inside = await page.evaluate(() => [...document.querySelectorAll('.turn > .msg.user')].every((r) =>
    !!r.nextElementSibling && r.parentElement.querySelectorAll('.msg').length >= 2));
  inside ? ok('each turn still holds its user message and the reply that followed it') : fail('a turn does not contain its own reply');

  /* Deep in the last reply: the question above it has scrolled out of view. */
  await scrollToTurn(2, 400);
  await sleep(120);
  const r = await rows();
  r.every((x) => x.pos === 'static')
    ? ok('no user message is sticky (position: static)')
    : fail(`a user message is still positioned for pinning (${JSON.stringify(r.map((x) => x.pos))})`);
  r.every((x) => !x.pinned && !x.clipped && !x.jump)
    ? ok('no pinned/clipped chrome and no jump icon on any user message')
    : fail(`pin chrome is still present (${JSON.stringify(r)})`);
  r[2].top < 0
    ? ok(`the question of the turn being read scrolled past the top (${r[2].top}px)`)
    : fail(`the question is held at the top of the thread (top ${r[2].top}px)`);
  r[0].top < 0 || r[0].top > 0
    ? ok(`the first question scrolls with the thread (top ${r[0].top}px)`)
    : fail('the first question is clamped at the top edge');

  /* A long prompt is shown whole: no max-height, nothing hidden, no fade. */
  r[2].maxH === 'none' && r[2].bubH > 240 && r[2].openH <= 1 && !/full message/.test(r[2].fade)
    ? ok(`a long prompt renders in full (${r[2].bubH}px tall, nothing folded)`)
    : fail(`a long prompt is folded (maxHeight=${r[2].maxH}, height=${r[2].bubH}, hidden=${r[2].openH}, after=${r[2].fade})`);

  /* Scrolling back to the top lands on the first question, as in a plain list. */
  await page.evaluate(() => { document.getElementById('thread').scrollTop = 0; });
  await sleep(150);
  const t0 = (await rows())[0].top;
  t0 >= 0 && t0 < 40 ? ok(`at the top of the thread the first question sits at ${t0}px`) : fail(`scroll to top left the first question at ${t0}px`);

  /* Scroll-to-latest: the chip above the composer shows whenever the thread
     sits scrolled up from its end, and a click glides back to the bottom and
     re-pins the sticky-to-bottom follow (so the chip stays gone). */
  await page.evaluate(() => { document.getElementById('thread').scrollTop = 0; });
  await sleep(120);
  const shown = await page.evaluate(() => !document.getElementById('scrollDown').classList.contains('hidden'));
  shown ? ok('the scroll-to-latest chip appears when the thread is scrolled up') : fail('the scroll-to-latest chip stayed hidden while the thread was scrolled up');
  await page.click('#scrollDown');
  await page.waitForFunction(() => {
    const box = document.getElementById('thread');
    return box.scrollHeight - box.scrollTop - box.clientHeight <= 4
      && document.getElementById('scrollDown').classList.contains('hidden');
  }, null, { timeout: 5000 })
    ? ok('clicking the chip lands at the latest message and hides itself')
    : fail('clicking the scroll-to-latest chip did not reach the bottom');

  /* A reload of a long chat must land on the latest message: the pin used to
     ride the pane's CSS smooth-scroll animation, whose intermediate scroll
     events read as "the user scrolled up" and switched the follow off
     mid-flight — the view stranded above the end. */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.msg.assistant').length >= 3, null, { timeout: 20000 });
  await sleep(400); // the old code was still animating (and had unpinned) well past this
  const reloadBottom = await page.evaluate(() => {
    const box = document.getElementById('thread');
    return box.scrollHeight - box.scrollTop - box.clientHeight <= 4;
  });
  reloadBottom ? ok('a reloaded long chat lands at the latest message') : fail('after a reload the long chat did not reach the bottom');

  /* Content that grows after the pin was applied — a media card hydrating out
     of the store, an inline image decoding in — must not pull a pinned view
     up: on a reload, and in the quiet prefill window after Regenerate,
     nothing else fires while it happens. */
  const before = await page.evaluate(() => document.getElementById('thread').scrollTop);
  await page.evaluate(() => {
    document.querySelector('.turn > .msg.user .content').style.minHeight = '1200px'; // stand-in for a late-loading image above the view
  });
  await page.waitForFunction((prev) => {
    const box = document.getElementById('thread');
    return box.scrollHeight - box.scrollTop - box.clientHeight <= 4 && box.scrollTop > prev;
  }, before, { timeout: 3000 })
    ? ok('late content growth above the view keeps the pin on the latest message')
    : fail('late content growth pulled the pinned view up from the bottom');

  /* Regenerate on a long chat: the view stays on the latest message through
     the rewind repaint and the quiet seconds before the first token lands. */
  const regenBottom = await page.evaluate(async () => {
    const { regenerate } = await import('/js/chat.js');
    const { chat } = await import('/js/state.js');
    const a = [...chat().messages].reverse().find((m) => m.role === 'assistant');
    const box = document.getElementById('thread');
    const atB = () => box.scrollHeight - box.scrollTop - box.clientHeight <= 4;
    const wait = (t) => new Promise((r) => setTimeout(r, t));
    regenerate(a.id);
    const s1 = atB(); await wait(300); const s2 = atB(); await wait(900); const s3 = atB();
    return s1 && s2 && s3;
  });
  await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)'), null, { timeout: 60000 }); // the turn completes
  regenBottom
    ? ok('regenerate keeps the view pinned while the turn rewinds and streams')
    : fail('regenerate let the long chat drift up from the latest message');

  await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { renderThread } = await import('/js/render.js');
    chat().messages.push({ id: 'turn-scroll-alarm', role: 'assistant', alarm: 'example', content: 'An alarm fired', files: [], ts: Date.now() });
    renderThread();
  });
  await page.waitForFunction(() => document.querySelectorAll('.turn').length === 4
    && document.querySelectorAll('.turn-navigation-marker').length === 3);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const preview = page.locator('.turn-navigation-preview');
  await preview.evaluate((card) => {
    getComputedStyle(card).opacity;
    window.turnPreviewTransitions = [];
    card.addEventListener('transitionrun', ({ propertyName }) => window.turnPreviewTransitions.push(propertyName));
  });
  const firstMarker = page.getByRole('button', { name: 'Turn 1. What is the first thing?', exact: true });
  await firstMarker.hover();
  await page.waitForFunction(() => ['opacity', 'transform'].every((property) => window.turnPreviewTransitions.includes(property)), null, { timeout: 3000 });
  await preview.getByText('What is the first thing?', { exact: true }).waitFor();
  await preview.getByText(/^word0 word1 word2/).waitFor();
  await page.getByRole('button', { name: 'Turn 2. And the second?', exact: true }).hover();
  await page.waitForFunction(() => window.turnPreviewTransitions.includes('top'), null, { timeout: 3000 });
  await preview.getByText('And the second?', { exact: true }).waitFor();
  await firstMarker.hover();
  await preview.getByRole('button', { name: 'Bookmark turn', exact: true }).click();
  await preview.getByRole('button', { name: 'Remove bookmark', pressed: true }).waitFor();
  await firstMarker.click();
  await page.waitForFunction(() => document.getElementById('thread').scrollTop <= 20);
  await page.waitForFunction(() => document.querySelector('.turn-navigation-marker[aria-current]')
    ?.getAttribute('aria-label').startsWith('Turn 1.'));
  await sleep(400);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.turn-navigation-marker.bookmarked').waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.turn-navigation-preview')).transitionProperty === 'none');
  const currentMarker = page.locator('.turn-navigation-marker[aria-current]');
  await page.locator('#chatTitle').hover();
  const restingWidth = await currentMarker.evaluate((marker) => parseFloat(getComputedStyle(marker, '::after').width));
  await currentMarker.hover();
  const hoveredWidth = await currentMarker.evaluate((marker) => parseFloat(getComputedStyle(marker, '::after').width));
  if (restingWidth !== 7 || hoveredWidth <= restingWidth) fail('the current marker should expand only on hover or focus');
  await currentMarker.focus();
  await page.keyboard.press('Home');
  await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === 'Turn 1. What is the first thing?');
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === 'Remove bookmark');
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  ok('turn navigation previews the question and reply, jumps, and keeps bookmarks after reload');

  errors.length ? fail('page errors: ' + errors.join('\n')) : ok('no page errors');
} finally {
  await browser.close();
  provider.close();
  srv.kill();
}
