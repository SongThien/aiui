/* Token-counting traffic: one model turn must fire its one completion plus a
   bounded, correct-model set of counting requests — and Regenerate, which
   re-counts an unchanged request, must not re-fire the counting burst (the
   request storm a llama.cpp server logs when counts and completions multiply).
   Run: node test/tokcount.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.TOKCOUNT_PORT || 5183);
const MOCK = Number(process.env.TOKCOUNT_MOCK || 5201);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-tokcount-'));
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
const calls = []; // { kind, model } per provider-bound request
const tally = () => {
  const t = new Map();
  for (const c of calls) t.set(`${c.kind} ${c.model}`, (t.get(`${c.kind} ${c.model}`) || 0) + 1);
  return t;
};
const n = (t, kind, model) => [...t.entries()].filter(([k]) => k.startsWith(kind) && k.includes(model)).reduce((s, [, v]) => s + v, 0);

try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: `http://localhost:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-vision', models: [] }] }),
  });
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  page.on('request', (r) => {
    if (!r.url().includes('/proxy/')) return;
    const u = r.url();
    let kind = null;
    if (u.includes('/tokenize')) kind = 'tokenize';
    else if (u.includes('/input_tokens')) kind = 'input_tokens';
    else if (u.includes('/chat/completions')) kind = 'completion';
    else if (u.includes('/props') || u.includes('/models')) kind = 'listing';
    if (!kind) return;
    let model = '';
    try { model = JSON.parse(r.postData() || '{}').model || ''; } catch { /* not json */ }
    calls.push({ kind, model });
  });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500); // boot probes land here

  // Counting is armed by the first real send, never by loading the page or
  // switching models: a tokenize/input_tokens call names a model, and a
  // llama.cpp-style server loads it — a load the user never asked for that
  // blocks the very switch they were about to make.
  const boots = tally();
  const bootCount = n(boots, 'tokenize', '') + n(boots, 'input_tokens', '');
  ok('boot: no counting before the first send', bootCount === 0, `got ${bootCount} (probes: ${[...boots.keys()].filter((k) => k.includes('mock')).join(', ') || 'none'})`);

  // A model switch alone must not stand the guard down either.
  calls.length = 0;
  await page.evaluate(async () => {
    const { chooseModel } = await import('/js/settings.js');
    chooseModel('p1', 'mock-mini');
  });
  await page.waitForTimeout(1500);
  const switchT = tally();
  const switchCount = n(switchT, 'tokenize', '') + n(switchT, 'input_tokens', '');
  ok('model switch: no counting until something is sent', switchCount === 0, `got ${switchCount}`);
  await page.evaluate(async () => {
    const { chooseModel } = await import('/js/settings.js');
    chooseModel('p1', 'mock-vision');
  });

  const idle = () => page.waitForFunction(() => {
    const stop = document.getElementById('btnStop');
    return stop && stop.classList.contains('hidden');
  }, null, { timeout: 30000 });
  // A known window, so the meter counts. Roomy on purpose: the canvas and alarm
  // tools are answered in the browser, so their schemas ride every request
  // (~3.5k tokens with the system prompt). On a small window a two-message chat
  // is already at the compact threshold, auto-compact fires, has nothing to
  // fold, and the request is refused as too large — no completion at all, and
  // this suite is about the shape of the traffic, not the size of the window.
  await page.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    settings.contextWindow = 16384;
  });

  calls.length = 0;
  await page.fill('#input', 'hello there');
  await page.press('#input', 'Enter');
  await idle(); await page.waitForTimeout(1000);
  const send1 = tally();
  ok('send: exactly one completion', n(send1, 'completion', 'mock-vision') === 1, `got ${n(send1, 'completion', 'mock-vision')}`);
  ok('send: token requests carry the current model', [...send1.keys()].every((k) => !/tokenize|input_tokens/.test(k) || k.includes('mock-vision')), JSON.stringify([...send1.keys()]));
  const counted1 = n(send1, 'tokenize', '') + n(send1, 'input_tokens', '');
  ok('send: counting burst is bounded', counted1 > 0 && counted1 <= 12, `got ${counted1}`);

  // While a round is in flight the meter grows with what the model generates:
  // the round's measured prompt + a local chars-per-token guess of the output
  // streamed so far (answer text, thinking, tool-call JSON) — no tokenize call
  // rides the stream.
  const live = await page.evaluate(async () => {
    const st = await import('/js/state.js');
    const ctx = await import('/js/context.js');
    const { renderHints } = await import('/js/render.js');
    const c = st.chat();
    const a = c.messages[c.messages.length - 1];
    const previous = { content: a.content, thinking: a.thinking, rounds: a.rounds };
    a.content = 'old text '.repeat(100);
    a.thinking = 'old thinking '.repeat(100);
    a.rounds = [{ text: a.content, think: a.thinking, calls: [{ id: 'prior-call', name: 'prior_tool', args: '{}', result: 'done' }] }];
    st.settings.contextWindow = 16384; // the same known window as above, so the meter paints a count
    st.setBusy(true);
    await ctx.prepareMessages(c, { p: st.prov(c) });
    const prompt = ctx.ctxStats(c).used;
    const base = ctx.peek(c, st.prov(c), []).used;
    a.content += 'x'.repeat(4000); // exactly 1000 more tokens at the 4-chars-per-token guess
    const grew = ctx.peek(c, st.prov(c), []).used;
    renderHints();
    const text = document.getElementById('tokenHint').textContent;
    const title = document.getElementById('tokenHint').title;
    const thread = document.querySelector('.thread-inner');
    const assistantNode = thread.querySelector('.msg.assistant');
    a.content += 'x'.repeat(56_000);
    renderHints();
    const warning = thread.querySelector('.ctx-warning')?.textContent;
    const highMeter = document.getElementById('tokenHint').textContent;
    a.content = a.content.slice(0, -56_000);
    renderHints();
    const warningCleared = !thread.querySelector('.ctx-warning');
    const sameAssistantNode = assistantNode === document.querySelector('.thread-inner .msg.assistant');
    Object.assign(a, previous);
    st.setBusy(false);
    renderHints();
    return { prompt, base, grew, text, title, warning, highMeter, warningCleared, sameAssistantNode };
  });
  ok('live: the measured prompt already includes earlier rounds', live.base === live.prompt, `meter=${live.base}, prompt=${live.prompt}`);
  ok('live: meter grows with the streamed output', live.grew - live.base === 1000, `got +${live.grew - live.base}`);
  ok('live: meter paints mid-run and says so', /\d+ messages/.test(live.text) && /streaming/i.test(live.title), `${live.text} — ${live.title.slice(0, 80)}`);
  const highPercent = live.highMeter.match(/\((\d+%)\)/)?.[1];
  ok('live: thread warning agrees with the meter and clears when usage drops',
    !!highPercent && live.warning?.includes(highPercent) && live.warningCleared && live.sameAssistantNode, live.warning);

  // The meter's usage wheel + the click-to-full breakdown popover: the wheel's
  // arc is the painted share, and a click opens #ctxPop with the window,
  // usable budget, message count and count mode (plus the Compact trigger the
  // meter itself used to carry). Toggle, cross-pop and outside/Escape closes
  // follow the model popover's rules (js/settings.js).
  await page.evaluate(async () => {
    const st = await import('/js/state.js');
    const { renderHints } = await import('/js/render.js');
    st.settings.contextWindow = 16384;
    renderHints();
  });
  const wheel = await page.evaluate(() => {
    const ring = document.querySelector('#tokenHint .wheel-ring');
    return { present: !!ring, dash: ring?.getAttribute('stroke-dasharray'), off: ring?.getAttribute('stroke-dashoffset') };
  });
  ok('wheel: ring tracks the painted share', wheel.present && Number(wheel.off) < Number(wheel.dash), `${wheel.off}/${wheel.dash}`);
  await page.keyboard.press('Escape'); // the first-run Settings sheet may be up — the meter sits under it
  await page.click('#tokenHint');
  const pop = await page.evaluate(() => {
    const p = document.getElementById('ctxPop');
    return {
      open: !p.classList.contains('hidden'),
      rows: [...p.querySelectorAll('.ctx-row')].map((r) => r.textContent.trim()),
      compact: !!p.querySelector('.ghost'),
    };
  });
  ok('wheel: click opens the breakdown', pop.open && pop.rows.length >= 4 && /Next request/.test(pop.rows[0]) && /Usable/.test(pop.rows[1]), JSON.stringify(pop.rows));
  ok('wheel: breakdown carries a Compact button', pop.compact);
  await page.click('#thread');
  ok('wheel: outside click closes it', await page.evaluate(() => document.getElementById('ctxPop').classList.contains('hidden')));

  // Regenerate re-counts the very same request shape: the counting caches must
  // serve it — no second burst, still exactly one completion.
  calls.length = 0;
  await page.evaluate(async () => {
    const { regenerate } = await import('/js/chat.js');
    const { chat } = await import('/js/state.js');
    regenerate(chat().messages.find((m) => m.role === 'assistant').id);
  });
  await idle(); await page.waitForTimeout(1000);
  const regen = tally();
  ok('regenerate: exactly one completion', n(regen, 'completion', 'mock-vision') === 1, `got ${n(regen, 'completion', 'mock-vision')}`);
  const counted2 = n(regen, 'tokenize', '') + n(regen, 'input_tokens', '');
  ok('regenerate: counts served from cache (no new burst)', counted2 === 0, `got ${counted2} ${JSON.stringify(calls.filter((x) => /tokenize|input_tokens/.test(x.kind)))}`);

  // A model switch is a new tokenizer identity: counts re-probe once for the
  // new model, and nothing carries the old one. (chooseModel runs in-page; on
  // some machines the evaluate lands while Chromium recycles the evaluation
  // context around the tokenizer traffic — the page itself is untouched — so
  // verify the switch took and run it again if it genuinely did not.)
  calls.length = 0;
  const switchModel = () => page.evaluate(async () => {
    const { chooseModel } = await import('/js/settings.js');
    chooseModel('p1', 'mock-mini');
  }).catch(async (e) => {
    if (!/Execution context was destroyed/i.test(String(e))) throw e;
    const took = await page.evaluate(() => (async () => {
      const { prov } = await import('/js/state.js');
      return prov().model === 'mock-mini';
    })());
    if (!took) await switchModel();
  });
  await switchModel();
  await page.fill('#input', 'and now a second turn');
  await page.press('#input', 'Enter');
  await idle(); await page.waitForTimeout(1000);
  const send2 = tally();
  ok('after switch: exactly one completion on the new model', n(send2, 'completion', 'mock-mini') === 1, `got ${n(send2, 'completion', 'mock-mini')}`);
  ok('after switch: no request carries the old model', [...send2.keys()].every((k) => !k.includes('mock-vision')), JSON.stringify([...send2.keys()]));
  ok('after switch: counts probe the new model', n(send2, 'tokenize', 'mock-mini') + n(send2, 'input_tokens', 'mock-mini') > 0);

  const favicon = await page.request.get(BASE + '/favicon.ico');
  const icon = await favicon.body();
  const entryCount = icon.length >= 6 ? icon.readUInt16LE(4) : 0;
  const squareSizes = new Set();
  if (icon.length >= 6 + entryCount * 16 && icon.readUInt16LE(2) === 1) {
    for (let entry = 0; entry < entryCount; entry++) {
      const offset = 6 + entry * 16;
      const width = icon[offset] || 256;
      const height = icon[offset + 1] || 256;
      if (width === height) squareSizes.add(width);
    }
  }
  ok('favicon ICO includes 16px and 32px icons', favicon.ok() && favicon.headers()['content-type'] === 'image/x-icon'
    && squareSizes.has(16) && squareSizes.has(32), 'square sizes: ' + [...squareSizes].join(', '));

  const probes = [];
  const counts = [];
  let countPath = '/v1/chat/completions/input_tokens';
  let releaseProbes;
  const allProbesStarted = new Promise((resolve) => { releaseProbes = resolve; });
  const probeTimeout = setTimeout(releaseProbes, 3000);
  let concurrent = false;
  await page.route('**/proxy/aiui-tokenizer.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace('/proxy/aiui-tokenizer.test', '');
    const body = route.request().postDataJSON();
    if (body.messages?.[0]?.content === 'ping' || body.content === 'ping') {
      probes.push(path);
      if (probes.length === 6) {
        concurrent = true;
        clearTimeout(probeTimeout);
        releaseProbes();
      }
      await allProbesStarted;
    } else {
      counts.push(path);
    }
    if (path === countPath) await route.fulfill({ json: { input_tokens: 42 } });
    else await route.fulfill({ status: 404 });
  });
  const countWithMock = (content) => page.evaluate(async (text) => {
    const { armTokens, requestTokens } = await import('/js/context-tokens.js');
    const provider = { id: 'discovery', baseUrl: 'https://aiui-tokenizer.test/v1', useProxy: true, model: 'test' };
    armTokens(provider);
    return requestTokens([{ role: 'user', content: text }], null, provider);
  }, content);
  const firstCount = await countWithMock('first count');
  ok('tokenizer discovery starts all candidates together', firstCount === 42 && concurrent && new Set(probes).size === 6);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const afterReload = await countWithMock('new prompt after reload');
  ok('reload reuses the working tokenizer', afterReload === 42 && probes.length === 6 && counts.at(-1) === countPath);
  countPath = '/chat/completions/input_tokens';
  const afterFailure = await countWithMock('after provider route changed');
  ok('a 404 rediscovers the tokenizer and retries on the new route', afterFailure === 42 && probes.length === 12
    && counts.at(-2) === '/v1/chat/completions/input_tokens' && counts.at(-1) === countPath);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const afterSecondReload = await countWithMock('confirm updated route');
  ok('the replacement tokenizer survives reload', afterSecondReload === 42 && probes.length === 12 && counts.at(-1) === countPath);
} catch (err) {
  ok('test ran', false, String(err?.message || err));
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
console.log(failures ? `${failures} token-count traffic check(s) failed` : 'all token-count traffic checks passed');
process.exit(failures ? 1 : 0);
