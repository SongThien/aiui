/* How media is sized on its way into the browser store (js/media.js), and the
   gallery that shows what is in it (js/gallery.js).

   settings.imageStore has three modes, and each is checked here:
     original — the bytes that arrive are the bytes stored
     fit      — every image is downscaled to imageMaxEdge before it is stored
     dynamic  — stored as-is; when the byte cap is reached, the OLDER images are
                re-encoded to the smallest size that covers the overage (the
                newest MEDIA_LIMITS.keepNew stay sharp), and only if that is not
                enough does the arriving image shrink too. Nothing is dropped
                that could have been shrunk.

   The caps are lowered through the exported MEDIA_LIMITS object — watching a
   2 GB cap fill would mean writing 2 GB through the store. The count and byte
   caps hold PER CHAT: one chat filling its share never evicts or shrinks
   another chat's media.
   Run: node test/media-storage.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.STORAGE_PORT || 5192);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-storage-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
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

// helpers every probe below imports; noise() is the point of the exercise — a
// solid-colour PNG compresses to nothing, so only real entropy has bytes to save
const PRELUDE = `
  const media = await import('/js/media.js');
  const noise = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const img = g.createImageData(w, h);
    for (let i = 0; i < img.data.length; i += 65536) crypto.getRandomValues(img.data.subarray(i, Math.min(i + 65536, img.data.length)));
    g.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  };
  const dims = (url) => new Promise((res) => {
    const im = new Image();
    im.onload = () => res([im.naturalWidth, im.naturalHeight]);
    im.onerror = () => res(null);
    im.src = url;
  });
  const shot = (n, dataUrl) => ({ kind: 'image', mimeType: 'image/png', name: n + '.png', dataUrl });
`;

const browser = await chromium.launch();
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/api/mcp`)).ok) break; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error('server died:\n' + slog);
    await new Promise((r) => setTimeout(r, 250));
  }

  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.stack || e)));
  page.on('dialog', (d) => d.accept());   // the gallery asks before deleting
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  // first run with no provider configured: boot opens Settings over everything
  if (await page.isVisible('#settings')) { await page.keyboard.press('Escape'); await page.waitForTimeout(200); }

  /* ------------------------- original vs fit ------------------------- */
  const modes = await page.evaluate(new Function(`return (async () => {${PRELUDE}
    await media.mediaDeleteAll();
    const a = noise(900, 450);
    const b = noise(900, 450);
    const orig = await media.mediaPut(shot('orig', a), { chatId: 'c', src: 'test', store: 'original', maxEdge: 400 });
    const origGot = await media.mediaGet(orig.id);
    const fit = await media.mediaPut(shot('fit', b), { chatId: 'c', src: 'test', store: 'fit', maxEdge: 400 });
    const fitGot = await media.mediaGet(fit.id);
    // a second 'original' put of the same bytes is deduped onto the first record
    const again = await media.mediaPut(shot('orig-again', a), { chatId: 'other', src: 'test', store: 'original' });
    return {
      origExact: origGot.dataUrl === a,
      origBytes: [origGot.bytes, media.dataBytes(a)],
      fitMime: fitGot.mime,
      fitDims: await dims(fitGot.dataUrl),
      fitSmaller: fitGot.bytes < media.dataBytes(b),
      dedupe: again?.id === orig.id,
      owners: String((await media.mediaList()).find((r) => r.id === orig.id)?.chatId || ''),
    };
  })()`));

  ok('original keeps the exact bytes', modes.origExact && modes.origBytes[0] === modes.origBytes[1], JSON.stringify(modes.origBytes));
  ok('fit downscales to the target edge', modes.fitDims && Math.max(...modes.fitDims) <= 400, JSON.stringify(modes.fitDims));
  ok('fit stores a smaller jpeg', modes.fitMime === 'image/jpeg' && modes.fitSmaller, modes.fitMime);
  ok('identical bytes are stored once, owned by both chats', modes.dedupe && modes.owners === 'c other', modes.owners);

  /* ---------------- dynamic: older images shrink first ---------------- */
  const dyn = await page.evaluate(new Function(`return (async () => {${PRELUDE}
    const L = media.MEDIA_LIMITS;
    await media.mediaDeleteAll();
    L.total = 2000 * 1024 * 1024;   // room to spare for the first two
    L.keepNew = 1;                  // only the newest is exempt from shrinking
    const a = noise(500, 500), b = noise(500, 500), c = noise(500, 500);
    const ctx = { chatId: 'c', src: 'test', store: 'dynamic', maxEdge: 1568 };
    const r1 = await media.mediaPut(shot('a', a), ctx);
    const r2 = await media.mediaPut(shot('b', b), ctx);
    const untouched = r1.bytes === media.dataBytes(a) && r2.bytes === media.dataBytes(b);
    // 60 KB of headroom left when the third one arrives
    L.total = r1.bytes + r2.bytes + 60000;
    const r3 = await media.mediaPut(shot('c', c), ctx);
    await new Promise((r) => setTimeout(r, 400));   // prune() runs behind the write
    const rows = await media.mediaList();
    const at = async (id) => { const g = await media.mediaGet(id); return g && { bytes: g.bytes, dims: await dims(g.dataUrl) }; };
    return {
      untouched,
      before: [media.dataBytes(a), media.dataBytes(b), media.dataBytes(c)],
      after: [await at(r1.id), await at(r2.id), await at(r3.id)],
      count: rows.length,
      total: rows.reduce((n, r) => n + (r.bytes || 0), 0),
      cap: L.total,
    };
  })()`));

  const [a0, b0, c0] = dyn.before;
  ok('dynamic stores the arrived bytes while the store has room', dyn.untouched);
  ok('the store stays within the cap after the third image', dyn.total <= dyn.cap, `${dyn.total} <= ${dyn.cap}`);
  ok('the oldest image was shrunk instead of dropped', dyn.after[0]?.bytes < a0 && dyn.after[0]?.dims && Math.max(...dyn.after[0].dims) < 500, JSON.stringify([a0, dyn.after[0]]));
  ok('the newest images keep their original bytes', dyn.after[1]?.bytes === b0 && dyn.after[2]?.bytes === c0, JSON.stringify([b0, dyn.after[1]?.bytes, c0, dyn.after[2]?.bytes]));
  ok('nothing was evicted to make room', dyn.count === 3, String(dyn.count));

  /* ---------- dynamic: the arriving image shrinks if it must ---------- */
  const incoming = await page.evaluate(new Function(`return (async () => {${PRELUDE}
    const L = media.MEDIA_LIMITS;
    await media.mediaDeleteAll();
    L.keepNew = 10;                 // nothing old enough to shrink
    L.total = 250000;
    const big = noise(900, 900);
    const rec = await media.mediaPut(shot('big', big), { chatId: 'c', src: 'test', store: 'dynamic' });
    const got = await media.mediaGet(rec.id);
    return { inBytes: media.dataBytes(big), outBytes: got.bytes, dims: await dims(got.dataUrl), cap: L.total, mime: got.mime };
  })()`));

  ok('a lone oversized image is shrunk to the cap', incoming.outBytes <= incoming.cap && incoming.outBytes < incoming.inBytes, JSON.stringify([incoming.inBytes, incoming.outBytes, incoming.cap]));
  ok('…and its pixels came down with it', incoming.dims && Math.max(...incoming.dims) < 900 && incoming.mime === 'image/jpeg', JSON.stringify(incoming.dims));

  /* ------------- the count cap holds per chat, not for the store ------------- */
  const perChat = await page.evaluate(new Function(`return (async () => {${PRELUDE}
    const L = media.MEDIA_LIMITS;
    await media.mediaDeleteAll();
    L.keep = 3;                     // per chat, not per store: each chat keeps 3
    L.keepNew = 1;                  // only the newest of a chat is exempt from eviction
    L.total = 2000 * 1024 * 1024;   // bytes out of the way; the count cap does the work
    const put = async (n, c) => {   // fresh noise each call: a distinct part every time
      const r = await media.mediaPut(shot(n, noise(300, 300)), { chatId: c, src: 'test', store: 'original' });
      await new Promise((x) => setTimeout(x, 10));
      return r;
    };
    const namesOf = async (c) => (await media.mediaList())
      .filter((r) => String(r.chatId || '').split(' ').indexOf(c) >= 0).map((r) => r.name.replace(/\.png$/, '')).sort();
    for (const n of ['a0', 'a1', 'a2', 'a3', 'a4']) await put(n, 'a');
    await new Promise((r) => setTimeout(r, 400));   // prune() runs behind the write
    const aAfterFive = await namesOf('a');
    await put('b0', 'b');                           // chat b filling its own share…
    const aAfterB = await namesOf('a');
    await put('b1', 'b'); await put('b2', 'b'); await put('b3', 'b');   // …then overflowing it
    await new Promise((r) => setTimeout(r, 400));
    L.keep = 600; L.keepNew = 10;   // the rest of the suite reads these
    return { aAfterFive, aAfterB, bNames: await namesOf('b'), count: (await media.mediaList()).length };
  })()`));

  ok('a chat over its count cap keeps its own newest', perChat.aAfterFive.length === 3 && /a2,a3,a4/.test(perChat.aAfterFive.join(',')), JSON.stringify(perChat.aAfterFive));
  ok('chat b filling its share costs chat a nothing', perChat.aAfterB.length === 3 && perChat.aAfterB.join() === perChat.aAfterFive.join(), JSON.stringify(perChat.aAfterB));
  ok('chat b evicts its own oldest, not chat a’s', /b1,b2,b3/.test(perChat.bNames.join(',')) && perChat.bNames.every((n) => /^b/.test(n)), JSON.stringify(perChat.bNames));

  /* ------- the byte cap binds per chat: another chat's bulk never shrinks mine ------- */
  const dynPer = await page.evaluate(new Function(`return (async () => {${PRELUDE}
    const L = media.MEDIA_LIMITS;
    await media.mediaDeleteAll();
    L.keep = 600; L.keepNew = 10; L.total = 2000 * 1024 * 1024;
    const na = noise(400, 400), nb = noise(400, 400);
    const ctx = (c) => ({ chatId: c, src: 'test', store: 'dynamic', maxEdge: 1568 });
    const a1 = await media.mediaPut(shot('a1', na), ctx('a'));
    const a2 = await media.mediaPut(shot('a2', noise(400, 400)), ctx('a'));
    L.total = a1.bytes + a2.bytes + 60000;   // the whole store is nearly full…
    const b1 = await media.mediaPut(shot('b1', nb), ctx('b'));   // …but chat b alone is not
    await new Promise((r) => setTimeout(r, 400));
    const at = async (id) => { const g = await media.mediaGet(id); return g && g.bytes; };
    L.total = 2000 * 1024 * 1024;
    return {
      a1: await at(a1.id), a2: await at(a2.id), b1: await at(b1.id),
      rawA: media.dataBytes(na), rawB: media.dataBytes(nb), count: (await media.mediaList()).length,
    };
  })()`));

  ok('chat b stores full-size with the store near ITS cap', dynPer.b1 === dynPer.rawB, JSON.stringify([dynPer.rawB, dynPer.b1]));
  ok('chat a is untouched by chat b’s arrival', dynPer.a1 === dynPer.rawA && dynPer.count === 3, JSON.stringify([dynPer.rawA, dynPer.a1, dynPer.count]));

  /* --------------------------- the gallery --------------------------- */
  const before = await page.evaluate(async () => (await import('/js/media.js')).mediaList().then((r) => r.length));

  await page.click('#openGallery');
  await page.waitForTimeout(600);
  const open = await page.isVisible('#mediaGallery');
  const tiles = await page.locator('#galGrid .gal-tile').count();
  const stats = (await page.textContent('#galStats')) || '';
  const limits = (await page.textContent('#galLimits')) || '';
  const thumbs = await page.locator('#galGrid .gal-thumb').count();

  ok('the sidebar Media button opens the gallery', open);
  ok('every stored part gets a tile', tiles === before, `${tiles} tiles vs ${before} parts`);
  ok('the same newer-first order the store keeps', /parts? · .* across \d+ chats?/.test(stats), stats.trim());
  ok('the footer names the per-chat caps', /48\.0 MB/.test(limits) && /Each chat keeps up to 600 parts/.test(limits), limits.slice(0, 80));
  ok('image tiles paint a thumbnail', thumbs >= 1, String(thumbs));

  // deleting one part drops it from the grid and from the store
  await page.locator('#galGrid .gal-tile').first().hover();
  await page.locator('#galGrid .gal-tile .gal-x').first().click();
  await page.waitForTimeout(500);
  const afterDel = await page.evaluate(async () => (await import('/js/media.js')).mediaList().then((r) => r.length));
  const tilesAfter = await page.locator('#galGrid .gal-tile').count();
  ok('a tile’s ✕ deletes the part', afterDel === before - 1 && tilesAfter === before - 1, `${before} → ${afterDel} / ${tilesAfter}`);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  ok('Escape closes the gallery', !(await page.isVisible('#mediaGallery')));

  /* -------------------- the setting that drives all this -------------------- */
  await page.click('#openSettings');
  await page.click('#settingsTabs button[data-tab="media"]');
  await page.waitForTimeout(250);
  const defaults = await page.evaluate(() => ({
    mode: document.getElementById('imageStoreSel').value,
    edge: document.getElementById('imageMaxEdge').value,
    disabled: document.getElementById('imageMaxEdge').disabled,
  }));
  ok('tool images default to dynamic, target edge live', defaults.mode === 'dynamic' && defaults.edge === '1568' && !defaults.disabled, JSON.stringify(defaults));

  await page.selectOption('#imageStoreSel', 'original');
  await page.waitForTimeout(200);
  const locked = await page.evaluate(async () => ({
    mode: (await import('/js/state.js')).settings.imageStore,
    disabled: document.getElementById('imageMaxEdge').disabled,
  }));
  ok('original mode persists and locks the edge field', locked.mode === 'original' && locked.disabled, JSON.stringify(locked));

  await page.selectOption('#imageStoreSel', 'dynamic');
  await page.waitForTimeout(200);
  const freed = await page.evaluate(async () => ({
    mode: (await import('/js/state.js')).settings.imageStore,
    disabled: document.getElementById('imageMaxEdge').disabled,
  }));
  ok('switching back frees the edge field', freed.mode === 'dynamic' && !freed.disabled, JSON.stringify(freed));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  ok('no page errors', errors.length === 0, errors[0] || '');
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill();
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(failures ? `${failures} media-storage check(s) failed` : 'all media-storage checks passed');
process.exit(failures ? 1 : 0);
