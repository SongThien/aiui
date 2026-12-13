/* End-to-end check of the two ways a running answer used to disappear:
   1. changing a display setting mid-turn repaints the thread (renderThread
      rebuilds .thread-inner); the streaming bubble must survive that repaint —
      same DOM node, still growing, still showing the typing indicator
   2. a second tab of the same browser must show the turn that the first tab is
      running: the reply is mirrored over BroadcastChannel, marked "running in
      another tab", and its text keeps growing until the turn ends
   Self-contained like the other tests: its own server on a throwaway data dir
   plus a paced SSE provider.
   Run: node test/live-repaint.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8124;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-live-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Paced provider: one word every 40ms, so every check below runs while the
   answer is still growing. */
const REPLY = 'A long answer that keeps streaming while the settings are opened and a display toggle is flipped mid-turn, so the repaint has something live to keep on screen and enough words left over to prove the stream carried on afterwards without any gap or restart.';
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'live-mock' }] }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const words = REPLY.split(' ');
  let i = 0;
  const t = setInterval(() => {
    if (i === 0) sse(res, { choices: [{ delta: { reasoning_content: 'Planning the reply.' } }] });
    if (i < words.length) sse(res, { choices: [{ delta: { content: words[i++] + ' ' } }] });
    else {
      clearInterval(t);
      sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }], timings: { predicted_n: 80, predicted_ms: 500, predicted_per_second: 160 } });
      sse(res, { choices: [], usage: { prompt_tokens: 123, completion_tokens: 77, total_tokens: 200 } });
      res.end('data: [DONE]\n\n');
    }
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
const errors = [];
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
    body: JSON.stringify({ active: 'lv', providers: [{ id: 'lv', name: 'Live mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'k', model: 'live-mock', useProxy: true, models: [], supportsTools: false, supportsVision: false, supportsAudio: false }] }),
  });

  const ctx = await browser.newContext();
  await ctx.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no welcome modal over the UI
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('tab1: ' + String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  /* ---------------- 1. a settings repaint must not detach the stream ------ */
  await page.click('#openSettings');
  await page.click('#settingsTabs button[data-tab="display"]');
  await page.click('#showStats');
  await page.click('#closeSettings');
  await page.fill('#input', 'hello');
  await page.click('#btnSend');
  await page.waitForSelector('.msg.assistant .typing', { timeout: 20000 });
  const initialStats = await page.locator('.msg.assistant .msg-stats').textContent();
  /\d+\.\d+s/.test(initialStats) ? ok('total stats are visible while the reply starts') : fail(`initial statistics: ${initialStats}`);
  await page.waitForFunction(() => (document.querySelector('.msg.assistant .content')?.textContent || '').length > 40, null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('.msg.assistant .msg-stats')?.textContent.includes('out ≈'), null, { timeout: 2000 });

  const before = await page.evaluate(() => {
    const el = document.querySelector('.msg.assistant');
    el.__mark = 1;
    return { len: (el.querySelector('.content')?.textContent || '').length };
  });

  // exactly what the user does: open settings, flip a display toggle, go back
  await page.click('#openSettings');
  await page.click('#settingsTabs button[data-tab="display"]');
  await page.click('#showTurnStats');
  await page.click('#closeSettings');
  await page.waitForSelector('.msg.assistant .msg-body:has(.run.live:not([open])) > .turn-stats', { timeout: 2000 });

  const after = await page.evaluate(() => {
    const el = document.querySelector('.msg.assistant');
    return {
      same: el?.__mark === 1,
      typed: !!document.querySelector('.msg.assistant .typing'),
      len: (el?.querySelector('.content')?.textContent || '').length,
    };
  });
  after.same ? ok('streaming bubble kept its DOM node across the settings repaint') : fail('the settings repaint rebuilt the streaming bubble — the stream now writes into a detached node');
  after.typed ? ok('typing indicator still shown after the repaint') : fail('typing indicator vanished after the repaint');
  after.len >= before.len ? ok(`reply still on screen after the repaint (${after.len} chars)`) : fail(`reply shrank across the repaint (${before.len} → ${after.len})`);

  await sleep(700); // the stream must carry on into the same node
  const growing = await page.evaluate(() => {
    const el = document.querySelector('.msg.assistant');
    return { same: el?.__mark === 1, len: (el?.querySelector('.content')?.textContent || '').length };
  });
  growing.same && growing.len > after.len
    ? ok('reply kept streaming into the same node after the repaint')
    : fail(`reply did not keep streaming after the repaint (${after.len} → ${growing.len})`);

  // let the turn finish so the chat is stored before the second tab opens
  await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && !document.querySelector('.msg.assistant .typing'), null, { timeout: 30000 });
  const finalStats = await page.locator('.msg.assistant .msg-stats').textContent();
  /in 123 · out 77 · \d+\.\d+s elapsed · 0\.5s decode · 160\.0 tok\/s/.test(finalStats)
    ? ok('finished stats use provider usage and decode speed from separate chunks')
    : fail(`finished statistics: ${finalStats}`);
  const finalRoundStats = await page.locator('.msg.assistant .turn-stats').textContent();
  finalRoundStats.includes('160.0 tok/s') ? ok('round stats use provider decode speed') : fail(`round statistics: ${finalRoundStats}`);
  await sleep(400); // debounced saveChats lands

  /* ---------------- 2. the second tab mirrors the running turn ------------ */
  const page2 = await ctx.newPage();
  page2.on('pageerror', (e) => errors.push('tab2: ' + String(e)));
  await page2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // boot finishes async (chats come out of IndexedDB) — wait for the stored chat
  // to be listed before any thread assertions
  await page2.waitForSelector('#chatList .chat-item', { timeout: 20000 });
  // the boot lands on a fresh draft (no chat is created) — open the stored one
  // explicitly, the way a user lands back on a conversation
  await page2.evaluate(() => {
    const item = [...document.querySelectorAll('#chatList .chat-item')]
      .sort((x, y) => x.querySelectorAll('.msg') - y.querySelectorAll('.msg')).at(-1);
    (item?.querySelector('.t') || item).click();
  });
  await page2.waitForSelector('.msg.assistant', { timeout: 20000 });

  const idle = await page2.evaluate(() => !!document.querySelector('.msg.assistant .typing'));
  idle ? fail('the idle chat already looks like it is streaming') : ok('second tab shows the finished chat as idle');

  await page.fill('#input', 'again');
  await page.click('#btnSend');

  await page2.waitForSelector('.msg.assistant .badge', { timeout: 20000 });
  const mirrored = await page2.evaluate(() => {
    const el = [...document.querySelectorAll('.msg.assistant')].pop();
    return {
      badge: el?.querySelector('.badge')?.textContent || '',
      len: (el?.textContent || '').length,
    };
  });
  /another tab/.test(mirrored.badge)
    ? ok('second tab marks the reply as running in another tab')
    : fail(`second tab badge reads "${mirrored.badge}"`);

  await sleep(800);
  const mirrored2 = await page2.evaluate(() => {
    const el = [...document.querySelectorAll('.msg.assistant')].pop();
    return { len: (el?.textContent || '').length, badge: !!el?.querySelector('.badge') };
  });
  mirrored2.len > mirrored.len
    ? ok('second tab shows the reply growing while the first tab streams')
    : fail(`second tab did not follow the stream (${mirrored.len} → ${mirrored2.len})`);

  await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && !document.querySelector('.msg.assistant .typing'), null, { timeout: 30000 });
  await page2.waitForFunction(() => {
    const el = [...document.querySelectorAll('.msg.assistant')].pop();
    return el && !el.querySelector('.badge') && (el.textContent || '').includes('streaming while the settings');
  }, null, { timeout: 20000 }).then(
    () => ok('second tab received the finished turn and dropped the running marker'),
    () => fail('second tab never received the finished turn'),
  ).catch(() => fail('second tab never received the finished turn'));

  /* ---------------- 3. a mirrored turn that did work is folded too --------
     The mirrored answer above has no tool calls, so it has nothing to fold.
     This one does: its reasoning and cards belong behind the same collapsed
     strip the running tab shows, and the same message must settle on the
     finished strip when the mirror stops reporting it as live. Driven from the
     modules — the fold, not the transport, is what is being checked. */
  const folded = await page2.evaluate(async () => {
    const st = await import('/js/state.js');
    const r = await import('/js/render.js');
    const m = {
      id: 'mirror-fold', role: 'assistant', content: '', thinking: '', files: [], toolCalls: [], ts: Date.now(),
      rounds: [
        { text: 'Looking that up', think: 'the user wants the time', calls: [{ id: 'k1', name: 'alarm__list', args: '{}', result: 'ok' }] },
        { text: 'Still writing', think: '', calls: [] },
      ],
      ms: 65000, remoteLive: true,
    };
    st.chat().messages.push(m);
    await r.renderThread();
    const last = () => [...document.querySelectorAll('.msg.assistant .msg-body')].pop();
    const body = last();
    const run = body.querySelector('.run');
    const snap = {
      live: !!body.querySelector('.run.live'),
      open: !!run?.open,
      label: run?.querySelector('summary .tlabel')?.textContent || '',
      icon: run?.querySelector('summary .ticon i')?.className || '',
      cards: run?.querySelectorAll('.run-inner > .tool-item').length ?? -1,
      answerOutside: [...body.querySelectorAll(':scope > .content')].some((x) => /Still writing/.test(x.textContent)),
    };
    const card = run.querySelector('.tool-item');
    card.querySelector('summary').click();
    m.rounds[0].calls[0].result = 'updated result';
    m.rounds[0].calls.push({ id: 'k2', name: 'alarm__list', args: '{}' });
    m.rounds[1].text += ' now';
    const patched = r.renderLiveProgress(st.chat().id, m.id);
    snap.progress = {
      patched,
      sameCard: card === last().querySelector('.tool-item'),
      open: card.open,
      result: card.querySelector('.out pre').textContent,
      cards: run.querySelectorAll('.run-inner > .tool-item').length,
    };
    m.remoteLive = false; // the turn ended in the tab that was running it
    await r.renderThread();
    const done = last().querySelector('.run');
    snap.after = { live: !!last().querySelector('.run.live'), label: done?.querySelector('summary .tlabel')?.textContent || '' };
    return snap;
  });
  folded.live && !folded.open
    ? ok('a mirrored turn with work folds it behind a collapsed strip')
    : fail(`mirrored turn is not folded (live=${folded.live}, open=${folded.open})`);
  folded.label === 'Working… 1m 05s · 1 tool call'
    ? ok(`the mirrored strip carries the working indicator ("${folded.label}")`)
    : fail(`mirrored strip reads "${folded.label}"`);
  folded.icon.includes('loader-4') ? ok('the mirrored strip shows the spinner') : fail('mirrored icon: ' + folded.icon);
  folded.cards === 1 ? ok('the mirrored cards are inside the fold') : fail(`cards inside the mirrored fold: ${folded.cards}`);
  folded.answerOutside ? ok('the mirrored answer stays outside the fold') : fail('the mirrored answer was folded away');
  folded.progress.patched && folded.progress.sameCard && folded.progress.open
    && folded.progress.result === 'updated result' && folded.progress.cards === 2
    ? ok('mirrored tool progress updates the existing expanded card and adds new calls')
    : fail(`mirrored tool progress: ${JSON.stringify(folded.progress)}`);
  !folded.after.live && folded.after.label === 'Completed in 1m 05s · 2 tool calls'
    ? ok(`the mirrored strip settles on the finished figures ("${folded.after.label}")`)
    : fail(`mirrored strip did not settle: live=${folded.after.live} "${folded.after.label}"`);

  // Opening live work follows new thinking, without closing blocks the reader
  // has explicitly opened; scrolling away suspends that automatic behavior.
  const follow = await page.evaluate(async () => {
    const st = await import('/js/state.js');
    const r = await import('/js/render.js');
    const m = { id: 'follow-test', role: 'assistant', content: '', thinking: '', files: [], toolCalls: [], ts: Date.now() };
    st.chat().messages.push(m);
    r.renderThread();
    const view = r.mountMessage(m, st.chat().id);
    view.think('first reasoning');
    const run = view.node.querySelector('.run');
    run.querySelector('summary').click();
    const first = run.querySelector('.thinking');
    const opened = first.open;
    view.think('\n' + Array.from({ length: 100 }, (_, i) => `reasoning line ${i}`).join('\n'));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const pre = first.querySelector('pre');
    const followsText = pre.scrollHeight > pre.clientHeight && pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 4;
    // A scroll event from the previous pin can arrive after another layout grows the block.
    pre.firstChild.appendData('\n' + 'late layout\n'.repeat(30));
    pre.dispatchEvent(new Event('scroll'));
    view.think('\ntext after the queued scroll');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const ignoresPinScroll = pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 4;
    pre.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    pre.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 80));
    view.think('\nanother line');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const respectsScroll = pre.scrollTop === 0;
    r.setStickToBottom(true);
    view.think('\nlast chunk before the next round');
    view.endSeg();
    const flushedRound = pre.textContent.endsWith('\nlast chunk before the next round');
    view.newSeg();
    view.think('second reasoning');
    const second = run.querySelectorAll('.thinking')[1];
    const advanced = !first.open && second.open;
    first.querySelector('summary').click();
    view.endSeg();
    view.newSeg();
    view.think('third reasoning');
    const third = run.querySelectorAll('.thinking')[2];
    const manualKept = first.open && !second.open && third.open;
    const card = view.addToolCard({ id: 'follow-tool', name: 'test', args: '{}' });
    const tool = run.querySelector('.tool-item');
    tool.open = true;
    card.set({ content: 'done' });
    const toolKept = run.querySelector('.tool-item').open;
    r.setStickToBottom(false);
    view.newSeg();
    view.think('fourth reasoning');
    const fourth = run.querySelectorAll('.thinking')[3];
    const stopped = !fourth.open && third.open;
    run.querySelector('summary').click();
    run.querySelector('summary').click();
    const stillReading = run.open && !fourth.open && third.open && !document.getElementById('thread').classList.contains('follow-latest');
    view.rewind();
    view.think('replacement reasoning');
    view.finish();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const finalText = run.querySelector('.thinking:last-child pre').textContent;
    const finished = run.open && third.open && !fourth.isConnected && finalText === 'replacement reasoning';
    return { opened, followsText, ignoresPinScroll, respectsScroll, flushedRound, advanced, manualKept, toolKept, stopped, stillReading, finished };
  });
  Object.values(follow).every(Boolean)
    ? ok('live work follows latest thinking and preserves open blocks on completion')
    : fail('live work follow: ' + JSON.stringify(follow));

  // the first tab must not have been disturbed by the mirroring
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  provider.close();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
