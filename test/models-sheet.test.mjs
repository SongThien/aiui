/* The Models sheet edits per-model overrides in place: a capability chip pins
   that flag for that one model, the window field pins the context length, a
   blank field falls back to detection, and "Fetch models" re-reads the server
   without dropping any of those overrides (it used to lose a manual `think`).
   Run: node test/models-sheet.test.mjs */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 8139;
const MOCK = 5205;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-mdlsheet-'));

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

const browser = await chromium.launch();
try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  // a provider with no models yet — the sheet's Fetch must populate it
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'ms', providers: [{ id: 'ms', name: 'Sheet mock', preset: 'custom', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'demo', model: '', useProxy: true, models: [] }] }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem('aiui.hello', '1');
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/proxy/http/**/v1/models', (route) => route.fulfill({
    json: { data: [
      { id: 'mock-vision', name: 'Studio Vision', architecture: { input_modalities: ['text', 'image', 'video'] },
        supported_reasoning_efforts: ['none', 'low', 'xhigh'], default_reasoning_effort: 'low' },
      { id: 'mock-mini', architecture: { modality: 'text->video' } },
    ] },
  }));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // the page adopts the server-side provider list async after boot
  await page.waitForFunction(() => document.querySelectorAll('#popProvStrip .prov-pill').length === 1, null, { timeout: 15000 });

  const row = (id) => `#mdlList .mdl-row[data-id="${id}"]`;
  const model = (id) => page.evaluate((mid) => {
    const p = JSON.parse(localStorage.getItem('aiui.settings')).providers.find((q) => q.id === 'ms');
    return (p.models || []).find((m) => m.id === mid) || null;
  }, id);
  const chipOn = (mid, cap) => page.evaluate(([m, c]) => document.querySelector(`#mdlList .mdl-row[data-id="${m}"] .cap-chip[data-cap="${c}"]`)?.classList.contains('on'), [mid, cap]);

  await page.click('#openModels');
  await page.click('#mdlFetch');
  await page.waitForFunction(() => document.querySelectorAll('#mdlList .mdl-row').length === 2, null, { timeout: 15000 });
  ok('fetch fills the empty provider (2 rows)', true);
  ok('model rows show the server name above the raw ID, with an ID-based fallback', await page.locator(row('mock-vision')).evaluate((row) => {
    const name = row.querySelector('.mdl-name-line b');
    const id = row.querySelector('.mdl-raw-id');
    return name.textContent === 'Studio Vision' && id.textContent === 'mock-vision' &&
      id.getBoundingClientRect().top > name.getBoundingClientRect().top &&
      parseFloat(getComputedStyle(id).fontSize) < parseFloat(getComputedStyle(name).fontSize);
  }) && await page.locator(`${row('mock-mini')} .mdl-name-line b`).textContent() === 'Mock mini');
  await page.fill('#mdlFilter', 'Studio');
  ok('search matches the server name', await page.locator('#mdlList .mdl-row').count() === 1 && await page.locator(row('mock-vision')).count() === 1);
  await page.fill('#mdlFilter', '');
  ok('native video chip checks input modalities, not output', await chipOn('mock-vision', 'video') === true && await chipOn('mock-mini', 'video') === false);
  const videoFilter = page.locator('#mdlFilters [data-cap="video"]');
  await videoFilter.click();
  ok('native video filter shows only models with video input', await page.locator('#mdlList .mdl-row').count() === 1 && await page.locator(row('mock-vision')).count() === 1);
  await videoFilter.click();

  // A. a chip click pins a manual override — and does not use the model
  const visionBefore = await chipOn('mock-vision', 'vision');
  await page.click(`${row('mock-vision')} .cap-chip[data-cap="vision"]`);
  let mv = await model('mock-vision');
  ok('detected vision chip renders on', visionBefore === true);
  ok('vision chip click pins a manual off', mv?.manual === true && mv?.vision === false);
  ok('chip click does not use the model (sheet stays open, nothing picked)', await page.evaluate(() => !document.getElementById('models').classList.contains('hidden')));

  // B. the window field pins the context length
  await page.fill(`${row('mock-mini')} input[data-ctx]`, '4096');
  await page.press(`${row('mock-mini')} input[data-ctx]`, 'Tab');
  let mm = await model('mock-mini');
  ok('ctx field pins the window', mm?.ctxManual === true && mm?.ctx === 4096);
  ok('pinned window renders in the field', await page.evaluate(() => document.querySelector('#mdlList .mdl-row[data-id="mock-mini"] input[data-ctx]')?.value === '4096'));

  const maxImages = page.locator(`${row('mock-mini')} input[data-max-images]`);
  await maxImages.fill('3');
  await maxImages.press('Tab');
  ok('image limit saves per model', (await model('mock-mini'))?.maxImages === 3 && (await model('mock-vision'))?.maxImages === undefined);

  // C. pin think off on mock-mini (detected on via the preset default)
  await page.click(`${row('mock-mini')} .cap-chip[data-cap="think"]`);
  mm = await model('mock-mini');
  ok('think chip pins a manual off', mm?.manual === true && mm?.think === false);
  await page.click(row('mock-mini') + ' .cap-chip[data-cap="video"]');
  ok('video chip pins a manual override', (await model('mock-mini'))?.video === true);

  // D. Fetch models again — every manual override survives (think used to be lost)
  await page.click('#mdlFetch');
  await page.waitForFunction(() => /kept/.test(document.getElementById('toasts')?.textContent || ''), null, { timeout: 15000 });
  mv = await model('mock-vision');
  mm = await model('mock-mini');
  ok('fetch keeps the vision override', mv?.manual === true && mv?.vision === false);
  ok('fetch keeps the pinned window', mm?.ctxManual === true && mm?.ctx === 4096);
  ok('fetch keeps the image limit', mm?.maxImages === 3 && await maxImages.inputValue() === '3');
  ok('fetch keeps a manual think=false (it used to be dropped)', mm?.manual === true && mm?.think === false);
  ok('fetch keeps the video override', mm?.video === true && await chipOn('mock-mini', 'video') === true);
  ok('the sheet shows the overrides after fetch', (await chipOn('mock-mini', 'think')) === false && await page.evaluate(() => document.querySelector('#mdlList .mdl-row[data-id="mock-mini"] input[data-ctx]')?.value === '4096'));

  const resetMini = page.locator(row('mock-mini') + ' [data-reset-caps]');
  ok('reset is available for manual capabilities', await resetMini.isVisible());
  await resetMini.click();
  mm = await model('mock-mini');
  ok('reset restores detected capability values', !mm?.manual && await chipOn('mock-mini', 'video') === false && await chipOn('mock-mini', 'think') === true);
  ok('reset keeps context and image limit overrides', mm?.ctxManual === true && mm?.ctx === 4096 && mm?.maxImages === 3);
  ok('reset only affects the chosen model', (await model('mock-vision'))?.manual === true && await chipOn('mock-vision', 'vision') === false);
  ok('reset control disappears in auto mode', await resetMini.count() === 0);

  // E. a blank window field falls back to detection
  await page.fill(`${row('mock-mini')} input[data-ctx]`, '');
  await page.press(`${row('mock-mini')} input[data-ctx]`, 'Tab');
  mm = await model('mock-mini');
  ok('blank ctx field unpins (back to detection)', mm && mm.ctxManual === undefined && Number(mm.ctx || 0) === 0);
  ok('no detected window renders as the ? placeholder', await page.evaluate(() => document.querySelector('#mdlList .mdl-row[data-id="mock-mini"] input[data-ctx]')?.placeholder === '?'));

  await maxImages.fill('0');
  await maxImages.press('Tab');
  ok('zero saves an explicit unlimited override', (await model('mock-mini'))?.maxImages === 0);
  await maxImages.fill('');
  await maxImages.press('Tab');
  ok('blank restores the default image limit', (await model('mock-mini'))?.maxImages === undefined);

  // F. only the explicit Use action changes the selected model
  await page.click(`${row('mock-vision')} .mdl-nm b`);
  ok('clicking a model name leaves the sheet open', await page.locator('#models').isVisible());
  await page.click(`${row('mock-vision')} .mdl-use`);
  ok('Use selects the model and closes the sheet', await page.evaluate(() => document.getElementById('models').classList.contains('hidden')));
  ok('Use set the draft model', await page.locator('#modelLabel').textContent() === 'Studio Vision');

  const effort = page.locator('#reasonLabel');
  const reasonOptions = page.locator('#reasonPop [data-eff]');
  ok('the picker displays the server default', await effort.textContent() === 'Low');
  await page.click('#reasonPill');
  ok('the picker offers the server levels in order', JSON.stringify(await reasonOptions.evaluateAll((items) => items.map((item) => item.dataset.eff))) === JSON.stringify(['', 'none', 'low', 'xhigh']));
  await page.click('#reasonPop [data-eff="xhigh"]');
  ok('an advertised level can be selected', await effort.textContent() === 'Xhigh');
  await page.click('#reasonPill');
  await page.click('#reasonPop [data-eff=""]');
  await page.locator('#input').fill('Test provider default');
  const sent = page.waitForRequest((request) => request.url().endsWith('/v1/chat/completions') && request.postDataJSON()?.stream);
  await page.locator('#input').press('Enter');
  ok('provider default is inherited upstream', !Object.hasOwn((await sent).postDataJSON(), 'reasoning_effort'));
  const thinking = page.locator('.thinking > summary').first();
  await thinking.waitFor({ state: 'attached' });
  ok('Thinking keeps the server default in its tooltip and leaves the preview row clear',
    await thinking.getAttribute('title') === 'Low (provider default)' &&
    await thinking.getAttribute('aria-label') === 'Thinking' && await thinking.locator('.tlabel').count() === 0);

  errors.length ? ok('no page errors', false, errors.join(' | ')) : ok('no page errors', true);
} finally {
  await browser.close().catch(() => {});
  mock.kill();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(failures ? 1 : 0);
