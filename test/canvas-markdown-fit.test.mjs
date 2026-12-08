/* A markdown canvas document with a long unbreakable line (a long code line, a
   run-together token, a wide table) used to overflow its bare frame: the pane
   read the oversized scrollWidth as a fixed-width document, adopted it as the
   zoom base, and Fit collapsed to ~15% or worse. The markdown head now wraps
   and internally scrolls that content, so the document stays pane-wide and Fit
   stays readable.
   Run: node test/canvas-markdown-fit.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.CANVAS_FIT_PORT || 5192);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-canvas-fit-'));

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

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);

  const paintPreview = async (content, type) => {
    await page.evaluate(async ({ content, type }) => {
      const cv = await import('/js/canvas.js');
      cv.canvas.content = content;
      cv.canvas.type = type;
      await cv.paintCanvasPreview();
    }, { content, type });
  };
  const readZoom = () => page.evaluate(() => ({
    label: document.getElementById('zoomLabel')?.textContent || '',
    fitOn: document.getElementById('zoomFit')?.classList.contains('on'),
  }));
  const zoomButton = (id) => page.evaluate((id) => document.getElementById(id).click(), id);
  const fitOf = async (content, type) => {
    await paintPreview(content, type);
    await zoomButton('zoomFit');
    await page.waitForTimeout(500);
    return readZoom();
  };

  const wideHtml = '<div style="width:3000px;height:500px;background:#0288d1"></div>';
  await paintPreview(wideHtml, 'html');
  await page.waitForTimeout(500);
  const initial = await readZoom();
  ok('a wide document starts at 100% without Fit', initial.label === '100%' && !initial.fitOn);
  ok('loading a wide document keeps the frame at pane width', await page.evaluate(() => {
    const view = document.getElementById('canvasView');
    return view.querySelector('iframe').clientWidth === view.clientWidth;
  }));
  await zoomButton('zoomIn');
  ok('zoom in adds one percentage point', (await readZoom()).label === '101%');
  await zoomButton('zoomOut');
  await zoomButton('zoomOut');
  ok('zoom out subtracts one percentage point', (await readZoom()).label === '99%');
  await zoomButton('zoomLabel');

  await page.evaluate(() => {
    const view = document.getElementById('canvasView');
    window.checkedCanvasFrame = view.querySelector('iframe');
    window.canvasSizingWrites = 0;
    new MutationObserver((records) => { window.canvasSizingWrites += records.length; })
      .observe(view, { subtree: true, attributes: true, attributeFilter: ['style'] });
  });
  await page.waitForTimeout(1300);
  ok('repeated size checks leave the preview styles alone', await page.evaluate(() => window.canvasSizingWrites === 0));

  for (const [axis, viewport] of [
    ['width', { width: 1400, height: 800 }],
    ['height', { width: 1400, height: 900 }],
  ]) {
    const size = (axis) => page.evaluate((axis) => document.querySelector('#canvasView iframe').getBoundingClientRect()[axis], axis);
    const before = await size(axis);
    await page.setViewportSize(viewport);
    await page.waitForFunction(({ axis, before }) => document.querySelector('#canvasView iframe').getBoundingClientRect()[axis] !== before, { axis, before });
    ok(`a pane ${axis} change updates the existing frame`, await page.evaluate(() => document.querySelector('#canvasView iframe') === window.checkedCanvasFrame));
  }

  const LONG = 'x'.repeat(8000);
  const mdLongPre = `# Notes\n\nA paragraph with a long unbreakable token ${LONG} in the middle.\n\n\`\`\`\nconst line = '${LONG}';\n\`\`\`\n`;
  const fit = await fitOf(mdLongPre, 'markdown');
  // Text documents fit by width (height scrolls), so a long document reads 100%.
  ok('long markdown content keeps Fit readable', /^[5-9]\d%|100%$/.test(fit.label), `zoom ${fit.label}, fit ${fitOn(fit)}`);

  const mdTable = `# Wide table\n\n| a | b |\n| --- | --- |\n| ${LONG} | ${LONG} |\n`;
  const fitTable = await fitOf(mdTable, 'markdown');
  ok('a wide table keeps Fit readable', /^[5-9]\d%|100%$/.test(fitTable.label), `zoom ${fitTable.label}, fit ${fitOn(fitTable)}`);

  // The markup rules the fix rides on, asserted directly in the frame document.
  const head = await page.evaluate(async () => {
    const cv = await import('/js/canvas.js');
    cv.canvas.content = 'plain';
    cv.canvas.type = 'markdown';
    cv.canvas.painted = null;
    await cv.paintCanvasPreview();
    return document.querySelector('#canvasView iframe')?.getAttribute('srcdoc') || '';
  });
  ok('the markdown head carries the wrap rules', head.includes('overflow-wrap:anywhere') && head.includes('overflow-x:auto'));
  ok('the dead copy button is hidden in the frame', head.includes('pre .copy{display:none}'));

  // A fixed-width html document still adopts its natural size: the adoption must
  // survive for the documents it was built for.
  const fitWideHtml = await fitOf(wideHtml, 'html');
  ok('a genuinely wide html document still fits by shrinking', Number.parseInt(fitWideHtml.label, 10) < 40, `zoom ${fitWideHtml.label}, fit ${fitOn(fitWideHtml)}`);
  await paintPreview(wideHtml.replace('3000px', '3200px'), 'html');
  await page.waitForTimeout(500);
  const replaced = await readZoom();
  ok('loading another document after Fit starts at 100%', replaced.label === '100%' && !replaced.fitOn);

  // Edit mode: the editor textarea soft-wraps, so a long line stays inside the
  // pane instead of running off the right edge (it used to be white-space:pre).
  const edit = await page.evaluate(async () => {
    const cv = await import('/js/canvas.js');
    cv.canvas.content = 'line one\n' + 'x'.repeat(4000) + '\nline three';
    cv.canvas.type = 'markdown';
    cv.openCanvasEdit();
    const ta = document.getElementById('canvasCode');
    const cs = getComputedStyle(ta);
    return { wrap: cs.whiteSpace, overflow: ta.scrollWidth - ta.clientWidth };
  });
  ok('the editor soft-wraps long lines', edit.wrap === 'pre-wrap', JSON.stringify(edit));
  ok('the editor shows no horizontal overflow', edit.overflow <= 1, `scrollWidth − clientWidth = ${edit.overflow}px`);
  await page.evaluate(() => document.getElementById('canvasMode').click()); // untouched: leaves edit mode for the saved view

  errors.length ? ok('no page errors', false, errors.join(' | ')) : ok('no page errors', true);
} catch (err) {
  ok('probe ran', false, String(err && err.stack || err));
} finally {
  await browser.close();
  srv.kill();
}

function fitOn(f) { return f.fitOn ? 'on' : 'off'; }

console.log(failures ? `${failures} canvas-markdown-fit check(s) failed` : 'all canvas-markdown-fit checks passed');
process.exitCode = failures ? 1 : 0;
