/* A tool returns a picture, the chat stores it in the browser's media store and
   hands the model an `aiui-media://<id>` reference, and the model quotes that
   reference into a canvas document. The canvas runs in a sandboxed, opaque-origin
   frame, which cannot load the app's blob: URLs and whose CSP has no rule for the
   custom scheme — so the reference used to render as a broken image. It must be
   inlined from the store instead, in every path that paints a canvas:
   the live preview frame (html and markdown), and the rasterizer the image
   engine / `canvas__render` share.
   Run: node test/canvas-media.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.CANVAS_MEDIA_PORT || 5188);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-canvas-media-'));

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

  // the pane is a side panel on a wide viewport, so it is open and laid out
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('aiui.hello', '1'); } catch { /* sandboxed canvas frames */ } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
  // The frame is opaque-origin, so a reference that survives paint time is not a
  // broken image the test can see in the DOM — it is a CSP refusal in the console.
  const blocked = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to load|aiui-media:/i.test(m.text())) blocked.push(m.text().slice(0, 160)); });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);   // the pane's own startup load finishes its first paint

  /* A solid red PNG, since one 1×1 transparent pixel proves nothing about what
     the frame (or the raster) actually painted. */
  const seed = await page.evaluate(async () => {
    const media = await import('/js/media.js');
    const c = document.createElement('canvas');
    c.width = 8; c.height = 8;
    const g = c.getContext('2d');
    g.fillStyle = '#ff0000';
    g.fillRect(0, 0, 8, 8);
    const png = c.toDataURL('image/png');
    const ref = await media.mediaPut({ kind: 'image', mime: 'image/png', name: 'shot.png', dataUrl: png }, { chatId: 'canvas-media-test' });
    return { id: ref?.id || '', png };
  });
  ok('the picture is stored', !!seed.id && seed.png.startsWith('data:image/png'));

  const paint = (content, type) => page.evaluate(async ({ content, type }) => {
    const cv = await import('/js/canvas.js');
    cv.canvas.content = content;
    cv.canvas.type = type;
    cv.canvas.painted = null;
    cv.canvas.paintEngine = null;
    cv.canvas.paintNet = null;
    await cv.paintCanvasPreview();
    await new Promise((r) => setTimeout(r, 700));
    return { doc: document.querySelector('#canvasView iframe')?.getAttribute('srcdoc') || '' };
  }, { content, type });

  const frameImage = (selector) => {
    const frame = page.frames().find((f) => f !== page.mainFrame());
    return frame ? frame.evaluate((sel) => {
      const img = document.querySelector(sel);
      const state = img ? { w: img.naturalWidth || 0, src: String(img.getAttribute('src') || '').slice(0, 15) } : null;
      return { found: !!img, ...(state || {}) };
    }, selector) : Promise.resolve({ found: false });
  };

  /* ---- 1. an html document with <img src="aiui-media://…"> ---------------- */
  const htmlPaint = await paint(`<h1>Poster</h1><img id="poster" src="aiui-media://${seed.id}" alt="shot.png">`, 'html');
  ok('the html document no longer hands the custom scheme to the frame', !htmlPaint.doc.includes('aiui-media://'));
  ok('the stored bytes are inlined as a data: URL', htmlPaint.doc.includes('data:image/png;base64,'));
  const htmlImg = await frameImage('#poster');
  ok('the live frame decoded the inlined picture', htmlImg.found && htmlImg.w > 0, JSON.stringify(htmlImg));

  /* ---- 2. the same reference in a markdown document --------------------- */
  const mdPaint = await paint(`![shot.png](aiui-media://${seed.id})`, 'markdown');
  ok('markdown gets an actual src, not just data-media', /<img[^>]+src="data:image\/png;base64,/.test(mdPaint.doc) && mdPaint.doc.includes(`data-media="${seed.id}"`));
  const mdImg = await frameImage('img.md-img');
  ok('the markdown picture decodes in the live frame', mdImg.found && mdImg.w > 0, JSON.stringify(mdImg));

  /* ---- 2b. a sound quoted as the markdown spelling becomes a real player -- */
  const wavSeed = await page.evaluate(async () => {
    const media = await import('/js/media.js');
    const wav = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
    const ref = await media.mediaPut({ kind: 'audio', mime: 'audio/wav', name: 'tone.wav', dataUrl: wav }, { chatId: 'canvas-media-test' });
    return ref?.id || '';
  });
  const wavPaint = await paint(`Listen: ![tone.wav](aiui-media://${wavSeed})`, 'markdown');
  ok('a quoted sound becomes an inline player, bytes inline', /<audio[^>]+controls[^>]+src="data:audio\/wav;base64,/.test(wavPaint.doc) && wavPaint.doc.includes(`data-media="${wavSeed}"`));
  const frameAudio = await page.frames().find((f) => f !== page.mainFrame())?.evaluate(() => {
    const a = document.querySelector('audio.md-media-player');
    return { found: !!a, src: String(a?.getAttribute('src') || '').slice(0, 15), controls: !!a?.controls };
  });
  ok('the markdown player decodes in the live frame', frameAudio?.found && frameAudio.controls && frameAudio.src.startsWith('data:audio/wav'), JSON.stringify(frameAudio));

  /* ---- 3. the rasterizer (image engine / canvas__render) ----------------- */
  // paint() left the live engine showing the document; switch engines so the same
  // document is rasterized, the way the image engine and canvas__render see it.
  const raster = await page.evaluate(async (id) => {
    const { settings } = await import('/js/state.js');
    const cv = await import('/js/canvas.js');
    settings.canvasEngine = 'image';
    cv.canvas.content = `<img src="aiui-media://${id}" alt="shot.png" style="position:fixed;inset:0;width:100%;height:100%">`;
    cv.canvas.type = 'html';
    cv.canvas.painted = null;
    await cv.paintCanvasPreview();
    await new Promise((r) => setTimeout(r, 1500));
    const el = document.querySelector('#canvasView img.canvas-raster');
    if (!el) return { ok: false };
    if (!el.complete) await new Promise((r) => { el.addEventListener('load', r, { once: true }); el.addEventListener('error', r, { once: true }); });
    if (!el.naturalWidth) return { ok: false, src: el.getAttribute('src') || '' };
    const c = document.createElement('canvas');
    c.width = 1; c.height = 1;
    const g = c.getContext('2d');
    g.drawImage(el, Math.floor(el.naturalWidth / 2), Math.floor(el.naturalHeight / 2), 1, 1, 0, 0, 1, 1);
    const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
    return { ok: true, r, g: gr, b, w: el.naturalWidth, h: el.naturalHeight, png: /^data:image\/png/.test(el.getAttribute('src') || '') };
  }, seed.id);
  ok('the raster is a PNG', raster.png === true);
  ok('the rasterizer painted the stored picture', raster.ok && raster.r > 150 && raster.g < 100 && raster.b < 100, JSON.stringify(raster));

  /* ---- 4. a reference whose record is gone ------------------------------- */
  const missing = await page.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    const cv = await import('/js/canvas.js');
    settings.canvasEngine = 'live';
    cv.canvas.content = '<img src="aiui-media://nosuch123" alt="gone.png">';
    cv.canvas.type = 'html';
    cv.canvas.painted = null;
    await cv.paintCanvasPreview();
    await new Promise((r) => setTimeout(r, 500));
    return document.querySelector('#canvasView iframe')?.getAttribute('srcdoc') || '';
  });
  ok('a pruned picture says so instead of showing a broken image', missing.includes('no longer stored in this browser') && !missing.includes('aiui-media://nosuch123'));

  /* ---- 5. the helper handles the other spellings too --------------------- */
  const spellings = await page.evaluate(async (id) => {
    const { resolveMediaRefs } = await import('/js/media.js');
    const out = await resolveMediaRefs(
      `<audio src="aiui-media://${id}"></audio><div style="background:url(aiui-media://${id})"></div>` +
      `<svg><image xlink:href="aiui-media://${id}"/></svg><p>aiui-media://${id}</p>`,
    );
    return { out, bare: out.includes(`>aiui-media://${id}<`) };
  }, seed.id);
  ok('src, css url() and xlink:href are all inlined', (spellings.out.match(/data:image\/png;base64/g) || []).length === 3);
  ok('prose that merely mentions a reference is left alone', spellings.bare);

  /* ---- 6. the spellings a real document uses ----------------------------- */
  // A hero shot comes from the network and falls back to the stored copy when
  // that fails, so the reference sits inside an inline event handler; a gallery
  // keeps its fallback in data-fallback. Neither is a plain src attribute, and
  // an unresolved one is refused by the frame's CSP instead of being drawn.
  const fallbackPaint = await page.evaluate(async (id) => {
    const cv = await import('/js/canvas.js');
    cv.canvas.content = `<img id="net" alt="shot.png" src="http://127.0.0.1:1/gone.png" onerror="this.onerror=null;this.src='aiui-media://${id}'">` +
      `<div id="fb" data-fallback="aiui-media://${id}"></div>`;
    cv.canvas.type = 'html';
    cv.canvas.painted = null;
    await cv.paintCanvasPreview();
    await new Promise((r) => setTimeout(r, 800));
    return document.querySelector('#canvasView iframe')?.getAttribute('srcdoc') || '';
  }, seed.id);
  ok('a reference inside an inline handler is inlined too', !fallbackPaint.includes('aiui-media://'));
  const fallbackImg = await frameImage('#net');
  ok('the stored copy is shown after the network source fails', fallbackImg.found && fallbackImg.w > 0, JSON.stringify(fallbackImg));

  /* ---- 7. a script that fetch()es a stored reference ---------------------- */
  // Paint time inlines the bytes into script bodies too, so the document's own
  // JS sees fetch('data:…') — which the frame CSP must allow through
  // connect-src, or the fetch dies while the same bytes as a <video src> play.
  const fetchPaint = await paint(
    `<div id="out"></div><script>
(async () => {
  try {
    const r = await fetch('aiui-media://${seed.id}');
    const b = new Uint8Array(await r.arrayBuffer());
    document.getElementById('out').textContent = 'got ' + b.length + ' [' + Array.from(b.slice(0, 8)).join(',') + ']';
  } catch (e) {
    document.getElementById('out').textContent = 'fetch failed: ' + e.message;
  }
})();
</script>`,
    'html',
  );
  ok('the script sees the bytes, not the scheme', !fetchPaint.doc.includes('aiui-media://') && fetchPaint.doc.includes(`fetch('data:image/png;base64,`));
  const fetchFrame = page.frames().find((f) => f !== page.mainFrame());
  const fetchOut = fetchFrame ? await fetchFrame.evaluate(() => document.getElementById('out')?.textContent || '') : '';
  const want = await page.evaluate((png) => {
    const b64 = png.slice(png.indexOf(',') + 1);
    return `got ${Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)} [137,80,78,71,13,10,26,10]`;
  }, seed.png);
  ok('a script can fetch a stored reference', fetchOut === want, JSON.stringify(fetchOut));

  ok('no reference reached the frame to be refused', !blocked.length, blocked.join(' | '));

  errors.length ? ok('no page errors', false, errors.join(' | ')) : ok('no page errors', true);
} catch (err) {
  ok('probe ran', false, String(err && err.stack || err));
} finally {
  await browser.close();
  srv.kill();
}

console.log(failures ? `${failures} canvas-media check(s) failed` : 'all canvas-media checks passed');
process.exitCode = failures ? 1 : 0;
