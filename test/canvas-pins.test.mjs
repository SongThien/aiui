/* Pinned canvas versions, and the per-render injection — the two things a canvas
   needs to be worked on like a repository. Run in a real browser against a real
   server, driving the canvas tools the way a model's tool call does (js/mcp.js
   callTool), and reading the record in this browser (js/canvas-store.js):

   pin / restore
   - a pin is a copy of the live document, under its own id, labelled, filed with
     the turn that pinned it — a `vers` entry in the chat's canvas record, of
     which nothing ever goes to the server;
   - restoring writes the copy back: record and pane follow, and the pins
     themselves stay (a checkout consumes nothing);
   - rewinding a turn drops the pins made at that turn and after it, so the
     canvas's history is never ahead of the transcript's;
   - no label means "list the pins"; an unknown id is an error that lists them;
     an empty canvas refuses to be pinned;
   - a server restart changes nothing: the browser owns the document and its pins.

   render injection
   - render {vars, script} runs the document with `canvasVars` / `canvasArgs` /
     bare globals and a script before its own; the stored document is untouched,
     and the console text the render returns proves the values arrived.
   Run: node test/canvas-pins.test.mjs */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5191;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-canvas-pins-'));
const MARK = `pin_${Date.now().toString(36)}`;

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};
const brief = (s, n = 70) => JSON.stringify(String(s ?? '').slice(0, n));

let slog = '';
const start = () => {
  const p = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (c) => (slog += c)); p.stderr.on('data', (c) => (slog += c));
  return p;
};
let srv = start();

const waitUp = async (url, what) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error(`${what} died:\n${slog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

const browser = await chromium.launch();
let page = null;
try {
  if (!await waitUp(`${BASE}/api/mcp`, 'server')) throw new Error(`server never came up:\n${slog}`);

  page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no first-run modal
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('chatTitle')?.value != null, null, { timeout: 15000 });

  const id = await page.evaluate(async () => {
    const st = await import('/js/state.js');
    if (!st.chat()) st.startChat();
    return st.chat().id;
  });
  ok('a chat exists to hold a canvas', !!id, id);

  // Everything the model does goes through the route chat.js takes for a tool
  // call: js/mcp.js answers a canvas__* call in this page, against the chat's
  // record, with the run meta chat.js passes (the assistant message the tool
  // call belongs to) — that is what a pin is filed under.
  let key = null;
  const turn = (msgId) => {
    key = msgId;
    return page.evaluate(async (m) => (await import('/js/canvas.js')).canvasSnapshot(m), msgId);
  };
  const tool = (name, args, sid = id, meta = { assistantId: key }) => page.evaluate(async ([n, a, sess, mt]) => {
    const mcp = await import('/js/mcp.js');
    if (!mcp.mcpTools.length) await mcp.loadMcp();
    const r = await mcp.callTool({ id: 'c' + Math.random().toString(36).slice(2), name: 'canvas__' + n, args: JSON.stringify(a || {}) }, null, sess, mt);
    return { content: String(r.content || ''), isError: !!r.isError, images: (r.images || []).length, media: (r.media || []).length };
  }, [name, args, sid, meta]);

  const stored = () => page.evaluate(async (i) => {
    const { canvasDocGet } = await import('/js/canvas-store.js');
    const d = await canvasDocGet(i);
    return d ? { content: d.content, type: d.type, vers: d.vers.map((v) => ({ vid: v.vid, label: v.label, key: v.key })) } : null;
  }, id);
  const pane = () => page.evaluate(async () => {
    const { canvas, loadCanvas } = await import('/js/canvas.js');
    await loadCanvas();
    return { content: canvas.content, previewing: canvas.previewing, painted: canvas.painted };
  });
  const paneHas = async (sub, tries = 40) => {
    for (let i = 0; i < tries; i++) {
      const p = await pane();
      if (p.content.includes(sub)) return p;
      await new Promise((r) => setTimeout(r, 100));
    }
    return pane();
  };

  const A = `<!doctype html><h1 id="doc">${MARK} one</h1>`;
  const B = `<!doctype html><h1 id="doc">${MARK} two</h1>`;

  /* ------------------------------- pin ------------------------------- */
  // The record has to exist before a turn can file its snapshot (that is how a
  // real chat starts too: some earlier turn wrote the document).
  await tool('create', { content: `<!doctype html><h1 id="doc">${MARK} zero</h1>` }, id, { assistantId: 'turn-0' });
  await turn('turn-1');
  const made = await tool('create', { content: A });
  ok('the model wrote the document', !made.isError && (await pane()).content.includes('one'), brief(made.content));

  const empty = await tool('pin_version', {});
  ok('pin_version with no label lists the pins, and pins nothing',
    /nothing is pinned/i.test(empty.content) && (await stored()).vers.length === 0, brief(empty.content));

  const first = await tool('pin_version', { label: 'first' });
  ok('a labelled pin answers with an id', /Pinned [a-z0-9]+ "first"/i.test(first.content), brief(first.content));
  const v1 = (await stored()).vers.at(-1);
  ok('the copy is in this browser\'s canvas record', (await stored()).vers.length === 1 && v1.label === 'first', brief(v1));
  ok('…filed with the turn that pinned it', v1.key === 'turn-1', v1.key);
  ok('…and the document itself is untouched by pinning', (await stored()).content === A);
  ok('nothing of it is on the server', (await fetch(`${BASE}/api/canvas?session=${encodeURIComponent(id)}`)).status === 404);

  /* ----------------------------- restore ----------------------------- */
  await turn('turn-2');            // the snapshot of a turn is the document *before* it worked
  await tool('create', { content: B });
  ok('the document moved on', (await paneHas('two')).content.includes('two'));

  const bad = await tool('restore_version', { id: 'nosuchpin' });
  ok('an id that was never pinned is an error, and the pins are listed', bad.isError && bad.content.includes(v1.vid), brief(bad.content));

  const list = await tool('restore_version', {});
  ok('restore_version with no id lists the pins', !list.isError && list.content.includes(v1.vid), brief(list.content));

  const back = await tool('restore_version', { id: v1.vid });
  ok('checking a pin out answers for it', /Restored pin/i.test(back.content), brief(back.content));
  ok('the document is the copy again', (await paneHas('one')).content.includes('one'));
  ok('…in this browser\'s record', (await stored()).content === A);
  ok('no edit mode was left on', (await pane()).previewing === false);
  ok('the pin itself survives its own checkout', (await stored()).vers.length === 1);

  /* --------------------- rewind = revert the copies --------------------- */
  await turn('turn-3');
  const second = await tool('pin_version', { label: 'second' });
  const v2 = (await stored()).vers.at(-1);
  ok('a second pin is filed with its turn', /Pinned/i.test(second.content) && v2.label === 'second' && v2.key === 'turn-3', brief(second.content));
  ok('two pins on the canvas', (await stored()).vers.length === 2, JSON.stringify((await stored()).vers));

  const versBefore = (await stored()).vers.map((v) => ({ vid: v.vid, key: v.key }));
  const histBefore = await page.evaluate(async () => {
    const st = await import('/js/state.js');
    const { canvasHistOf } = await import('/js/canvas-store.js');
    return (await canvasHistOf(st.chat().id)).map((h) => h.key);
  });
  const rewound = await page.evaluate(async (m) => {
    const { canvasRewind, canvas } = await import('/js/canvas.js');
    await canvasRewind(m);
    return canvas.content;
  }, 'turn-2');
  // "rewound to before that turn": the document as it stood when turn-2 started,
  // which is what its snapshot filed — the state before its create.
  ok('rewinding a turn puts its document back', rewound.includes('one'), brief(rewound));
  const after = await stored();
  ok('…and reverts the copies pinned at that turn and after it',
    after.vers.length === 1 && after.vers[0].vid === v1.vid,
    JSON.stringify({ versBefore, histBefore, after: after.vers.map((v) => ({ vid: v.vid, key: v.key })) }));

  /* ------------------- the browser owns it across a restart ------------------- */
  srv.kill();
  await new Promise((r) => setTimeout(r, 500));
  srv = start();
  if (!await waitUp(`${BASE}/api/mcp`, 'server (after restart)')) throw new Error(`server did not come back:\n${slog}`);
  const re = await stored();
  ok('a server restart leaves the document and its pins where they are',
    re.content === A && re.vers.length === 1 && re.vers[0].vid === v1.vid, JSON.stringify({ content: re.content.slice(0, 30), vers: re.vers }));
  const afterRestart = await tool('read', { from: 1, to: 1 });
  ok('and the tools still answer from it', !afterRestart.isError && afterRestart.content.includes(MARK), brief(afterRestart.content));

  /* ------------------------ an empty canvas has no pins ------------------------ */
  const ghost = 'no-such-chat-' + Date.now().toString(36);
  const noDoc = await tool('pin_version', { label: 'nothing' }, ghost);
  ok('pinning an empty canvas is an error', noDoc.isError, brief(noDoc.content));
  const noPin = await tool('restore_version', {}, ghost);
  ok('restoring with nothing pinned says so', noPin.isError, brief(noPin.content));
  const newest = await tool('restore_version', { id: 'newest' });
  ok('"newest" means the latest pin', !newest.isError && /Restored pin/i.test(newest.content), brief(newest.content));

  /* --------------------------- the render injection --------------------------- */
  const INJ = `<!doctype html><html><head><title>${MARK} inject</title></head><body>
<div id="t">plain</div>
<script>
document.getElementById('t').textContent = window.titleSeed || '(no bare global)';
console.log('${MARK} vars=' + canvasVars.who + ' args=' + typeof canvasArgs + ' frozen=' + Object.isFrozen(canvasVars)
  + ' bare=' + window.titleSeed + ' seed=' + window.seed + ' made=' + window.made + ' define=' + canvasDefine('deep.nested', 7) + '/' + (window.deep && window.deep.nested));
<\/script>
</body></html>`;
  const SCRIPT = 'window.seed = canvasVars.who.toUpperCase(); canvasDefine("titleSeed", "T:" + canvasVars.who); canvasDefine("made", window.seed + "!");';

  const sid2 = 'inject-' + Date.now().toString(36);
  const inj = await page.evaluate(async ([src, sc, sess, vars]) => {
    const mcp = await import('/js/mcp.js');
    const { canvasToolsCall } = await import('/js/canvas-tools.js');
    if (!mcp.mcpTools.length) await mcp.loadMcp();
    await canvasToolsCall('create', { content: src }, { sessionId: sess });
    const r = await mcp.callTool({ id: 'i1', name: 'canvas__render', args: JSON.stringify({ vars, script: sc, settleMs: 300 }) }, null, sess);
    const { canvasDocGet } = await import('/js/canvas-store.js');
    const storedDoc = (await canvasDocGet(sess))?.content || '';
    await canvasToolsCall('clear', {}, { sessionId: sess });
    return {
      content: String(r.content || ''), isError: !!r.isError,
      png: String(r.images?.[0] || '').slice(0, 22), media: (r.media || []).length, stored: storedDoc,
    };
  }, [INJ, SCRIPT, sid2, { who: 'viola' }]);

  ok('an injected render answers with a picture', !inj.isError && inj.png.startsWith('data:image/png') && inj.media, brief(inj.content));
  const want = `${MARK} vars=viola args=object frozen=true bare=T:viola seed=VIOLA made=VIOLA! define=7/7`;
  ok('the values arrived: canvasVars, canvasArgs, bare globals, canvasDefine (nested too)',
    inj.content.includes(want), inj.content.slice(0, 1200));
  ok('the injection is reported back to the model', /window\.canvasVars = \{who\}/.test(inj.content) && /-char script/.test(inj.content), inj.content.slice(0, 400));
  // the stored document is the source it was given: no payload, no bootstrap, no
  // trace of the injected script's own text
  ok('the stored document keeps none of it',
    inj.stored.includes('plain') && !inj.stored.includes('__canvasIn') && !inj.stored.includes('canvasInjectBootstrap') && !inj.stored.includes('canvasDefine("titleSeed"'),
    brief(inj.stored, 120));

  const gone = await page.evaluate(async (sess) => (await (await import('/js/canvas-store.js')).canvasDocGet(sess)), sid2);
  ok('clearing leaves the chat with an empty document', !gone?.content, brief(gone?.content));
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill();
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures ? `${failures} canvas-pins check(s) failed` : 'all canvas-pins checks passed');
process.exit(failures ? 1 : 0);
