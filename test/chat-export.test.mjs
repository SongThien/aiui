/* The topbar export button: one chat leaves as a self-contained file — messages,
   thinking rounds, tool calls with results, and the media bytes themselves (the
   all-chats export in Settings keeps media as references, because the bytes live
   in this browser's store). Import puts those bytes back under the exact ids the
   chat quotes, so aiui-media:// links resolve on the other machine too, and the
   plain chat-array import keeps working unchanged.
   Run: node test/chat-export.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8131;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-chat-export-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a 1x1 red PNG — small enough to store, real enough to have bytes
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
fs.writeFileSync(path.join(TMP, 'dot.png'), PNG);

const REPLY = 'export mock reply';
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'exp-mock' }] }));
  }
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'no tokenizer here' } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const queue = [{ content: REPLY + ' ' }, { finish_reason: 'stop' }];
  const t = setInterval(() => {
    if (queue.length) sse(res, { choices: [{ delta: queue.shift() }] });
    else { clearInterval(t); res.end('data: [DONE]\n\n'); }
  }, 30);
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
    body: JSON.stringify({ active: 'exp', providers: [{ id: 'exp', name: 'Export mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'sk-secret', model: 'exp-mock', useProxy: true, models: [], supportsTools: false, supportsVision: true, supportsAudio: false }] }),
  });

  /* ---- send one message with an attachment, then export the chat ---- */
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('  [console.' + m.type() + ']', m.text().slice(0, 300)); });
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // boot finishes async (chats come out of IndexedDB); wait for the sidebar card
  // so the module wiring is up before anything is clicked or set
  await page.waitForSelector('#chatList .chat-item, #chatList .chat-empty', { timeout: 15000 });

  await page.setInputFiles('#filePick', { name: 'dot.png', mimeType: 'image/png', buffer: PNG });
  await page.waitForSelector('#attachments .att'); // the attach landed before we send
  await page.fill('#input', 'export me');
  await page.click('#btnSend');
  // Wait for the attachment to be consumed and the streamed reply to finish.
  await page.waitForFunction(() => !document.querySelector('#attachments .att'), null, { timeout: 10000 }); // send() consumed the pending list
  await page.waitForSelector('.msg.user', { timeout: 10000 });
  try {
    await page.waitForFunction(() => (document.querySelector('.msg.assistant')?.textContent || '').includes('export mock reply'), null, { timeout: 10000 });
  } catch {
    const body = await page.evaluate(() => ({ thread: document.querySelector('#thread')?.textContent?.slice(0, 500), notice: document.querySelector('.notice')?.textContent }));
    console.log('  [debug]', JSON.stringify(body));
    throw new Error('assistant reply never appeared');
  }
  await page.locator('#btnStop').waitFor({ state: 'hidden', timeout: 20000 });

  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#exportChat')]);
  const file = path.join(TMP, 'exported.json');
  await dl.saveAs(file);
  const out = JSON.parse(fs.readFileSync(file, 'utf8'));
  out.kind === 'chat-export' && out.app === 'aiui' && out.version === 1 ? ok('the file is an aiui chat-export') : fail(`wrong wrapper: ${out.kind}/${out.app}/${out.version}`);
  dl.suggestedFilename().startsWith('aiui-chat-') && dl.suggestedFilename().endsWith('.json') ? ok(`download named "${dl.suggestedFilename()}"`) : fail('unexpected download name: ' + dl.suggestedFilename());
  out.chat?.messages?.length === 2 ? ok('the chat itself rides along (2 messages)') : fail(`chat messages: ${out.chat?.messages?.length}`);
  const aMsg = out.chat.messages.find((m) => m.role === 'assistant');
  aMsg?.rounds?.length === 1 && (aMsg.content || '').includes(REPLY)
    ? ok('the assistant turn replays from its round (text kept)')
    : fail(`assistant turn shape: rounds=${aMsg?.rounds?.length} content="${aMsg?.content}"`);
  const refId = out.chat.messages.find((m) => m.role === 'user')?.media?.[0]?.id;
  out.media?.length === 1 && out.media[0].id === refId && /^data:image\/png;base64,/.test(out.media[0].dataUrl || '')
    ? ok('the stored media part is packed in under its reference id')
    : fail(`media in file: ${JSON.stringify({ n: out.media?.length, id: out.media?.[0]?.id, ref: refId })}`);
  out.provider?.model === 'exp-mock' && !('apiKey' in (out.provider || {})) && !JSON.stringify(out).includes('sk-secret')
    ? ok('the provider rides along as name+model only — no key in the file')
    : fail('provider metadata leaked or missing');
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
  await page.close();

  /* ---- a fresh browser imports the file: chat + media bytes come back ---- */
  const page2 = await (await browser.newContext({ acceptDownloads: true })).newPage();
  page2.on('pageerror', (e) => errors.push(String(e)));
  await page2.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('#chatList .chat-item, #chatList .chat-empty', { timeout: 15000 });
  await page2.click('#openSettings');
  await page2.click('[data-tab="io"]');
  await page2.setInputFiles('#importChats', file);
  await page2.waitForFunction(() => (document.querySelector('#ioChatsStatus')?.textContent || '').includes('1 chats added'), null, { timeout: 10000 })
    ? ok('import reports the chat added') : fail('import status never confirmed: ' + await page2.textContent('#ioChatsStatus'));
  const status = await page2.textContent('#ioChatsStatus');
  status.includes('1 media parts restored') ? ok('the media part is restored with it') : fail('media restore not reported: ' + status);
  await page2.click('#closeSettings');

  const rec = await page2.evaluate(async (id) => new Promise((resolve) => {
    const rq = indexedDB.open('aiui-media', 1);
    rq.onsuccess = () => {
      const tx = rq.result.transaction(['mediaMeta', 'mediaBlob'], 'readonly');
      const meta = tx.objectStore('mediaMeta').get(id);
      const blob = tx.objectStore('mediaBlob').get(id);
      tx.oncomplete = () => resolve({ meta: meta.result || null, data: (blob.result || {}).data || null });
      tx.onerror = () => resolve(null);
    };
    rq.onerror = () => resolve(null);
  }), refId);
  rec?.meta?.id === refId && /^data:image\/png;base64,/.test(rec.data || '')
    ? ok('the bytes sit back in the media store under the very same id')
    : fail(`media after import: ${JSON.stringify({ id: rec?.meta?.id, ref: refId, hasData: !!rec?.data })}`);

  await page2.evaluate(() => {
    const t = [...document.querySelectorAll('#chatList .chat-item .t')].find((el) => el.textContent.includes('export me'));
    t.click();
  });
  await page2.waitForFunction(() => (document.querySelector('#thread')?.textContent || '').includes('export mock reply'), null, { timeout: 10000 });
  const img = await page2.$('.msg.user .pics img');
  img ? ok('the imported chat opens and paints its attachment') : fail('the imported attachment does not render');

  /* ---- the plain chat-array import (Settings) still works unchanged ---- */
  const arrFile = path.join(TMP, 'array.json');
  fs.writeFileSync(arrFile, JSON.stringify([{ id: 'arrchat', title: 'array import', messages: [{ id: 'm1', role: 'user', content: 'hi', ts: Date.now() }] }]));
  await page2.click('#openSettings');
  await page2.click('[data-tab="io"]');
  await page2.setInputFiles('#importChats', arrFile);
  await page2.waitForFunction(() => (document.querySelector('#ioChatsStatus')?.textContent || '').includes('1 chats added, 0 replaced.'), null, { timeout: 10000 })
    ? ok('the plain chat-array import keeps its old behaviour') : fail('array import broke');
  await page2.click('#closeSettings');
  const listed = await page2.evaluate(() => [...document.querySelectorAll('#chatList .chat-item .t')].some((el) => el.textContent.includes('array import')));
  listed ? ok('the array-imported chat is in the sidebar') : fail('array-imported chat missing from the sidebar');
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors across both contexts');
} finally {
  await browser.close().catch(() => {});
  provider.close();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
