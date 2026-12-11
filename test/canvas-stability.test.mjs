/* The canvas pane must repaint only when something that affects the picture
   actually changes. Sending a message, Regenerating back to an unchanged
   canvas, or canvas__render of the very document on screen all leave the
   running iframe (and its JS state — a game mid-play) alone; a real document
   change, or flipping Settings → Display → "Allow canvas network access",
   still repaints — the CSP meta in the frame flips with it.
   A repaint is detected by element identity: every paint creates a brand-new
   preview element (iframe or rasterized <img>), so counting distinct ones
   counts repaints. (The live path appends the iframe inside a detached wrapper
   subtree, so a MutationObserver never sees an iframe-specific record.)
   Run: node test/canvas-stability.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5185;
const MOCK = 5202;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-canvas-stab-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

let mlog = '', slog = '';
const mock = spawn(process.execPath, ['test/mock-provider.js'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: ['ignore', 'pipe', 'pipe'] });
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
mock.stdout.on('data', (c) => (mlog += c)); mock.stderr.on('data', (c) => (mlog += c));
srv.stdout.on('data', (c) => (slog += c)); srv.stderr.on('data', (c) => (slog += c));

const waitUp = async (url, proc, what, log) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (proc.exitCode != null) throw new Error(`${what} died:\n${log()}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} never came up:\n${log()}`);
};

const browser = await chromium.launch(process.env.AIUI_TEST_BROWSER ? { executablePath: process.env.AIUI_TEST_BROWSER } : {});
try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [] }] }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  // wide viewport → the canvas pane is open beside the thread
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  // a repaint = a new preview element on the pane (live iframe or raster <img>)
  await page.evaluate(() => {
    window.__lastPaint = document.querySelector('#canvasView .canvas-frame, #canvasView .canvas-raster') || null;
    window.__canvasPaints = 0;
    window.__countPaint = () => {
      const el = document.querySelector('#canvasView .canvas-frame, #canvasView .canvas-raster');
      if (el && el !== window.__lastPaint) { window.__lastPaint = el; window.__canvasPaints++; }
      return window.__canvasPaints;
    };
  });
  const paints = () => page.evaluate(() => window.__countPaint());
  const srcdoc = () => page.evaluate(() => document.querySelector('#canvasView iframe')?.getAttribute('srcdoc') || '');

  // exchange 1: the mock fires every canvas tool at once, in parallel — the
  // last write wins, so the pane may end showing the mock's document or the
  // empty state. Either way it is the baseline; only deltas from here matter.
  await page.fill('#input', 'hello there');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    return stop && stop.classList.contains('hidden');
  }, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  const base = await paints();

  // our own document: the script logs on run, so a repaint restarts the log
  const marker = await page.evaluate(async () => {
    const { canvasFetch, loadCanvas } = await import('/js/canvas.js');
    await canvasFetch('PUT', '<!doctype html><b id="n">v1</b><script>console.log("run v1")</script>');
    await loadCanvas();
    return true;
  });
  ok('marker document written', marker);
  await page.waitForFunction((n) => window.__countPaint() > n, base, { timeout: 10000 });
  const afterMarker = await paints();
  ok('a real document change repaints', afterMarker === base + 1, `${base} → ${afterMarker}`);
  ok('the pane holds a live frame', await page.evaluate(() => document.querySelectorAll('#canvasView iframe').length === 1));
  ok('csp connect-src allows only inlined bytes by default', (await srcdoc()).includes('connect-src data: blob:;'));

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#canvasConsoleCopy').click();
  await page.getByText('Canvas log copied.', { exact: true }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  ok('Copy log includes the level and message even while the console is collapsed',
    copied === '[log] run v1' && await page.locator('#canvasConsoleBar').getAttribute('aria-expanded') === 'false');

  await page.getByRole('button', { name: 'Capture canvas' }).click();
  await page.getByText('Canvas image copied.', { exact: true }).waitFor();
  const pngHeader = await page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    const png = await items.find((item) => item.types.includes('image/png')).getType('image/png');
    return Array.from(new Uint8Array(await png.slice(0, 8).arrayBuffer()));
  });
  ok('Capture copies a PNG without repainting the live frame',
    Buffer.from(pngHeader).toString('hex') === '89504e470d0a1a0a' && (await paints()) === afterMarker);

  // sending a message must not repaint the pane
  await page.fill('#input', 'hi again');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    return stop && stop.classList.contains('hidden');
  }, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  ok('sending a message does not repaint', (await paints()) === afterMarker, `${afterMarker} → ${await paints()}`);

  // Regenerate that turn: the canvas rewind lands on the same document → no repaint
  await page.evaluate(async () => {
    const { regenerate } = await import('/js/chat.js');
    const { chat } = await import('/js/state.js');
    const a = chat().messages.filter((m) => m.role === 'assistant').pop();
    await regenerate(a.id);
  });
  await page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    return stop && stop.classList.contains('hidden');
  }, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  ok('regenerate with an unchanged canvas does not repaint', (await paints()) === afterMarker, `${afterMarker} → ${await paints()}`);

  // The live capture waits for the requested delay without restarting the pane.
  const rendered = await page.evaluate(async () => {
    const { callTool } = await import('/js/mcp.js');
    const start = performance.now();
    const r = await callTool({ id: 'probe', name: 'canvas__render', args: '{"force_restart":false,"captureAfterMs":400}' });
    return { success: !r.isError, elapsed: performance.now() - start };
  });
  ok('canvas__render waits before capturing the live pane', rendered.success && rendered.elapsed >= 390, `${Math.round(rendered.elapsed)} ms`);
  await page.waitForTimeout(400);
  ok('canvas__render with force_restart:false keeps the live frame', (await paints()) === afterMarker, `${afterMarker} → ${await paints()}`);

  const recorded = await page.evaluate(async () => {
    const { callTool } = await import('/js/mcp.js');
    const frame = document.querySelector('#canvasView .canvas-frame');
    const result = await callTool({ id: 'record-live', name: 'canvas__render',
      args: '{"force_restart":false,"settleMs":0,"durationMs":500}' });
    return !result.isError && result.media?.some(({ kind }) => kind === 'video')
      && document.querySelector('#canvasView .canvas-frame') === frame;
  });
  ok('recording the live canvas keeps the running frame', recorded && (await paints()) === afterMarker);

  // the network-access toggle is a real change: the CSP flips and the pane repaints
  await page.evaluate(() => {
    document.getElementById('openSettings').click();
    const box = document.getElementById('canvasNet');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('closeSettings').click();
  });
  await page.waitForFunction((n) => window.__countPaint() > n, afterMarker, { timeout: 10000 });
  ok('toggling network access repaints', (await paints()) === afterMarker + 1, `${afterMarker} → ${await paints()}`);
  const doc = await srcdoc();
  ok('csp now allows connect-src to the network', doc.includes('connect-src data: blob: http: https;'), doc.slice(0, 120) + '…');

  // Repeated hand edits coalesce into one turn with the original undo state.
  const editResult = await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { canvas, openCanvasEdit, applyCanvasEdit, canvasFetch } = await import('/js/canvas.js');
    const count = chat().messages.length;
    const original = canvas.content;
    openCanvasEdit();
    for (const value of ['<b>first edit</b>', '<b>second edit</b>']) {
      document.getElementById('canvasCode').value = value;
      canvas.dirty = true;
      await applyCanvasEdit();
    }
    const messages = chat().messages;
    const turn = messages[messages.length - 1];
    return { count: messages.length - count, turn: turn.canvasEdit, original: turn.canvasBefore === original,
      diff: turn.content.includes('second edit'), stored: (await canvasFetch('GET')).content };
  });
  ok('repeated canvas edits make one turn', editResult.count === 1 && editResult.turn);
  ok('merged turn retains original document and latest diff', editResult.original && editResult.diff);
  ok('latest canvas edit is saved', editResult.stored === '<b>second edit</b>');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    settings.canvasEngine = 'image';
  });
  await page.locator('#canvasMode').click(); // show the Image preview from the editor
  await page.waitForFunction(() => document.querySelector('#canvasView .canvas-raster')?.naturalWidth > 0);
  await page.getByRole('button', { name: 'Capture canvas' }).click();
  await page.waitForFunction(() => !document.getElementById('canvasCapture').disabled);
  const matchesPreview = await page.evaluate(async () => {
    const displayed = document.querySelector('#canvasView .canvas-raster');
    const items = await navigator.clipboard.read();
    const png = await items.find((item) => item.types.includes('image/png')).getType('image/png');
    const copied = await createImageBitmap(png);
    if (copied.width !== displayed.naturalWidth || copied.height !== displayed.naturalHeight) return false;
    const surface = document.createElement('canvas');
    surface.width = copied.width;
    surface.height = copied.height;
    const draw = surface.getContext('2d', { willReadFrequently: true });
    draw.drawImage(displayed, 0, 0);
    const expected = draw.getImageData(0, 0, surface.width, surface.height).data;
    draw.clearRect(0, 0, surface.width, surface.height);
    draw.drawImage(copied, 0, 0);
    return draw.getImageData(0, 0, surface.width, surface.height).data.every((value, index) => value === expected[index]);
  });
  ok('Capture copies the existing Image preview in the phone layout', matchesPreview);
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  try {
    const dump = await page.evaluate(() => ({
      paints: window.__canvasPaints,
      frames: document.querySelectorAll('#canvasView iframe').length,
      view: document.getElementById('canvasView').innerHTML.slice(0, 160),
    }));
    console.log('page state at failure:', JSON.stringify(dump));
  } catch { /* page may be gone */ }
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
console.log(failures ? `${failures} canvas-stability check(s) failed` : 'all canvas-stability checks passed');
process.exit(failures ? 1 : 0);
