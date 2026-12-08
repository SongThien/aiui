/* The composer model picker, in its editor-dropdown shape: a provider strip
   (active pill named, the rest icon-sized, "…" folding the overflow), models
   pinned to the top under a "Pinned" label, model names above capabilities and
   tags with effort and context on the right, search behind the magnifier, and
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
const visionId = 'Strata/mock-vision:ista-gsq-rco-iq3_xxs';
const visionLabel = 'Studio Vision';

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
        { id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [withCtx('mock-mini', 131072), { ...withCtx(visionId, 1000000), meta: { display_name: 'Studio Vision' } }] },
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

  // Context metadata comes from the per-model window.
  const names = await rowNames();
  ok('both models are listed with a server name or an ID-based fallback', names.length === 2 && names.includes('Mock mini') && names.includes(visionLabel), names.join(','));
  const tags = await page.locator(`#modelPopList [data-id="${visionId}"] .kind`).allTextContents();
  const visionTitle = 'Studio Vision · ISTA · GSQ · RCO · IQ3 XXS';
  ok('each dash-separated suffix is a tag and underscores join words',
    tags.join('|') === 'ista|gsq|rco|iq3 xxs', tags.join(', '));
  ok('the picker tooltip shows the server name and tags',
    await page.locator(`#modelPopList [data-id="${visionId}"]`).getAttribute('title') === visionTitle);
  ok('a GGUF quant suffix without a tag separator stays in the model name', await page.evaluate(async () => {
    const { tidyModelName } = await import('/js/state.js');
    const { name, tags } = tidyModelName('E:\\models\\mock-vision-q4_k_m.gguf');
    return name === 'Mock vision q4 k m' && tags.length === 0;
  }));
  const metaOf = (name) => page.evaluate((n) => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === n);
    return row?.querySelector('.pi-meta')?.textContent || '';
  }, name);
  ok('row meta shows the context window', (await metaOf('Mock mini')) === '131k' && (await metaOf(visionLabel)) === '1M',
    `${await metaOf('Mock mini')} / ${await metaOf(visionLabel)}`);
  const pickerRowLayout = () => page.locator(`#modelPopList [data-id="${visionId}"]`).evaluate((row) => {
    const name = row.querySelector('.name');
    const details = row.querySelector('.pi-details');
    const badges = row.querySelector('.model-tags');
    const firstTag = badges.querySelector('.kind');
    const nameShare = name.offsetWidth / row.clientWidth;
    const badgeTypes = [...badges.children].map((badge) => badge.classList.contains('cap-chip') ? 'cap' : 'tag');
    return {
      stacked: badges.getBoundingClientRect().top >= name.getBoundingClientRect().bottom,
      nameHasRoom: nameShare >= 0.6 && nameShare <= 0.7,
      nameLarger: parseFloat(getComputedStyle(name).fontSize) > 13.5,
      smallTags: parseFloat(getComputedStyle(firstTag).fontSize) === 8.5,
      capsBeforeTags: badgeTypes[0] === 'cap' && badgeTypes.lastIndexOf('cap') < badgeTypes.indexOf('tag'),
      detailsFit: details.getBoundingClientRect().right <= row.getBoundingClientRect().right,
    };
  });
  const layout = await pickerRowLayout();
  ok('picker gives the larger name two thirds of the row and puts caps before small tags below it',
    Object.values(layout).every(Boolean), JSON.stringify(layout));
  const pickerViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const narrowLayout = await pickerRowLayout();
  ok('picker keeps badges below the name and controls inside the row on a narrow viewport',
    narrowLayout.stacked && narrowLayout.detailsFit);
  await page.setViewportSize(pickerViewport);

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
  await page.fill('#modelSearch', 'Strata');
  const filtered = await rowNames();
  ok('search filters by namespace', filtered.length === 1 && filtered[0] === visionLabel, filtered.join(','));
  await page.fill('#modelSearch', 'Studio');
  ok('picker search matches the server name', (await rowNames()).join('|') === visionLabel);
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
  await page.evaluate((label) => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.querySelector('.name')?.textContent === label);
    row.querySelector('.pi-pin').click();
  }, visionLabel);
  ok('pinned section appears first', await page.evaluate((label) => {
    const sec = document.querySelector('#modelPopList .pop-sec');
    const first = document.querySelector('#modelPopList .pop-item .name');
    return sec?.textContent === 'Pinned' && first?.textContent === label;
  }, visionLabel));
  ok('pin icon flips to the filled pushpin', await page.evaluate(() =>
    !!document.querySelector('#modelPopList .pi-pin.pinned')));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openPop();
  ok('pin survives a reload', (await rowNames())[0] === visionLabel);
  await page.evaluate(() => document.querySelector('#modelPopList .pi-pin').click()); // unpin
  ok('unpin restores the plain order', await page.evaluate(() =>
    !document.querySelector('#modelPopList .pop-sec')));

  // picking a model stamps the pill and closes the popover
  if (await page.locator('#modelPop').isHidden()) await openPop();
  await page.locator(`#modelPopList [data-id="${visionId}"]`).click();
  ok('picking a model shows its server name and tags in the pill', await page.evaluate(({ label, title, tags }) =>
    document.getElementById('modelLabel').textContent === label &&
    document.getElementById('modelPill').title === title &&
    document.getElementById('modelTags').textContent === tags.join(' · ') &&
    document.getElementById('modelCtxBadge').textContent === '1M' &&
    document.getElementById('modelPop').classList.contains('hidden'), { label: visionLabel, title: visionTitle, tags }));

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 797, height: 893 });
  ok('the composer fits tags on a compact text line with context close by', await page.locator('#modelPill').evaluate((pill) => {
    const name = pill.querySelector('#modelLabel');
    const tags = pill.querySelector('#modelTags');
    const bounds = tags.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(name);
    const nameRight = text.getBoundingClientRect().right;
    text.selectNodeContents(tags);
    const contentRight = Math.max(nameRight, text.getBoundingClientRect().right);
    const detailsGap = pill.querySelector('.model-pill-details').getBoundingClientRect().left - contentRight;
    return bounds.top >= name.getBoundingClientRect().bottom && name.scrollWidth <= name.clientWidth &&
      parseFloat(getComputedStyle(name).fontSize) === 15 && bounds.height <= 11 &&
      tags.childElementCount === 0 && tags.scrollWidth <= tags.clientWidth && detailsGap >= 0 && detailsGap <= 8;
  }));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    ok(`mobile toolbar keeps Agent, Reasoning and the model usable at ${width}px`,
      await page.locator('.composer-bar').evaluate((bar) => {
        const controls = ['btnCanvas', 'reasonPill', 'btnSend', 'btnBusySend', 'btnStop'].map((id) => document.getElementById(id));
        const [canvas, reason, send, busySend, stop] = controls;
        const classes = controls.map((node) => node.className);
        const reasonLabel = reason.querySelector('#reasonLabel');
        const originalEffort = reasonLabel.textContent;
        const agent = bar.querySelector('#chatAgent');
        const option = agent.selectedOptions[0];
        const originalAgent = option.textContent;
        const rect = (node) => node.getBoundingClientRect();
        try {
          canvas.classList.remove('hidden');
          reason.classList.add('set');
          reasonLabel.textContent = 'Xhigh';
          option.textContent = 'Assistant with a long profile name';
          const pill = bar.querySelector('#modelPill');
          const label = pill.querySelector('#modelLabel');
          const agentFits = rect(canvas).right <= rect(agent).left && rect(agent).right <= rect(reason).left && rect(agent).width >= 60;
          const fitsBeside = (button) => rect(pill).top >= rect(reason).bottom && label.clientWidth >= 80 &&
            rect(pill).right <= rect(button).left && Math.abs(rect(pill).top - rect(button).top) <= 2 &&
            rect(button).right <= rect(bar).right + 1;
          const idleFits = fitsBeside(send);
          send.classList.add('hidden');
          busySend.classList.remove('hidden');
          stop.classList.remove('hidden');
          return agentFits && idleFits && fitsBeside(busySend) && rect(busySend).right <= rect(stop).left &&
            rect(stop).right <= rect(bar).right + 1;
        } finally {
          controls.forEach((node, i) => { node.className = classes[i]; });
          reasonLabel.textContent = originalEffort;
          option.textContent = originalAgent;
        }
      }));
  }
  await page.setViewportSize(viewport);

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
  ok('row meta shows the reasoning effort', await page.evaluate((id) => {
    const row = [...document.querySelectorAll('#modelPopList .pop-item')]
      .find((r) => r.dataset.id === id);
    return row?.querySelector('.pi-meta')?.textContent === 'High · 1M';
  }, visionId));

  // switching providers from the strip re-renders the list — and must not
  // close the popover (the re-render detaches the clicked pill, which used to
  // make the outside-click closer read the click as "outside")
  await page.evaluate(() => {
    const pill = document.querySelector('#popProvStrip .prov-pill:not(.active)');
    pill.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  ok('strip browses another provider without switching the chat model', await page.evaluate((label) => {
    const on = document.querySelector('#popProvStrip .prov-pill.active .pv-name');
    return on?.textContent === 'second' && !!document.querySelector('#modelPopList .pop-item') &&
      document.getElementById('modelLabel').textContent === label;
  }, visionLabel));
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
  const sheetRow = page.locator(`#mdlList [data-id="${visionId}"]`);
  const sheetTags = await sheetRow.locator('.mdl-name-line .kind').allTextContents();
  ok('Models sheet shows the server name and tags above the exact raw ID',
    await sheetRow.locator('.mdl-name-line b').textContent() === 'Studio Vision' &&
    sheetTags.join('|') === tags.join('|') && await sheetRow.locator('.mdl-raw-id').textContent() === visionId);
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
