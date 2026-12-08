/* End-to-end check of the render pipeline, run in a real browser: the page's own
   production modules (js/mcp.js) drive a throwaway canvas document through the
   same path a model's canvas__render call takes — the canvas tools write the
   chat's record in this browser, the page rasterizes it in a sandboxed frame,
   and the tool result comes back. It
   asserts console.log/warn/error + runtime errors + rejections ride along in the
   tool content, and that a document whose scripts throw still renders — the
   result carries a note plus the error instead of failing the call.
   Starts a temporary server unless AIUI_BASE is set.
   Run: node test/render-console.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const PORT = 5330;
const BASE = process.env.AIUI_BASE || 'http://127.0.0.1:' + PORT;
const temp = process.env.AIUI_BASE ? null : mkdtempSync(join(tmpdir(), 'aiui-render-console-'));
const host = temp && spawn(process.execPath, ['server.js'], {
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: temp, AIUI_LEGACY_LOCAL: "1",
    AIUI_MCP: join(temp, 'mcp.json'), AIUI_PROVIDERS: join(temp, 'providers.json') },
  stdio: 'ignore',
});
const MARK = `m_${Date.now().toString(36)}`;

const DOC = `<!doctype html><html><head><title>render console test</title><style>body{font:14px system-ui;margin:0}</style></head><body>
<div style="width:180px;height:90px;background:#4a7;color:#fff">sample</div>
<p>void&nbsp;tag + entity below<br>second line</p>
<canvas id="c" width="240" height="120"></canvas>
<script>
console.log('${MARK} hello', 2, {status:'ok', n:[1,2,3]});
console.info('${MARK}-info');
console.warn('${MARK}-warn');
console.error('${MARK}-error');
var g = document.getElementById('c').getContext('2d'); g.fillStyle = '#c33'; g.fillRect(20, 20, 80, 60);
setTimeout(function () { console.log('${MARK}-late'); }, 300);
<\/script>
<script>
setTimeout(function () { null.boom; }, 400); // throws mid-run: the render must note it, not abort
Promise.reject(new Error('${MARK}-reject')); // unhandledrejection must be captured
<\/script>
</body></html>`;

const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);

let browser;
try {
  if (host) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await fetch(BASE + '/').then((response) => response.ok).catch(() => false)) break;
      if (host.exitCode != null || attempt === 39) throw new Error('Render test server did not start');
      await delay(150);
    }
  }
  browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  const out = await page.evaluate(async ({ src, mark }) => {
    const mcp = await import('/js/mcp.js');
    if (!mcp.mcpTools.length) await mcp.loadMcp();      // the specs the model sees
    const { canvasToolsCall } = await import('/js/canvas-tools.js');
    const sid = 'node-render-test-' + Date.now();
    await canvasToolsCall('create', { content: src }, { sessionId: sid });
    // eavesdrop on the snapshot the throwaway frame posts back: the raster is
    // built from it, so it must carry the head styles (body-only snapshots used
    // to rasterize without CSS) and be XML-serialized (outerHTML's unclosed
    // <br>/<input> and &nbsp; used to kill the whole SVG parse).
    const snaps = [];
    const spy = (ev) => { if (ev.data?.aiuiSnapshot) snaps.push(ev.data); };
    addEventListener('message', spy);
    let res;
    try {
      // the exact route chat.js takes for a model tool call (no ctx, so no pane rebuild)
      res = await mcp.callTool({ id: 't1', name: 'canvas__render', args: '{}' }, null, sid);
    } finally { removeEventListener('message', spy); }
    await canvasToolsCall('clear', {}, { sessionId: sid });   // leave nothing behind
    const { canvasDocDelete } = await import('/js/canvas-store.js');
    await canvasDocDelete(sid);
    const html = snaps[0]?.html || '';
    return {
      content: String(res.content || ''), isError: !!res.isError, png: (res.images?.[0] || '').slice(0, 22),
      snapStyles: (html.match(/<style/g) || []).length,
      snapIsWholeDoc: /^<html/i.test(html.trim()),
      brClosed: !/<br>(?!<\/br>)/i.test(html.replace(/<br\/>/gi, '')),
    };
  }, { src: DOC, mark: MARK });

  const want = [
    `[log] ${MARK} hello 2 {status: "ok", n: …}`,      // the page's own value formatter: quoted nested strings, depth-capped
    `[info] ${MARK}-info`,
    `[warn] ${MARK}-warn`,
    `[error] ${MARK}-error`,
    `[error] Unhandled promise rejection: Error: ${MARK}-reject`,  // unhandledrejection
    `[log] ${MARK}-late`,                              // a timer that fires after the first paint
  ];
  if (out.isError) fail(`first render reported an error: ${out.content.slice(0, 160)}`);
  if (!out.png.startsWith('data:image/png')) fail(`no PNG back from render: ${out.png}`);
  // the snapshot must carry the head styles, be a whole <html> document, and be
  // XML-safe around void tags/entities (see the eavesdrop comment above)
  (out.snapStyles >= 1 ? ok : fail)('snapshot carries the document styles');
  (out.snapIsWholeDoc ? ok : fail)('snapshot serializes the whole <html> document');
  (out.brClosed ? ok : fail)('void tags are XML-closed in the snapshot');
  if (!out.content.includes('Console output while the document ran:')) fail('render result has no console section');
  for (const line of want) (out.content.includes(line) ? ok : fail)(`console line ${JSON.stringify(line)}`);
  // a throwing script must not sink the render — you get the picture back and the
  // runtime error in the log section (this used to fail the whole call outright).
  // The "rendered as far as it got" note itself is painted into the top of the image.
  if (!out.content.includes(`[error] Uncaught TypeError: Cannot read properties of null (reading 'boom')`)) fail('runtime script error missing from log section');

  const clip = await page.evaluate(async () => {
    const { callTool } = await import('/js/mcp.js');
    const { canvasToolsCall } = await import('/js/canvas-tools.js');
    const { mediaUrl } = await import('/js/media.js');
    const sid = 'node-render-video-' + Date.now();
    await canvasToolsCall('create', { content: '<canvas width="100" height="100"></canvas><script>'
      + 'const ctx = document.querySelector("canvas").getContext("2d");'
      + 'function fill(color) { ctx.fillStyle = color; ctx.fillRect(0, 0, 100, 100); }'
      + 'fill("red"); setTimeout(() => { fill("blue"); console.log("blue frame"); }, 600);</script>' },
    { sessionId: sid });
    const call = (durationMs, signal) => callTool({ id: 'video', name: 'canvas__render',
      args: JSON.stringify({ durationMs, width: 160, height: 120, settleMs: 0 }) }, signal, sid);
    const response = await call(1300);
    if (response.isError) throw new Error(response.content);
    const stored = response.media.find(({ kind }) => kind === 'video');
    const video = document.createElement('video');
    video.src = await mediaUrl(stored.id);
    video.muted = true;
    document.body.append(video);
    const pixels = document.createElement('canvas').getContext('2d');
    const frames = await new Promise((resolve, reject) => {
      const seen = [];
      const timer = setTimeout(() => reject(new Error('Recorded clip did not play.')), 6000);
      video.onerror = () => { clearTimeout(timer); reject(new Error(video.error.message)); };
      video.onended = () => { clearTimeout(timer); resolve(seen); };
      function inspect(_, { mediaTime }) {
        pixels.drawImage(video, 0, 0);
        const [red, , blue] = pixels.getImageData(35, 35, 1, 1).data;
        seen.push({ mediaTime, red, blue });
        video.requestVideoFrameCallback(inspect);
      }
      video.requestVideoFrameCallback(inspect);
      video.play().catch((error) => { clearTimeout(timer); reject(error); });
    });
    video.remove();
    const controller = new AbortController();
    const originalFrames = document.querySelectorAll('iframe').length;
    const pending = call(10000, controller.signal).catch((error) => error.name);
    setTimeout(() => controller.abort(), 600);
    const stopped = await pending;
    return { mime: stored.mime, frames, stopped, cleanedUp: document.querySelectorAll('iframe').length === originalFrames,
      content: response.content, pngCount: response.images?.length || 0 };
  });
  assert.match(clip.mime, /^video\/(?:webm|mp4)$/);
  assert.match(clip.content, /blue frame/);
  assert.equal(clip.pngCount, 0);
  assert.ok(clip.frames.some(({ red, blue }) => red > 180 && blue < 70), 'the recording contains the red starting frame');
  assert.ok(clip.frames.some(({ red, blue }) => blue > 180 && red < 70), 'the same document later produces blue frames');
  assert.ok(clip.frames.at(-1).mediaTime > 0.9 && clip.frames.at(-1).mediaTime < 1.5, 'the video covers the requested duration');
  assert.equal(clip.stopped, 'AbortError');
  assert.ok(clip.cleanedUp, 'Stop removes the private recording frame');
  ok('canvas video plays the animation over time, stores one video, and honors Stop');
} finally {
  await browser?.close();
  if (host && host.exitCode == null) {
    host.kill();
    await once(host, 'exit');
  }
  if (temp) rmSync(temp, { recursive: true, force: true });
}
