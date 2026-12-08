/* The settings "Delete all" button is the sweep the rewinds never do: every
   chat, its canvas document (the one record in this browser) and the whole
   media store — including the parts no chat references anymore, which
   regenerate/delete/edit leave behind on purpose.
   Run: node test/cleanup.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5183;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-cleanup-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' : ''}${extra}`);
  if (!cond) failures++;
};

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', (c) => (slog += c));
srv.stderr.on('data', (c) => (slog += c));

const waitUp = async (url) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error('server died:\n' + slog);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server never came up:\n' + slog);
};

const browser = await chromium.launch();
try {
  await waitUp(`${BASE}/api/mcp`);
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.stack || e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);

  // two real chats — the canvas sweep works chat by chat
  const ids = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    state.startChat();
    state.startChat();
    return state.chats.map((c) => c.id);
  });
  ok('chats exist', ids.length >= 2, `got ${ids.length}`);

  // media for each chat plus one part no chat references anymore (what a rewind
  // leaves behind), and a canvas document per chat in this browser + the server.
  // Distinct colors: the store dedupes by fingerprint, identical bytes would
  // collapse into one shared record.
  const seeded = await page.evaluate(async (ids) => {
    const media = await import('/js/media.js');
    const store = await import('/js/canvas-store.js');
    const px = (color) => {
      const k = document.createElement('canvas');
      k.width = 2; k.height = 2;
      const g = k.getContext('2d');
      g.fillStyle = color;
      g.fillRect(0, 0, 2, 2);
      return k.toDataURL('image/png');
    };
    const put = async (chatId, color) => (await media.mediaPut({ kind: 'image', mime: 'image/png', name: 'shot.png', dataUrl: px(color) }, { chatId }))?.id || '';
    const seed = {
      a: await put(ids[0], '#ff0000'),
      b: await put(ids[1], '#00ff00'),
      orphan: await put('', '#0000ff'),
    };
    await store.canvasDocPut(ids[0], { content: '<p>doc a</p>', type: 'html' });
    await store.canvasDocPut(ids[1], { content: '<p>doc b</p>', type: 'html' });
    return seed;
  }, ids);
  ok('media seeded for both chats and one orphan', !!seeded.a && !!seeded.b && !!seeded.orphan && new Set(Object.values(seeded)).size === 3);

  const putSrv = await fetch(`${BASE}/api/canvas`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: ids[0], content: '<p>server a</p>' }),
  });
  ok('the server keeps no canvas of its own (no write route)', [404, 405].includes(putSrv.status), String(putSrv.status));

  // the button itself, confirm accepted like a real click would
  let confirmText = '';
  page.on('dialog', async (d) => { confirmText = d.message(); await d.accept(); });
  await page.evaluate(async () => {
    const s = await import('/js/settings.js');
    s.openSettings();
    s.openSettingsTab('io');
  });
  await page.click('#deleteChats');
  await page.waitForFunction(() => document.getElementById('ioChatsStatus')?.textContent.includes('deleted'), null, { timeout: 15000 });

  ok('confirm names the media too', /stored media/.test(confirmText), JSON.stringify(confirmText));

  const after = await page.evaluate(async ({ ids, seeded }) => {
    const media = await import('/js/media.js');
    const store = await import('/js/canvas-store.js');
    const state = await import('/js/state.js');
    return {
      chats: state.chats.length,
      active: state.activeId,
      mediaA: !!(await media.mediaGet(seeded.a)),
      mediaB: !!(await media.mediaGet(seeded.b)),
      mediaOrphan: !!(await media.mediaGet(seeded.orphan)),
      docA: !!(await store.canvasDocGet(ids[0])),
      docB: !!(await store.canvasDocGet(ids[1])),
    };
  }, { ids, seeded });
  ok('only a draft remains — no empty chat in history', after.chats === 0 && after.active === null, `chats ${after.chats}`);
  ok('chat a media deleted', !after.mediaA);
  ok('chat b media deleted', !after.mediaB);
  ok('orphan media deleted (the part rewinds leave behind)', !after.mediaOrphan);
  ok('chat a canvas document deleted', !after.docA);
  ok('chat b canvas document deleted', !after.docB);

  ok('the server has no canvas folder to clean', !existsSync(join(TMP, 'canvases')));

  ok('no page errors', errors.length === 0, errors[0] || '');
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill();
}
console.log(failures ? `${failures} cleanup check(s) failed` : 'all cleanup checks passed');
process.exit(failures ? 1 : 0);
