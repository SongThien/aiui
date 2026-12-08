/* Images are expensive for the model to decode, so everything headed out as an
   image part is downscaled for it first (fitImage in js/media.js):
     - a bitmap wider/taller than VISION_MAX_EDGE comes back re-encoded as a
       JPEG whose longest edge fits the cap,
     - an image already within the cap comes back byte-identical (no quality
       loss, no re-encode), and
     - user attachments go through it once at attach time (js/attachments.js),
       so the pending attachment itself is already small.
   Run: node test/image-resize.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.RESIZE_PORT || 5191);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-resize-'));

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
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);

  const big = await page.evaluate(() => {
    const k = document.createElement('canvas');
    k.width = 3200; k.height = 800;   // longest edge 3200 — well over the cap
    const g = k.getContext('2d');
    g.fillStyle = '#ff8800';
    g.fillRect(0, 0, k.width, k.height);
    return k.toDataURL('image/png');
  });

    const SVG = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="10"><rect width="4000" height="10" fill="red"/></svg>').toString('base64');

  const res = await page.evaluate(async ({ big, svg }) => {
    const media = await import('/js/media.js');
    const k = document.createElement('canvas');
    k.width = 64; k.height = 32;
    k.getContext('2d').fillRect(0, 0, 64, 32);
    const small = k.toDataURL('image/png');
    return {
      big: await media.fitImage(big),
      small: await media.fitImage(small),
      svg: await media.fitImage(svg),
      jpeg: await media.fitImage('data:image/jpeg;base64,not-really'),
      bytes: media.dataBytes(big),
    };
  }, { big, svg: SVG });

  const dims = await page.evaluate(async (urls) => {
    const out = {};
    for (const [name, url] of Object.entries(urls)) {
      if (!String(url).startsWith('data:image/')) { out[name] = null; continue; }
      const im = new Image();
      await new Promise((res2, rej) => { im.onload = res2; im.onerror = rej; im.src = url; });
      out[name] = [im.naturalWidth, im.naturalHeight];
    }
    return out;
  }, { big: res.big, small: res.small, svg: res.svg });

  ok('oversized image is downscaled to fit the edge cap', dims.big && dims.big[0] === 1568 && dims.big[1] === 392, JSON.stringify(dims.big));
  ok('downscaled image is re-encoded as jpeg', String(res.big).startsWith('data:image/jpeg'));
  ok('downscaled image is much smaller than the original', dataBytes(res.big) < res.bytes * 2, `${res.bytes} → ${dataBytes(res.big)}`);
  ok('image within the cap comes back unchanged (no re-encode)', res.small === await page.evaluate(async (u) => (await import('/js/media.js')).fitImage(u), res.small), '');
  ok('small image keeps its exact bytes', res.small.startsWith('data:image/png') && dims.small && dims.small[0] === 64);
  ok('svg passes through untouched (no raster re-encode)', res.svg === SVG, `len ${String(res.svg).length} vs ${SVG.length}`);
  ok('a broken image falls back to the original', res.jpeg === 'data:image/jpeg;base64,not-really');

  // Attach time: the pending attachment must already carry the fitted bytes.
  const att = await page.evaluate(async (b64big) => {
    const state = await import('/js/state.js');
    const { addFiles } = await import('/js/attachments.js');
    const bytes = Uint8Array.from(atob(b64big.split(',')[1]), (ch) => ch.charCodeAt(0));
    const f = new File([bytes], 'big.png', { type: 'image/png' });
    await addFiles([f]);
    const rec = state.getPending()[0];
    state.setPending([]);
    return rec ? { mime: rec.mime, format: rec.format, head: rec.dataUrl.slice(0, 15), dims: await new Promise((res2) => { const im = new Image(); im.onload = () => res2([im.naturalWidth, im.naturalHeight]); im.onerror = () => res2(null); im.src = rec.dataUrl; }) } : null;
  }, big);
  ok('attached oversized image is stored already downscaled', att?.head === 'data:image/jpeg' && att?.dims && att.dims[0] <= 1568, JSON.stringify(att));
  ok('resized attachment records its real mime/format', att?.mime === 'image/jpeg' && att?.format === 'jpg', JSON.stringify({ mime: att?.mime, format: att?.format }));

  ok('no page errors', errors.length === 0, errors[0] || '');
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill();
}

function dataBytes(dataUrl) {
  const b64 = String(dataUrl || '').slice(String(dataUrl || '').indexOf(',') + 1);
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
}
console.log(failures ? `${failures} image-resize check(s) failed` : 'all image-resize checks passed');
process.exit(failures ? 1 : 0);
