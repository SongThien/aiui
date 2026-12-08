/* The composer model picker, in its editor-dropdown shape: a provider strip
   (active pill named, the rest icon-sized, "…" folding the overflow), models
   pinned to the top under a "Pinned" label, single-line rows carrying effort +
   context window on the right, search hidden behind the strip's magnifier, and
   a context badge on the composer pill itself.
   Run: node test/model-picker.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5182;
const MOCK = 5197;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-picker-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const withCtx = (id, ctx) => ({ id, ctx, ctxManual: true, manual: true, tools: true, src: 'manual' });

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
  // two providers so the strip has something to switch between
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      active: 'p1',
      providers: [
        { id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [withCtx('mock-mini', 131072), withCtx('mock-vision', 1000000)] },
        { id: 'p2', name: 'second', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [withCtx('mock-mini', 8192)] },
      ],
    }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem('aiui.hello', '1');
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  // the page adopts the server-side provider list async after boot
  await page.waitForFunction(() => document.querySelectorAll('#popProvStrip .prov-pill').length === 2, null, { timeout: 15000 });

  const openPop = () => page.evaluate(() => {
    document.getElementById('modelPill').click();
    return !document.getElementById('modelPop').classList.contains('hidden');
  });
  const rowNames = () => page.evaluate(() =>
    [...document.querySelectorAll('#modelPopList .pop-item .name')].map((n) => n.textContent));

  ok('picker opens from the pill', await openPop());

  // provider strip: active pill shows its name, the other stays icon-only, + and search present
  ok('active provider pill shows its name', await page.evaluate(() =>
    document.querySelector('#popProvStrip .prov-pill.active .pv-name')?.textContent === 'mock'));
  ok('inactive provider pill hides its name', await page.evaluate(() => {
    const pill = document.querySelector('#popProvStrip .prov-pill:not(.active)');
    return pill && getComputedStyle(pill.querySelector('.pv-name')).display === 'none';
  }));
  ok('+ and magnifier present on the strip', await page.evaluate(() =>
    !!document.getElementById('popAddProv') && !!document.getElementById('popSearchBtn')));

  // rows: single-line, ctx meta from the per-model window (1.3m → 131k, 1M → 1M)
  const names = await rowNames();
  ok('both models listed', names.length === 2 && names.includes('Mock mini') && names.includes('Mock vision'), names.join(','));
  const metaOf = (name) => page.evaluate((n) => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === n);
    return row?.querySelector('.pi-meta')?.textContent || '';
  }, name);
  ok('row meta shows the context window', (await metaOf('Mock mini')) === '131k' && (await metaOf('Mock vision')) === '1M',
    `${await metaOf('Mock mini')} / ${await metaOf('Mock vision')}`);
  const oneLine = await page.evaluate(() => {
    const row = document.querySelector('#modelPopList .pop-item');
    return getComputedStyle(row).flexDirection === 'row';
  });
  ok('model rows render as a single line', oneLine);

  // ctx badge on the composer pill (active model = mock-mini)
  ok('composer pill carries the ctx badge', await page.evaluate(() =>
    document.getElementById('modelCtxBadge')?.textContent === '131k' &&
    !document.getElementById('modelCtxBadge').classList.contains('hidden')));

  // search hidden by default; magnifier reveals it and filters
  ok('search field starts hidden', await page.evaluate(() =>
    document.getElementById('modelSearchWrap').classList.contains('hidden')));
  await page.click('#popSearchBtn');
  ok('magnifier reveals search', await page.evaluate(() => {
    const w = document.getElementById('modelSearchWrap');
    return !w.classList.contains('hidden') && document.activeElement === document.getElementById('modelSearch');
  }));
  await page.fill('#modelSearch', 'vision');
  const filtered = await rowNames();
  ok('search filters the list', filtered.length === 1 && filtered[0] === 'Mock vision', filtered.join(','));
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  ok('clear restores the models and keeps focus in search', (await rowNames()).length === 2 && await page.evaluate(() =>
    document.activeElement === document.getElementById('modelSearch') && !document.activeElement.value));
  await page.fill('#modelSearch', 'vision');
  await page.click('#modelPill');
  await openPop();
  ok('reopening resets the query and highlights the current model', (await rowNames()).length === 2 && await page.evaluate(() =>
    !document.getElementById('modelSearch').value && document.querySelector('#modelPopList .active')?.dataset.id === 'mock-mini'));
  await page.click('#popSearchBtn');
  await page.fill('#modelSearch', 'vision');
  await page.click('#popSearchBtn'); // collapse clears the query
  ok('collapsing search clears the query', (await rowNames()).length === 2);

  // pinning: pushpin moves a model under the "Pinned" label, survives a reload
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === 'Mock vision');
    row.querySelector('.pi-pin').click();
  });
  ok('pinned section appears first', await page.evaluate(() => {
    const sec = document.querySelector('#modelPopList .pop-sec');
    const first = document.querySelector('#modelPopList .pop-item .name');
    return sec?.textContent === 'Pinned' && first?.textContent === 'Mock vision';
  }));
  ok('pin icon flips to the filled pushpin', await page.evaluate(() =>
    !!document.querySelector('#modelPopList .pi-pin.pinned')));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openPop();
  ok('pin survives a reload', (await rowNames())[0] === 'Mock vision');
  await page.evaluate(() => document.querySelector('#modelPopList .pi-pin').click()); // unpin
  ok('unpin restores the plain order', await page.evaluate(() =>
    !document.querySelector('#modelPopList .pop-sec')));

  // picking a model stamps the pill and closes the popover
  await page.evaluate(() => {
    [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === 'Mock vision')
      .click();
  });
  ok('picking a model updates the pill + badge', await page.evaluate(() =>
    document.getElementById('modelLabel').textContent === 'Mock vision' &&
    document.getElementById('modelCtxBadge').textContent === '1M' &&
    document.getElementById('modelPop').classList.contains('hidden')));

  // effort shows up in the row meta
  await page.click('#reasonPill');
  await page.click('#reasonPop [data-eff="high"]');
  await openPop();
  await page.evaluate(async () => {
    const { settings, saveSettings } = await import('/js/state.js');
    settings.samplingMode = 'custom';
    saveSettings();
    const { renderModelPop } = await import('/js/settings.js');
    renderModelPop();
  });
  ok('row meta shows the reasoning effort', await page.evaluate(() => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === 'Mock vision');
    return row?.querySelector('.pi-meta')?.textContent === 'High · 1M';
  }));

  // switching providers from the strip re-renders the list — and must not
  // close the popover (the re-render detaches the clicked pill, which used to
  // make the outside-click closer read the click as "outside")
  await page.evaluate(() => {
    const pill = document.querySelector('#popProvStrip .prov-pill:not(.active)');
    pill.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  ok('strip browses another provider without switching the chat model', await page.evaluate(() => {
    const on = document.querySelector('#popProvStrip .prov-pill.active .pv-name');
    return on?.textContent === 'second' && !!document.querySelector('#modelPopList .pop-item') &&
      document.getElementById('modelLabel').title === 'mock-vision';
  }));
  ok('picker stays open across a provider switch', await page.evaluate(() =>
    !document.getElementById('modelPop').classList.contains('hidden') &&
    !document.getElementById('popProvMenu').classList.contains('hidden') === false));

  // overflow: five providers fold the tail behind "…", menu switches too
  await page.evaluate(async (url) => {
    const { settings, saveSettings } = await import('/js/state.js');
    const base = { baseUrl: url, apiKey: 'k', useProxy: true, models: [] };
    settings.providers.push(
      { id: 'p3', name: 'third', ...base }, { id: 'p4', name: 'fourth', ...base }, { id: 'p5', name: 'fifth', ...base,
        models: Array.from({ length: 24 }, (_, i) => ({ id: `fifth-${i + 1}` })) });
    saveSettings();
    const { renderModelPop } = await import('/js/settings.js');
    renderModelPop();
  }, `http://localhost:${MOCK}/v1`);
  ok('overflow folds behind “…”', await page.evaluate(() =>
    document.querySelectorAll('#popProvStrip .prov-pill').length === 4 &&
    !!document.querySelector('#popProvStrip [data-more]')));
  await page.evaluate(() => document.querySelector('#popProvStrip [data-more]').click());
  ok('“…” opens the overflow menu', await page.evaluate(() => {
    const m = document.getElementById('popProvMenu');
    return !m.classList.contains('hidden') && m.querySelectorAll('.prov-menu-item').length === 1;
  }));
  await page.evaluate(() => document.querySelector('#popProvMenu .prov-menu-item').click());
  ok('overflow menu browses its provider and stays open', await page.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    return settings.active === 'p1' &&
      document.querySelector('#popProvStrip .active')?.dataset.prov === 'p5' &&
      !document.getElementById('modelPop').classList.contains('hidden');
  }));
  await page.locator('#modelPopList [data-id="fifth-24"]').click();
  await openPop();
  ok('reopening keeps the overflow provider visible and scrolls to the selected model', await page.evaluate(() => {
    const list = document.getElementById('modelPopList');
    const selected = list.querySelector('.active');
    return document.querySelector('#popProvStrip .active')?.dataset.prov === 'p5' && selected?.dataset.id === 'fifth-24' &&
      list.scrollTop > 0 && selected.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1;
  }));

  // pinning a model must not close the picker either (the pin click re-renders the list)
  await page.evaluate(() => document.querySelector('#popProvStrip .prov-pill[data-prov="p1"]').click()); // back to a provider with models
  ok('pin click keeps the picker open', await page.evaluate(() => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')][0];
    row.querySelector('.pi-pin').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return !document.getElementById('modelPop').classList.contains('hidden');
  }));

  // footer + stack icon open the Models sheet; + opens Settings on Providers
  ok('Manage models opens the Models sheet', await page.evaluate(() => {
    document.getElementById('popManageModels').click();
    return !document.getElementById('models').classList.contains('hidden');
  }));
  await page.evaluate(() => { document.getElementById('models').classList.add('hidden'); document.getElementById('modelPill').click(); });
  ok('stack icon opens the Models sheet', await page.evaluate(() => {
    document.getElementById('popAllModels').click();
    return !document.getElementById('models').classList.contains('hidden');
  }));
  await page.evaluate(() => { document.getElementById('models').classList.add('hidden'); document.getElementById('modelPill').click(); });
  ok('+ opens Settings on the Providers tab', await page.evaluate(() => {
    document.getElementById('popAddProv').click();
    const tab = document.querySelector('#settingsTabs [data-tab="providers"]');
    return !document.getElementById('settings').classList.contains('hidden') && tab.classList.contains('active');
  }));

  // the reasoning popover keeps its stacked layout
  await page.evaluate(() => {
    document.getElementById('settings').classList.add('hidden');
    document.getElementById('reasonPill').click();
  });
  ok('reasoning popover keeps the stacked rows', await page.evaluate(() => {
    const row = document.querySelector('#reasonPopList .pop-item');
    return getComputedStyle(row).flexDirection === 'column';
  }));

  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
} finally {
  await browser.close();
  mock.kill(); srv.kill();
}
process.exit(failures ? 1 : 0);
