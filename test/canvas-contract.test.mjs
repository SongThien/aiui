/* The canvas tool contract — every answer a model gets from a canvas__* call —
   run in a real browser against the module that answers it (js/canvas-tools.js,
   in the page, against the chat's record in js/canvas-store.js). What is pinned
   down here is the wording and the arithmetic the model relies on:
   - create/read/edit/clear round-trip, and a chat with no document reads as
     "(canvas is empty)";
   - read slices lines 1-based and complains past the end; search counts every
     occurrence, is case-insensitive by default, takes context and a limit;
   - edit is scoped to a line range when asked, refuses a find that only lives
     outside it, honours all:true inside the range, and never expands $& ;
   - render describes the job it hands the rasterizer: the document, the mime for
     its type (the stored type by default, auto/svg/html overriding), a pane-sized
     box when no size is given, captureAfterMs and dimensions clamped into the sane
     range, force_restart by default and off on request;
   - pin_version lists what is pinned, restore_version refuses an unknown id and
     lists the pins, and checking one out puts the copy back.
   Run: node test/canvas-contract.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5193;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-canvas-contract-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};
const brief = (s, n = 140) => JSON.stringify(String(s ?? '')).slice(0, n);

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', (c) => (slog += c)); srv.stderr.on('data', (c) => (slog += c));

const browser = await chromium.launch(process.env.AIUI_TEST_BROWSER ? { executablePath: process.env.AIUI_TEST_BROWSER } : {});
let page = null;
const sid = 'contract-' + Date.now().toString(36);
try {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(`${BASE}/api/mcp`)).ok; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error(`server died:\n${slog}`);
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  if (!up) throw new Error(`server never came up:\n${slog}`);

  page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('chatTitle')?.value != null, null, { timeout: 15000 });

  // The tool call, answered in the page by js/canvas-tools.js. This session id is
  // not an open chat: that is exactly how the tools see a chat in the background,
  // and it keeps the run off the chat the page has open.
  const call = (name, args) => page.evaluate(async ([n, a, sess]) => {
    const { canvasToolsCall } = await import('/js/canvas-tools.js');
    const r = await canvasToolsCall(n, a, { sessionId: sess, meta: { assistantId: 'turn-' + n } });
    return { text: String(r.content || ''), isError: !!r.isError, render: r.render || null };
  }, [name, args, sid]);

  const rec = () => page.evaluate(async (s) => {
    const d = await (await import('/js/canvas-store.js')).canvasDocGet(s);
    return d ? { content: d.content, type: d.type } : null;
  }, sid);
  const putDoc = (content, type) => page.evaluate(async ([s, c, t]) => {
    await (await import('/js/canvas-store.js')).canvasDocPut(s, t == null ? { content: c } : { content: c, type: t });
  }, [sid, content, type]);

  /* --------------------------- create / read / edit --------------------------- */
  const wr = await call('create', { content: 'hello <b>world</b>' });
  ok('create answers with the size', !wr.isError && wr.text.includes('chars'), brief(wr.text));
  ok('read round-trips the document', (await call('read', {})).text === 'hello <b>world</b>');
  await call('edit', { find: 'world', replace: 'WORLD', all: true });
  ok('edit replaced it', (await call('read', {})).text === 'hello <b>WORLD</b>');
  const other = await page.evaluate(async () => {
    const r = await (await import('/js/canvas-tools.js')).canvasToolsCall('read', {}, { sessionId: 'no-such-chat-' + Date.now() });
    return r.content;
  });
  ok('a chat with no canvas reads as empty', other === '(canvas is empty)', brief(other));
  const miss = await call('edit', { find: 'nope' });
  ok('an edit that finds nothing is an error', miss.isError, brief(miss.text));

  /* --------------------------------- ranges --------------------------------- */
  const doc = 'keep one\n  use X here\nkeep two\nuse X again';
  await putDoc(doc, 'plaintext');
  const slice = await call('read', { from: 2, to: 3 });
  ok('read returns a 1-based line range verbatim', slice.text === '  use X here\nkeep two', brief(slice.text));
  ok('reading past the end is an error', (await call('read', { from: 99 })).isError);

  const sc = (await call('search', { q: 'use X' })).text;
  ok('search lists the matching lines with a count',
    sc.startsWith('2 matches on 2 lines') && sc.includes('2│  use X here') && sc.includes('4│use X again'), brief(sc));
  ok('search is case-insensitive by default', (await call('search', { q: 'USE X' })).text.startsWith('2 matches'));
  ok('search ignoreCase:false misses', (await call('search', { q: 'USE X', ignoreCase: false })).text.startsWith('No match'));
  const noMatch = await call('search', { q: 'zzz' });
  ok('no match is not an error', !noMatch.isError && noMatch.text.startsWith('No match'), brief(noMatch.text));
  const every = (await call('search', { q: 'e' })).text;
  ok('search counts every occurrence',
    every.startsWith('9 matches on 4 lines') && every.includes('(×3 on this line)'), brief(every.split('\n')[0]));
  ok('search takes context lines and a limit', (await call('search', { q: 'use X', context: 1, limit: 1 })).text.includes('3│keep two'));

  /* ---------------------------------- edit ---------------------------------- */
  const scoped = await call('edit', { find: 'use X', replace: 'USE Y', from: 3, to: 4 });
  ok('an edit scoped to a range leaves the rest alone',
    scoped.text.includes('1 occurrence on original line 4') && (await call('read', {})).text === 'keep one\n  use X here\nkeep two\nUSE Y again', brief(scoped.text));
  const outside = await call('edit', { find: 'use X', replace: 'no', from: 1, to: 1 });
  ok('a find outside the range refuses, with a hint',
    outside.isError && outside.text.includes('does appear outside lines 1-1'), brief(outside.text));
  await putDoc(doc, 'plaintext');
  await call('edit', { find: 'use X', replace: 'U', all: true, from: 2, to: 2 });
  ok('all:true stays inside the range', (await call('read', {})).text === 'keep one\n  U here\nkeep two\nuse X again');
  await putDoc('before\nX X\nskip\nX', 'plaintext');
  const all = await call('edit', { find: 'X', replace: 'Y\nZ', all: true });
  ok('all:true reports original lines even when replacements add lines',
    all.text.includes('3 occurrences on original lines 2, 4') && (await call('read', {})).text === 'before\nY\nZ Y\nZ\nskip\nY\nZ', brief(all.text));
  await putDoc(doc, 'plaintext');
  const multiline = await call('edit', { find: slice.text, replace: 'merged' });
  ok('edit accepts a raw slice and reports the original lines it spans',
    multiline.text.includes('1 occurrence on original lines 2-3') && (await call('read', {})).text === 'keep one\nmerged\nuse X again', brief(multiline.text));
  await putDoc('a$&b', 'plaintext');
  await call('edit', { find: 'a$&b', replace: 'x$&y' });
  ok('the replacement is literal ($& not expanded)', (await call('read', {})).text === 'x$&y');

  /* --------------------------------- render --------------------------------- */
  await putDoc('hello <b>WORLD</b>', 'html');
  const rn = await call('render', { width: 800, height: 600 });
  ok('render hands the rasterizer the document',
    !!rn.render && rn.render.content === 'hello <b>WORLD</b>' && rn.render.mime === 'text/html' && rn.render.width === 800, brief(rn.render));
  ok('render restarts the pane by default', rn.render.force_restart === true);
  ok('captureAfterMs is clamped at the ceiling', (await call('render', { captureAfterMs: 999999 })).render.captureAfterMs === 60000);
  ok('the old settleMs argument still works', (await call('render', { settleMs: 10000 })).render.captureAfterMs === 10000);
  ok('captureAfterMs takes precedence over settleMs', (await call('render', { captureAfterMs: 0, settleMs: 400 })).render.captureAfterMs === 0);
  ok('captureAfterMs is clamped below zero', (await call('render', { captureAfterMs: -50 })).render.captureAfterMs === 0);
  ok('captureAfterMs defaults to 1200', (await call('render', {})).render.captureAfterMs === 1200);
  ok('width is clamped at the ceiling', (await call('render', { width: 99999 })).render.width === 4096);
  ok('width is clamped at the floor', (await call('render', { width: 10 })).render.width === 64);
  ok('force_restart:false passes through', (await call('render', { force_restart: false })).render.force_restart === false);
  const paneSized = (await call('render', {})).render;
  ok('no size means the user’s pane', paneSized.width === null && paneSized.height === null, brief(paneSized));
  ok('type:svg overrides the detection', (await call('render', { type: 'svg' })).render.mime === 'image/svg+xml');
  const ra = (await call('render', { type: 'auto' })).render;
  ok('type:auto detects html', ra.mime === 'text/html' && ra.type === 'auto', brief(ra));

  await putDoc('<svg xmlns="http://www.w3.org/2000/svg"><rect width="9" height="9"/></svg>', 'svg');
  const rt = (await call('render', {})).render;
  ok('render defaults to the stored type', rt.mime === 'image/svg+xml' && rt.type === 'svg', brief(rt));
  await putDoc('plain words');                 // a write that carries no type
  ok('a write with no type keeps the stored type', (await rec()).type === 'svg');
  ok('and render still defaults to it', (await call('render', {})).render.type === 'svg');
  await putDoc('x', 'nope');
  ok('an unknown type is stored as html', (await rec()).type === 'html');

  /* ------------------------- clear, and the pinned copies ------------------------- */
  await putDoc('<svg xmlns="http://www.w3.org/2000/svg"><rect width="9" height="9"/></svg>', 'svg');
  await call('clear', {});
  ok('clear empties the document', (await call('read', {})).text === '(canvas is empty)');
  ok('…and resets the type to html', (await rec()).type === 'html');

  const noPin = await call('pin_version', {});
  ok('an empty canvas cannot be pinned', noPin.isError && /empty/i.test(noPin.text), brief(noPin.text));
  await putDoc('<b>keep me</b>', 'html');
  const pinned = await call('pin_version', { label: 'one' });
  ok('a pin answers with its id and size', /Pinned [a-z0-9]+ "one": \d+ chars/.test(pinned.text), brief(pinned.text));
  const listing = await call('pin_version', {});
  ok('pin_version with no label lists what is pinned', !listing.isError && /"one"/.test(listing.text), brief(listing.text));
  const explicitList = await call('list_versions', {});
  ok('list_versions lists pins without changing them', !explicitList.isError && /"one"/.test(explicitList.text), brief(explicitList.text));
  const badPin = await call('restore_version', { id: 'zz' });
  ok('restoring a pin that is not there lists what is', badPin.isError && /Pinned:/.test(badPin.text), brief(badPin.text));
  const vid = (pinned.text.match(/Pinned ([a-z0-9]+)/) || [])[1] || '';
  const back = await call('restore_version', { id: vid });
  ok('restoring a pin checks it out', !back.isError && /Restored pin/.test(back.text), brief(back.text));
  ok('the document is the copy again', (await call('read', {})).text === '<b>keep me</b>');
  await call('clear', {});
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  if (page) await page.evaluate(async (s) => (await import('/js/canvas-store.js')).canvasDocDelete(s), sid).catch(() => {});
  await browser.close().catch(() => {});
  srv.kill();
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures ? `${failures} canvas-contract check(s) failed` : 'all canvas-contract checks passed');
process.exit(failures ? 1 : 0);
