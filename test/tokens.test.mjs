/* Exact token counting, end to end, in a real browser. A throwaway server.js
   + the mock provider (which serves llama.cpp-style /tokenize and
   /v1/chat/completions/input_tokens with a deterministic ceil(chars/2)
   "tokenizer") drive the page's own context manager:

     1. whole-request counting — peekAsync/prepareMessages report the server's
        own number, template framing and tool schemas included, not a chars/4
        guess;
     2. the synchronous meter — peek() serves the exact count from the cache
        once the async path has landed it;
     3. per-string counting — a model without the whole-request endpoint still
        counts every text piece exactly (framing constants stay);
     4. fallback — a provider with no tokenizer endpoints at all keeps the
        characters-per-token estimate.

   Run: node test/tokens.test.mjs   (spawns its own server + mock provider) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.TOKENS_PORT || 5177);
const MOCK = Number(process.env.MOCK_PORT || 5198);
const DEAD = 5999; // nothing listens here — the "no tokenizer" provider
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-tokens-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const waitUp = async (url, proc, what, log) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (proc.exitCode != null) throw new Error(`${what} died:\n${log()}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} never came up:\n${log()}`);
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

const browser = await chromium.launch();
try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  const out = await page.evaluate(async ({ mockBase, deadBase }) => {
    const ctx = await import('/js/context.js');
    const tokMod = await import('/js/context-tokens.js');
    const st = await import('/js/state.js');
    st.settings.contextWindow = 8192;      // a known window for every check below

    // the request the meter describes: system prompt (the default) + one
    // tool-bearing exchange, replayed the way buildMessages sends it
    const c = { id: 'tok-test', title: 't', providerId: 'none', messages: [
      { id: 'u1', role: 'user', content: 'Count me exactly, please.', ts: 0 },
      { id: 'a1', role: 'assistant', content: 'Counting.', rounds: [{ text: 'Counting.', think: 'Let me count.', field: 'reasoning_content', calls: [] }], ts: 1 },
      { id: 'u2', role: 'user', content: 'Now again.', ts: 2 },
    ] };
    const provCount = { id: 'pc', preset: 'custom', baseUrl: `${mockBase}/v1`, apiKey: 'k', useProxy: true, model: 'mock-vision', models: [] };
    const provText  = { id: 'pt', preset: 'custom', baseUrl: `${mockBase}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [] };
    const provNone  = { id: 'pn', preset: 'custom', baseUrl: `${deadBase}/v1`, apiKey: 'k', useProxy: true, model: 'whatever', models: [] };

    const msgs = ctx.buildMessages(c);
    const tools = [{ type: 'function', function: { name: 'echo', description: 'say it back', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }];

    // the mock's own rules: ceil(chars/2) per string, 4 framing tokens per
    // message, 2 per tool call, 3 for the tool schemas, 1 for BOS
    const tok = (s) => Math.ceil(String(s ?? '').length / 2);
    let want = 1; // BOS
    for (const m of msgs) {
      want += 4 + tok(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
      if (typeof m.reasoning_content === 'string') want += tok(m.reasoning_content);
      for (const tc of m.tool_calls || []) want += 2 + tok((tc.function?.arguments || '') + (tc.function?.name || ''));
    }
    want += 3 + tok(JSON.stringify(tools));

    // 1. whole-request counting — the provider's own number, tools included.
    //    prepareMessages is the send that arms counting for this provider+model
    //    (before it, every counting path stays local — see armTokens in
    //    js/context.js), so it runs first.
    const prepared = await ctx.prepareMessages(c, { p: provCount, tools });
    const s1 = ctx.ctxStats();
    const p1 = await ctx.peekAsync(c, provCount, tools);
    // 2. the synchronous meter serves the landed exact count from the cache
    const p2 = ctx.peek(c, provCount, tools);
    // 3. per-string counting: mock-mini has no input_tokens endpoint, so every
    //    text piece is counted exactly and only the framing stays estimated
    await ctx.prepareMessages(c, { p: provText, tools: [] }); // arms the text tokenizer
    const p3 = await ctx.peekAsync(c, provText, []);
    const est3 = ctx.peek(c, provText, []);
    const textWant = 5 * msgs.length + msgs.reduce((s, m) => s + tok(m.content || '') + tok(m.reasoning_content ?? ''), 0);
    const guess3 = 5 * msgs.length + msgs.reduce((s, m) => s + Math.ceil(String(m.content || '').length / 4) + Math.ceil(String(m.reasoning_content ?? '').length / 4), 0);
    // 4. fallback: no tokenizer endpoints at all → characters-per-token guess
    await ctx.prepareMessages(c, { p: provNone, tools: [] }); // arms; the probe finds nothing
    const p4 = await ctx.peekAsync(c, provNone, []);

    // 5. image pricing: from the real pixel size (one token per 28×28 patch),
    //    not the flat guess — primed by primeImageDims, read by estimate()
    const mkPic = (w, h) => { const cv = document.createElement('canvas'); cv.width = w; cv.height = h; return cv.toDataURL('image/png'); };
    const big = mkPic(1568, 288);  // ceil(1568·288 / 784) = 576 patch tokens
    const small = mkPic(56, 28);   // 2 patch tokens
    const imgMsg = (url) => [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }];
    const imgBefore = tokMod.estimate(imgMsg(big), null, provNone); // size unknown → flat fallback
    await tokMod.primeImageDims(imgMsg(big));
    const imgBig = tokMod.estimate(imgMsg(big), null, provNone);
    await tokMod.primeImageDims(imgMsg(small));
    const imgSmall = tokMod.estimate(imgMsg(small), null, provNone);
    const imgUnknown = tokMod.estimate(imgMsg('data:image/png;base64,AAAA'), null, provNone);

    return {
      want, used1: p1.used, exact1: p1.exact, usedPrep: s1.used, exactPrep: s1.exact,
      used2: p2.used, exact2: p2.exact,
      used3: p3.used, used3s: est3.used, textWant, guess3,
      used4: p4.used, exact4: p4.exact,
      shapeOk: JSON.stringify(prepared) === JSON.stringify(msgs),
      roles: msgs.map((m) => m.role).join(','),
      imgBefore, imgBig, imgSmall, imgUnknown,
    };
  }, { mockBase: `http://localhost:${MOCK}`, deadBase: `http://localhost:${DEAD}` });

  ok('whole-request count is exact (peekAsync)', out.exact1 && out.used1 === out.want, `got ${out.used1}, want ${out.want}`);
  ok('prepareMessages counts exact', out.exactPrep && out.usedPrep === out.want, `got ${out.usedPrep}`);
  ok('request untouched while it fits', out.shapeOk, `roles: ${out.roles}`);
  ok('sync peek serves the exact count from cache', out.exact2 && out.used2 === out.want, `got ${out.used2}`);
  ok('per-string counting without the request endpoint', out.used3 === out.textWant && out.used3s === out.textWant,
    `got ${out.used3}/${out.used3s}, want ${out.textWant} (chars/4 guess would say ${out.guess3})`);
  ok('no tokenizer endpoints → estimate, never "exact"', !out.exact4 && out.used4 > 0, `used=${out.used4}`);
  ok('unprimed image reads the flat fallback', out.imgBefore === 5 + 1000, `got ${out.imgBefore}`);
  ok('primed image priced from pixels (1568×288 → 576)', out.imgBig === 5 + 576, `got ${out.imgBig}`);
  ok('small image priced cheap (56×28 → 2)', out.imgSmall === 5 + 2, `got ${out.imgSmall}`);
  ok('still-unknown url keeps the fallback', out.imgUnknown === 5 + 1000, `got ${out.imgUnknown}`);
  ok('no page errors', pageErrors.length === 0, pageErrors[0] || '');
} catch (err) {
  ok('test ran', false, String(err?.message || err));
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
process.exit(failures ? 1 : 0);
