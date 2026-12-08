/* URL routing: #c=<id> names the conversation. A reload lands on the same chat,
   sidebar switches update the hash, a pasted link to an existing chat opens it.
   A fresh chat is a draft: no id, no hash, no history entry — only sending the
   first message materializes it (an id, a sidebar card, a routed url), and an
   unknown id routes to that draft instead of creating an empty chat.
   Run: node test/url-route.test.mjs */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8137;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-url-route-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  // a provider so send() gets past the base-url guard (the endpoint itself is
  // never reached — materializing the chat happens before any request)
  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'ur', providers: [{ id: 'ur', name: 'Route mock', preset: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: '', useProxy: true, models: [] }] }),
  });

  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.querySelector('#thread .empty'), null, { timeout: 15000 });
  (await page.evaluate(() => location.hash)) === ''
    ? ok('boot without an id lands on a draft: no chat is created, no id in the url')
    : fail(`boot named a url for an empty chat: ${await page.evaluate(() => location.hash)}`);
  (await page.evaluate(() => document.querySelectorAll('#chatList .chat-item').length)) === 0
    ? ok('the draft is not in the history')
    : fail('the empty draft leaked into the history');

  await page.click('#newChat');
  await sleep(200);
  (await page.evaluate(() => location.hash)) === '' && (await page.evaluate(() => document.querySelectorAll('#chatList .chat-item').length)) === 0
    ? ok('New chat again: still a draft, still nothing stored')
    : fail('the New-chat button created a real chat');

  // sending the first message is what mints the id
  await page.fill('#input', 'first conv opener');
  await page.click('#btnSend');
  await page.waitForFunction(() => /^#c=\w+/.test(location.hash), null, { timeout: 20000 });
  const id1 = (await page.evaluate(() => location.hash)).slice(3);
  await page.waitForFunction(() => [...document.querySelectorAll('#chatList .chat-item .t')].some((t) => t.textContent.includes('first conv')), null, { timeout: 10000 });
  ok('the first send materializes the chat: an id in the url and a history entry');

  // a second real chat, seeded the same way a user would
  await page.click('#newChat');
  await page.fill('#input', 'second conv opener');
  await page.click('#btnSend');
  await page.waitForFunction((prev) => /^#c=\w+/.test(location.hash) && location.hash !== '#c=' + prev, id1, { timeout: 20000 });
  const id2 = (await page.evaluate(() => location.hash)).slice(3);
  await page.waitForFunction(() => document.querySelectorAll('#chatList .chat-item').length === 2, null, { timeout: 10000 });
  ok('a second chat gets its own id in the url');

  // switch via the sidebar: the hash follows
  await page.evaluate((id) => {
    const item = [...document.querySelectorAll('#chatList .chat-item')].find((el) => el.textContent.includes('first conv'));
    item.querySelector('.t').click();
  }, id1);
  await page.waitForFunction((id) => location.hash === '#c=' + id, id1, { timeout: 10000 });
  ok('switching chats updates the url');

  // reload lands on the same conversation (the debounced chat write is given a
  // beat to land — the two sends' saves are 200 ms apart)
  await page.waitForTimeout(500);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#chatList .chat-item').length === 2, null, { timeout: 20000 });
  (await page.evaluate(() => location.hash)) === '#c=' + id1 ? ok('a reload lands on the same conversation') : fail('reload lost the routed chat');
  ok('reload kept both chats');

  // an unknown id routes to the draft — no id is minted, the hash is cleared
  await page.goto(BASE + '/#c=bogus123', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.querySelector('#thread .empty'), null, { timeout: 15000 });
  (await page.evaluate(() => location.hash)) === '' && (await page.evaluate(() => document.querySelectorAll('#chatList .chat-item').length)) === 2
    ? ok('an unknown id routes to a draft: no id minted, history untouched')
    : fail(`unknown id did not land on a clean draft (hash: ${await page.evaluate(() => location.hash)})`);

  // a pasted link to an existing chat opens it
  await page.goto(BASE + '/#c=' + id2, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((id) => location.hash === '#c=' + id, id2, { timeout: 15000 });
  ok('a shared link to an existing chat opens it');

  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
