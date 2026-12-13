/* Canvas pane: live preview, editing, turn diffs and rewinding. */
import { busy, chat, load, saveChats, settings } from './state.js';
import { canvasDocGet, canvasDocPut, canvasPin, canvasRevertTo, canvasRevisionGet, canvasSnap, canvasVerIndex, canvasVerRestore } from './canvas-store.js';
import { headers, run } from './chat.js';
import { contextFor } from './context.js';
import { consoleCaptureBootstrap, foreignSvg, liveCaptureBootstrap, rasterFromSvg, rasterizeCanvas, rasterSurface, snapshotBootstrap } from './mcp.js';
import { recordCanvasVideo } from './canvas-video.js';
import { $, dismiss, esc, md, notify, toast, uid } from './util.js';
import { resolveMediaRefs } from './media.js';
import { renderChatList, renderThread } from './render.js';
import { flushServerChats, startChat } from './state.js';
import { serverMode } from './server-api.js';

const canvasWide = window.matchMedia('(min-width: 1100px)'); // keep in sync with the #canvas media query in css/responsive.css
/* The pane starts open on a wide screen (empty state included) so you can init
   the canvas yourself — but closing it is a choice we respect: nothing the model
   does pops it back open. It only redraws once you open it again. */
const closedByUser = () => localStorage.getItem('aiui.canvasClosed') === '1';
/* The turn a pinned copy is filed under, as the canvas record knows it.
   The pane files the document under the assistant message id that a turn starts
   (chat.js: canvasSnapshot(a.id)) — the same id every canvas tool call of that
   turn carries in its meta. So this is the one key shared by the pane's history
   and a pin, which is what lets rewinding a turn also undo what that turn
   pinned. */
function canvasTurnKey(meta = {}) {
  const id = meta.assistantId || meta.callId || null;
  return id ? String(id) : null;
}

/* "1200 chars (40 lines)" — what a canvas tool says about the document it
   touched. The line count is the useful half: it is how "replace lines 70-90"
   is aimed. Both halves share one source so the tool answers never drift. */
function contentLength(text) {
  const s = String(text || '');
  const n = s.split('\n').length;
  return `${s.length} chars${n > 1 ? ` (${n} lines)` : ''}`;
}

const canvas = { chatId: null, content: '', type: 'html', loaded: '', painted: null, paintEngine: null, dirty: false, editing: false, previewing: false, live: false, open: canvasWide.matches && !closedByUser(), pending: false };
let versionPreview = null;
let pinnedVersions = [];
let previewRequest = 0;
let capturingCanvas = false;

function updateVersionList(doc) {
  pinnedVersions = [...(doc?.vers || [])].sort((a, b) => b.ts - a.ts);
  if (versionPreview?.kind === 'pin' && !pinnedVersions.some(v => v.vid === versionPreview.vid)) versionPreview = null;
  paintVersionList();
}

function paintVersionList() {
  const select = $('canvasVersions');
  select.replaceChildren(new Option('Current canvas', ''), ...pinnedVersions.map(v => new Option(`📌 ${v.label || 'Pinned'} · ${new Date(v.ts).toLocaleString()}`, 'pin:' + v.vid)));
  if (versionPreview?.kind === 'revision') {
    // Show the active preview in the closed control, without offering it in the menu.
    const previewOption = new Option(versionPreview.action === 'create' ? 'Previewing create' : 'Previewing edit', 'revision:' + versionPreview.vid);
    previewOption.hidden = true;
    select.appendChild(previewOption);
  }
  select.value = versionPreview ? versionPreview.kind + ':' + versionPreview.vid : '';
}

$('canvasVersions').addEventListener('change', (e) => {
  previewRequest++;
  const pin = pinnedVersions.find(v => 'pin:' + v.vid === e.target.value);
  versionPreview = pin ? { ...pin, kind: 'pin' } : null;
  paintVersionList();
  canvas.painted = null;
  syncCanvas();
});
$('canvasVersions').addEventListener('focus', () => {
  const id = canvasSession();
  canvasDocGet(id).then(doc => { if (canvasSession() === id) updateVersionList(doc); }).catch(() => {});
});

async function previewCanvasCall(id, callId, pinId = '') {
  if (canvasSession() !== id) return;
  if (canvas.editing && canvas.dirty) { toast('Apply or revert your canvas edits before previewing a version.', 'err'); return; }
  const request = ++previewRequest;
  const active = () => canvasSession() === id && request === previewRequest;
  if (canvas.chatId !== id) await loadCanvas({ silent: true });
  if (!active()) return;
  let row;
  try {
    if (pinId) {
      const doc = await canvasDocGet(id);
      if (!active()) return;
      updateVersionList(doc);
      row = pinnedVersions.find(v => v.vid === pinId);
    } else {
      row = await canvasRevisionGet(id, callId);
    }
  } catch {
    if (active()) toast('Could not load the canvas version.', 'err');
    return;
  }
  if (!active() || canvas.dirty) return;
  if (!row) { toast('This version is no longer available or was not recorded.', 'err'); return; }
  canvas.editing = false; canvas.previewing = false;
  versionPreview = { ...row, kind: pinId ? 'pin' : 'revision' };
  paintVersionList();
  canvas.painted = null;
  setCanvasOpen(true);
}

const canvasSession = () => chat()?.id || 'default';
const fmtSize = (n) => (n < 1024 ? `${n} chars` : `${(n / 1024).toFixed(1)} KB`);

/* The live document's console: the capture bootstrap streams entries over as
   they happen, the strip at the bottom of the pane shows them, and a live
   canvas__render carries them to the model. Reset on every repaint — a new run
   starts a new log. */
let canvasLogs = [];          // [{kind, text}] — newest last, capped
let canvasLogTotal = 0;       // everything the run printed, ring cap included
let consoleOpen = false;
let consoleTimer = 0;
const resetCanvasConsole = () => { canvasLogs = []; canvasLogTotal = 0; consoleOpen = false; paintCanvasConsole(); };

/* The strip: a one-line bar until anything is logged, then it grows a list on
   click. Rendering is coalesced — a game logging in a loop must not rebuild
   the list per frame. */
function paintCanvasConsole() {
  const box = $('canvasConsole');
  if (!box) return;
  const has = canvasLogs.length > 0;
  box.classList.toggle('hidden', !has);
  box.classList.toggle('open', has && consoleOpen);
  $('canvasConsoleBar').setAttribute('aria-expanded', String(has && consoleOpen));
  box.classList.toggle('has-error', canvasLogs.some((l) => l.kind === 'error'));
  $('canvasConsoleN').textContent = has
    ? canvasLogTotal > canvasLogs.length ? `${canvasLogs.length}+` : String(canvasLogs.length)
    : '';
  $('canvasConsoleOut').classList.toggle('hidden', !has || !consoleOpen);
  if (!has || !consoleOpen) return;
  clearTimeout(consoleTimer);
  consoleTimer = setTimeout(() => {
    const out = $('canvasConsoleOut');
    out.replaceChildren(...canvasLogs.map((l) => {
      const div = document.createElement('div');
      div.className = 'cc-line cc-' + l.kind;
      div.textContent = l.text;
      return div;
    }));
    out.scrollTop = out.scrollHeight;
  }, 150);
}

/* THE DOCUMENT, IN THIS BROWSER
   The chat lives here, and the canvas is part of it, so the document — with its
   per-turn history and its pinned versions — is one record in js/canvas-store.js,
   keyed by chat id. Nothing of it goes to the server: the pane, the rewind and
   the canvas tools (js/canvas-tools.js) all read and write that record, so there
   is no copy to keep in step and nothing to hand over at a turn's start.

   - canvasFetch: the pane's own write (an edit, a type change, a revert).
   - canvasApplyDoc: a canvas tool wrote the record; bring the pane along. */

async function canvasFetch(method, content, type) {
  if (method !== 'GET' && serverMode() && !chat()) {
    const created = startChat();
    $('chatTitle').value = created.title;
    renderChatList();
  }
  const session = canvasSession();
  if (method === 'GET') return (await canvasDocGet(session)) || { content: '', type: 'html', hist: [], vers: [] };
  if (serverMode() && !await flushServerChats()) throw new Error('Save the chat before editing its canvas.');
  const rec = await canvasDocPut(session, { content, type: type ?? canvas.type });
  if (canvasSession() === session) canvas.chatId = session;
  return { ok: true, content: rec.content, type: rec.type };
}

/* The document a tool just wrote belongs to this chat, so the pane shows it. This
   is the tail of loadCanvas without a read: the record is already written. A run
   in the background writes its own chat's record, and that chat has no pane. */
function canvasApplyDoc(id, content, type) {
  if (id !== canvasSession() || canvasSession() !== id) return;
  const changed = content !== canvas.content || (type || 'html') !== canvas.type;
  if (canvas.dirty) {
    if (changed) notify('The model rewrote the canvas while you were editing — your text is untouched.', 'warn', { id: 'canvas', title: 'Canvas changed underneath you' });
    return;
  }
  // a document that appeared while the pane is shut lights the composer button;
  // it is no reason to yank the pane open on top of the chat
  if (changed && content.trim() && !canvas.open) { canvas.pending = true; syncCanvas(); return; }
  restoreCanvasDoc(content, type);
  canvasDocGet(id).then(doc => { if (canvasSession() === id) { updateVersionList(doc); syncCanvas(); } }).catch(() => {});
}

/* Wrapped so a fragment, a full page or an <svg> document all preview the same
   way. The preview runs inline scripts (so HTML games and interactive docs
   actually work) but stays in a locked-down opaque origin: no access to the app,
   its storage, or its API. Images, media, styles, fonts and scripts load from
   anywhere, but the document's own JS cannot talk to the network — connect-src
   allows only data:/blob: (the bytes paint time inlined for its media, and
   object URLs it made from them), so `fetch('aiui-media://…')` inside a script
   resolves to its bytes while real hosts stay refused — Settings → Display →
   "Allow canvas network access"
   (settings.canvasNet) opens connect-src to http/https for documents that call
   real APIs; the sandbox and CORS still apply to those calls. `extraHead` lets
   the render snapshotter slip its bootstrap in after the CSP meta. */
const canvasCsp = () =>
  'default-src \'none\'; img-src data: blob: http: https:; media-src data: blob: http: https:; style-src \'unsafe-inline\' http: https:; font-src data: http: https:; script-src \'unsafe-inline\' http: https:; worker-src blob:; connect-src ' +
  (settings.canvasNet ? 'data: blob: http: https;' : 'data: blob:;') + ' form-action \'none\'';

/* THE PER-RENDER INJECTION (canvas__render {vars, script, scriptTiming})
   A render can be given data and a script for that render alone, which is what
   makes a canvas template usable: write the document once, render it with
   different arguments, and the stored document never changes. The values land
   before the document's own markup and scripts, under every name a template
   might reasonably read them by:
     canvasVars            the data, deep-frozen
     canvasArgs            the same object, under the name a React/Vue/Svelte
                           example uses for its props / args / setup data
     canvasDefine(n, v)    define n on window (dotted paths allowed)
   Each top-level key is also defined on window as a bare global, so a document
   written against `title` or `rows` needs no namespace at all.
   Like the other bootstraps this is serialized into the frame, so it touches
   nothing from this module; the page slips the payload in as `window.__canvasIn`
   (the script base64, so no quoting can break) and this decodes and applies it.
   It runs after the console capture, so a script that throws shows up in the
   render's console text like any other error in the document. */
function canvasInjectBootstrap() {
  var inp = window.__canvasIn || {};
  function dec(s) { return new TextDecoder().decode(Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); })); }
  function freeze(v) {
    try { Object.freeze(v); Object.keys(v || {}).forEach(function (k) { if (v[k] && typeof v[k] === 'object') freeze(v[k]); }); } catch (e) { /* someone else froze it, or it is a proxy */ }
    return v;
  }
  function def(p, v) {
    var ps = String(p).split('.'), o = window;
    for (var i = 0; i < ps.length - 1; i++) { if (typeof o[ps[i]] !== 'object' || o[ps[i]] === null) o[ps[i]] = {}; o = o[ps[i]]; }
    try { o[ps[ps.length - 1]] = v; } catch (e) { /* a read-only global: canvasVars/canvasArgs still carry it */ }
  }
  var data = {};
  try { data = inp.vars ? JSON.parse(inp.vars) : {}; } catch (e) { data = {}; }
  var vars = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  window.canvasVars = freeze(vars);
  window.canvasArgs = freeze(vars);
  window.canvasDefine = function (n, v) { def(n, freeze(v)); return v; };
  Object.keys(vars).forEach(function (k) { def(k, vars[k]); });
  if (inp.script) {
    var code = '';
    try { code = dec(inp.script); } catch (e) { code = ''; }
    // These frames have 'unsafe-inline' but not 'unsafe-eval', so the script is run
    // by appending an inline script. The default runs at global scope so the
    // document can use its declarations. The deferred mode wraps an async
    // function so capture can wait for the script and report any rejection.
    if (code) {
      const run = (source) => {
        const tag = document.createElement('script');
        tag.textContent = source;
        (document.head || document.documentElement).appendChild(tag);
        tag.remove();
      };
      if (inp.scriptTiming === 'after_load') {
        window.__aiuiAfterLoad = new Promise((resolve, reject) => {
          addEventListener('load', () => setTimeout(() => {
            run('window.__aiuiInjectedTask = (async () => {\n' + code + '\n})();');
            const task = window.__aiuiInjectedTask;
            delete window.__aiuiInjectedTask;
            if (task) task.then(resolve, reject);
            else reject(new Error('The after_load script did not start. Check its syntax and the canvas console.'));
          }, 0), { once: true });
        });
        window.__aiuiAfterLoad.catch(error => console.error('Canvas after_load script:', error));
      } else {
        run(code);
      }
    }
  }
  try { delete window.__canvasIn; } catch (e) { /* nothing to clean up */ }
}

const b64utf8 = (s) => {
  const b = new TextEncoder().encode(s);
  let out = '';
  for (let i = 0; i < b.length; i += 4096) out += String.fromCharCode(...b.subarray(i, i + 4096));
  return btoa(out);
};

/* The two <script> tags that carry an injection into a frame: the payload, then
   the bootstrap that applies it. Returns '' when there is nothing to inject, so
   a plain render is byte-for-byte the document it always was. */
function canvasInjection(inject) {
  if (!inject || (!inject.vars && !inject.script)) return '';
  const payload = { vars: inject.vars || '', script: inject.script ? b64utf8(inject.script) : '' };
  payload.scriptTiming = inject.scriptTiming;
  return `<script>window.__canvasIn=${JSON.stringify(payload)};<\/script>`
    + `<script>(${canvasInjectBootstrap.toString()})();<\/script>`;
}

// WebGL normally discards its drawing buffer after compositing. The live page
// remains visible, but a later toDataURL() can otherwise capture transparent
// pixels. Install before document scripts create their contexts so both fresh
// captures and snapshots of the live pane can read the displayed frame.
function preserveCanvasWebGL() {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, options) {
    if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') {
      return getContext.call(this, kind, { ...options, preserveDrawingBuffer: true });
    }
    return getContext.apply(this, arguments);
  };
}

/* The document a render actually runs: the stored source compiled to HTML for
   its type (markdown/mermaid/code go the same way the pane paints them) and the
   injection, if any, in the head. Used for the capture frame and for the pane
   rebuild after an injected render, so the model and the user see one document. */
async function canvasRenderDocument(render, extraHead = '') {
  const type = render.type || 'html';
  // Injected captures and previews use this document directly. Inline media
  // in the source before adding the injection, leaving canvasVars untouched.
  const source = ['html', 'svg', 'auto'].includes(type)
    ? await resolveMediaRefs(render.content)
    : await typedDocument(render.content, type);
  return canvasDocument(source, canvasInjection(render.inject) + extraHead);
}

function canvasDocument(content, extraHead = '') {
  const head = '<meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + canvasCsp() + '">' +
    '<style>html,body{margin:0;background:#fff;color:#111;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}body{padding:14px}</style>' +
    `<script>(${preserveCanvasWebGL.toString()})();<\/script>` +
    // Console capture first, so it wraps the console before any other script — the
    // pane's or the rasterizer's — or the document's own code gets a chance to log.
    // Entries stream to the pane's console strip (see consoleCaptureBootstrap).
    `<script>(${consoleCaptureBootstrap.toString()})();<\/script>` + extraHead +
    // Report the document's own size back to the pane so "Fit" can scale it.
    // The sandbox makes this frame opaque-origin, so contentDocument is out of
    // reach — postMessage is the only way the parent learns the content box.
    '<script>(function(){var w,h;var s=function(){var d=document.documentElement;if(d&&(w!==d.scrollWidth||h!==d.scrollHeight)){w=d.scrollWidth;h=d.scrollHeight;parent.postMessage({__aiuiCanvas:1,w:w,h:h},"*")}};' +
    'window.addEventListener("load",s);' +
    'document.addEventListener("DOMContentLoaded",function(){s();try{new ResizeObserver(s).observe(document.body);new ResizeObserver(s).observe(document.documentElement)}catch(e){}});' +
    'setTimeout(s,300);setTimeout(s,1500);})();<\/script>' +
    // The pane can be asked for a still of a document that is mid-run (a game being
    // played): this answers without tearing the frame down. See liveCaptureBootstrap.
    `<script>(${liveCaptureBootstrap.toString()})();<\/script>`;
  if (/<html[\s>]/i.test(content)) {
    return /<head[\s>]/i.test(content)
      ? content.replace(/<head[^>]*>/i, tag => tag + head)
      : content.replace(/<html[^>]*>/i, tag => tag + `<head>${head}</head>`);
  }
  return `<!doctype html><head>${head}</head><body>${content}</body></html>`;
}

/* Mermaid is rendered in the parent page, not inside the preview frame: a
   freshly appended sandboxed iframe can sit at a 0×0 viewport indefinitely,
   every text measurement comes back 0, and mermaid collapses the diagram to a
   16×16 box. The parent has a real viewport, so the library measures correctly
   there; the finished SVG is inlined into the frame as static markup. */
const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
let mermaidLib = null;

async function mermaidSvg(content) {
  if (!mermaidLib) {
    mermaidLib = (await import(MERMAID_CDN)).default;
    mermaidLib.initialize({ startOnLoad: false, securityLevel: 'strict' });
  }
  // Render into an invisible in-viewport holder: mermaid measures text with DOM
  // layout, so the holder must actually be laid out (display:none zeroes it).
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;left:0;top:0;width:1024px;height:768px;opacity:0;pointer-events:none;overflow:hidden';
  document.body.appendChild(holder);
  try {
    const { svg } = await mermaidLib.render('m' + Math.random().toString(36).slice(2), content, holder);
    return svg;
  } finally {
    holder.remove();
  }
}

/* The readability rules a markdown preview needs in its bare frame document.
   Without them a long code line (pre defaults to white-space:pre), an
   unbreakable token or a wide table stretches the document's scrollWidth far
   past the pane; the pane then reads the frame as fixed-width and Fit shrinks
   the whole document to a sliver. Mirrors the chat thread's rules (thread.css
   .content) in the frame's plain colors; tables and pre blocks scroll inside
   themselves instead, so the document itself never grows wider than the pane.
   The copy button md() emits is dead here — its click handler lives on the app
   page, outside the opaque-origin frame — so it is hidden. */
const MD_DOC_HEAD = '<style>' +
  'body{overflow-wrap:anywhere}' +
  'h1,h2,h3,h4{margin:18px 0 8px;line-height:1.3}' +
  'p{margin:0 0 10px}' +
  'ul,ol{margin:0 0 10px;padding-left:22px}' +
  'blockquote{margin:0 0 10px;padding:4px 12px;border-left:3px solid #ddd;color:#555}' +
  'a{color:#0366d6}' +
  'code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;background:#f2f2f2;padding:1.5px 5px;border-radius:5px}' +
  'pre{position:relative;background:#f6f6f6;border:1px solid #e3e3e3;border-radius:8px;padding:12px 14px;margin:0 0 12px;overflow-x:auto}' +
  'pre code{background:none;padding:0;font-size:12.8px;line-height:1.55;display:block}' +
  'pre .copy{display:none}' +
  'table{display:block;max-width:100%;overflow-x:auto;border-collapse:collapse;margin:0 0 12px;font-size:13.5px}' +
  'th,td{border:1px solid #ddd;padding:6px 10px;overflow-wrap:anywhere}' +
  'th{background:#f2f2f2}' +
  'hr{border:0;border-top:1px solid #ddd;margin:14px 0}' +
  'img{max-width:100%}' +
  'audio,video{max-width:100%}' +
  '</style>';

/* Turn a typed document into the HTML the preview iframe / rasterizer runs.
   html/svg pass through untouched; everything else gets a wrapper that makes it
   readable: markdown through the same renderer the chat uses, mermaid through
   the parent-page render above, code/xml/plaintext as an escaped <pre>. */
async function typedDocument(content, type, extraHead = '') {
  let doc;
  switch (type) {
    case 'markdown': doc = canvasDocument(md(content), extraHead + MD_DOC_HEAD); break;
    case 'mermaid': {
      try {
        doc = canvasDocument(await mermaidSvg(content), extraHead);
      } catch (err) {
        doc = canvasDocument(`<pre style="color:#b00">${esc(String(err.message || err))}</pre>`, extraHead);
      }
      break;
    }
    case 'code': case 'xml': case 'plaintext':
      doc = canvasDocument(`<pre style="white-space:pre-wrap;word-break:break-word">${esc(content)}</pre>`, extraHead);
      break;
    default: doc = canvasDocument(content, extraHead);
  }
  // The frame is opaque-origin: aiui-media:// means nothing there, so stored
  // bytes go in inline (see resolveMediaRefs in media.js).
  return resolveMediaRefs(doc);
}

const CANVAS_EMPTY = '<div class="canvas-empty">The canvas is empty.<br>Ask the model to build or draw something — or hit <b>Edit</b> to start the document yourself.</div>';

/* ---- preview zoom ----
   The document is scaled with a transform, so it keeps laying out for the pane
   and zooming is pure magnification. "Fit" shrinks it until the
   whole content box is visible; live frames report their own scrollWidth/
   Height through postMessage (the sandbox makes them opaque-origin), raster
   images via naturalWidth/Height. */
let zoomMode = 1;               // 'fit' | number (1 = 100%)
let contentSize = null;         // [w, h] CSS px as the document measures itself
let naturalBase = false;        // live frame adopted the content's own size (fixed-size docs)
const ZOOM_MIN = 0.2, ZOOM_MAX = 4;
const SIZE_MAX = 20000;         // a pathological report can't blow the frame up without bound

function fitScale() {
  const view = $('canvasView');
  if (!contentSize || !view.clientWidth || !view.clientHeight) return 1;
  // A reflowing text document (markdown, code) fits by width only: shrinking it
  // to fit its own height would pin unreadable text to the pane, when scrolling
  // down is what reading it means. Everything else fits both ways.
  const reflow = canvas.type === 'markdown' || canvas.type === 'code' || canvas.type === 'plaintext' || canvas.type === 'xml';
  const w = view.clientWidth / contentSize[0];
  const h = reflow ? Infinity : view.clientHeight / contentSize[1];
  return Math.min(1, Math.min(w, h));
}

function applyZoom() {
  const view = $('canvasView');
  const width = view.clientWidth, height = view.clientHeight;
  const z = zoomMode === 'fit' ? fitScale() : zoomMode;
  const wrap = view.querySelector('.zoom-wrap');
  const inner = wrap && wrap.querySelector('.zoom-inner');
  const media = inner && inner.firstElementChild;
  if (media) {
    // Fixed-size documents (an SVG with width/height, a wide canvas game) clip
    // inside a pane-sized frame instead of reflowing; once the frame reports
    // that overflow, the content's own size becomes the zoom base so Fit shows
    // the whole document. Responsive documents keep laying out for the pane.
    const base = contentSize && (inner.dataset.base === 'natural' || naturalBase)
      ? contentSize
      : [width, height];
    for (const [style, prop, value] of [
      [inner.style, 'width', Math.round(base[0] * z) + 'px'],
      [inner.style, 'height', Math.round(base[1] * z) + 'px'],
      [media.style, 'width', base[0] + 'px'],
      [media.style, 'height', base[1] + 'px'],
    ]) {
      if (style[prop] !== value) style[prop] = value;
    }
    const transform = `scale(${Number(z.toFixed(6))})`;
    if (media.style.transform !== transform) media.style.transform = transform;
  }
  const label = Math.round(z * 100) + '%';
  if ($('zoomLabel').textContent !== label) $('zoomLabel').textContent = label;
  $('zoomFit').classList.toggle('on', zoomMode === 'fit');
}

function zoomStep(step) {
  const cur = zoomMode === 'fit' ? fitScale() : zoomMode;
  const min = cur < ZOOM_MIN ? 0.01 : ZOOM_MIN;
  zoomMode = Math.min(ZOOM_MAX, Math.max(min, (Math.round(cur * 100) + step) / 100));
  applyZoom();
}
const zoomIn = () => zoomStep(1);
const zoomOut = () => zoomStep(-1);
const zoomReset = () => { zoomMode = 1; naturalBase = false; applyZoom(); };
function zoomFit() {
  zoomMode = 'fit';
  const frame = $('canvasView').querySelector('.canvas-frame');
  if (frame && contentSize?.[0] > frame.clientWidth + 2) naturalBase = true;
  applyZoom();
}

let sizeTimer = 0;
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.__aiuiCanvas !== 1 || !(d.w > 0) || !(d.h > 0)) return;
  const view = $('canvasView');
  const frame = view.querySelector('.canvas-frame');
  if (!frame || e.source !== frame.contentWindow) return;
  const w = Math.min(d.w, SIZE_MAX), h = Math.min(d.h, SIZE_MAX);
  if (contentSize?.[0] === w && contentSize[1] === h) return;
  if (naturalBase && (w > contentSize[0] + 2 || h > contentSize[1] + 2)) {
    // The frame is now the document's own size — and a document that measures
    // itself off the viewport (min-height:100vh, height:100%, a canvas sized
    // to innerHeight) lays out taller inside a frame that just grew to hold
    // it, then reports that height back, and the frame grows again: an endless
    // ratchet. Growth after adoption is the document chasing its own viewport,
    // so ignore it; real changes arrive with the repaint, which refreezes.
    // Shrinks (content genuinely collapsing) still update.
    return;
  }
  contentSize = [w, h];
  if (zoomMode === 'fit' && w > frame.clientWidth + 2) naturalBase = true;
  if (zoomMode !== 'fit' && !naturalBase) return;
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => {
    if (view.contains(frame)) applyZoom();
  }, 120);   // debounce the frame's own churn
});

/* Console entries from the live frame only: the rasterizer's throwaway frames
   run the same capture bootstrap, but their logs travel with the snapshot
   reply instead — they never reach this pane's strip. */
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.__aiuiLog !== 1) return;
  const frame = $('canvasView').querySelector('.canvas-frame');
  if (!frame || e.source !== frame.contentWindow) return;
  canvasLogTotal++;
  canvasLogs.push({ kind: d.kind, text: d.text });
  if (canvasLogs.length > 300) canvasLogs.shift();
  paintCanvasConsole();
});

const systemOneFrames = new WeakSet();
const systemOneRequests = new WeakMap();
const systemOneDirections = ['up', 'down', 'left', 'right'];

window.addEventListener('message', async (event) => {
  if (event.data?.type !== 'aiui:canvas:systemone' || !event.ports[0]) return;
  const frame = $('canvasView').querySelector('.canvas-frame');
  if (!frame || event.origin !== 'null' || event.source !== frame.contentWindow || !canvas.open) return;

  const port = event.ports[0];
  let request;
  try {
    // A click or key press in the live preview grants access for this frame only.
    if (!systemOneFrames.has(frame)) {
      if (!navigator.userActivation.isActive) throw new Error('Click the System One control to start.');
      systemOneFrames.add(frame);
    }
    const { state, question, image } = event.data;
    const { instructions, criteria } = question || {};
    const choices = Object.keys(criteria || {});
    if (typeof state !== 'string' || state.length > 2000
      || typeof instructions !== 'string' || instructions.length > 1000
      || choices.length < 2 || choices.some(key => !systemOneDirections.includes(key)
        || typeof criteria[key] !== 'string' || criteria[key].length > 300)
      || typeof image !== 'string' || image.length > 100_000 || !image.startsWith('data:image/png;base64,')) {
      throw new Error('Invalid System One game state.');
    }

    // The iframe can ask for a decision. The host owns the authenticated URL.
    systemOneRequests.get(frame)?.abort();
    request = new AbortController();
    systemOneRequests.set(frame, request);
    const response = await fetch('/proxy/http/127.0.0.1:8112/v1/systemone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'd1-2b', state, questions: { dir: { type: 'choice', instructions, criteria } }, images: [image] }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw new Error('System One HTTP ' + response.status);
    const { answers } = await response.json();
    const { choice, probabilities, confidence } = answers?.dir || {};
    if (!choices.includes(choice)) throw new Error('System One returned an invalid direction.');
    const probs = Object.fromEntries(choices.filter(key => Number.isFinite(probabilities?.[key]))
      .map(key => [key, probabilities[key]]));
    port.postMessage({ answer: { choice, probs, confidence: Number.isFinite(confidence) ? confidence : null } });
  } catch (error) {
    port.postMessage({ error: error.message });
  } finally {
    if (request && systemOneRequests.get(frame) === request) systemOneRequests.delete(frame);
    port.close();
  }
});

$('canvasConsoleBar').addEventListener('click', () => { consoleOpen = !consoleOpen; paintCanvasConsole(); });
$('canvasConsoleCopy').addEventListener('click', async () => {
  if (!canvasLogs.length) return;
  const lines = canvasLogs.map(({ kind, text }) => `[${kind}] ${text}`);
  if (canvasLogTotal > canvasLogs.length) lines.unshift(`[${canvasLogTotal - canvasLogs.length} earlier entries omitted]`);
  const text = lines.join('\n');
  try {
    // LAN pages on a phone can be HTTP, where the Clipboard API is unavailable.
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement('textarea');
      field.value = text;
      field.readOnly = true;
      field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;font-size:16px;pointer-events:none';
      const focused = document.activeElement;
      (document.fullscreenElement || document.body).appendChild(field);
      try {
        field.focus({ preventScroll: true });
        field.select();
        if (!document.execCommand('copy')) throw new Error('Copy unavailable');
      } finally {
        field.remove();
        focused?.focus({ preventScroll: true });
      }
    }
    toast('Canvas log copied.');
  } catch {
    toast('Could not copy the Canvas log.', 'err');
  }
});
const canvasView = $('canvasView');
let previewWidth = 0, previewHeight = 0;
new ResizeObserver(() => {
  const width = canvasView.clientWidth, height = canvasView.clientHeight;
  if (width === previewWidth && height === previewHeight) return;
  previewWidth = width;
  previewHeight = height;
  if (width && height) applyZoom();
}).observe(canvasView);

/* The preview engine and the network-access setting live in the settings sheet,
   which commits on every touch; the pane catches up when the sheet closes.
   paintCanvasPreview's own guard makes this a no-op unless the engine or the
   CSP actually changed — nothing else the sheet can do repaints the canvas. */
window.addEventListener('settingsSheetClosed', () => syncCanvas());

/* Pane width: the grip straddles the divider between the chat and the canvas.
   Dragging it pins a width (--cw on the aside); double-click (or Home) drops the
   pin and hands the width back to the CSS clamp, which follows the window. The
   floor and ceiling exist so the chat column can never be squeezed away: the
   width that gets applied is always clamped for the current window, while the
   pin that gets stored keeps the width the user actually asked for. */
const canvasEl = $('canvas'), grip = $('canvasGrip');
const MIN_W = 320; // keep in sync with the clamp floor in css/canvas.css
const maxCanvasW = () => {
  const vw = document.documentElement.clientWidth;
  return Math.max(MIN_W, Math.min(vw - 420, Math.round(vw * 0.85)));
};
const clampW = (w) => Math.min(Math.max(Math.round(w) || MIN_W, MIN_W), maxCanvasW());
const paneW = () => canvasEl.getBoundingClientRect().width;

function paintGrip() {
  const pinned = +localStorage.getItem('aiui.canvasW');
  // A shut pane has no box to measure, so report the pin it will open at.
  grip.setAttribute('aria-valuenow', String(Math.round(paneW()) || clampW(pinned || 0)));
  grip.setAttribute('aria-valuemin', String(MIN_W));
  grip.setAttribute('aria-valuemax', String(maxCanvasW()));
}
/* The applied width is always clamped to what the current window can carry, but
   the stored pin keeps what the user asked for: narrow the window and the pane
   narrows with it, widen it again and the pin comes back. */
function setCanvasWidth(w) {
  canvasEl.style.setProperty('--cw', clampW(w) + 'px');
  paintGrip();
}
function pinCanvasWidth(w) {
  const px = clampW(w);
  setCanvasWidth(px);
  localStorage.setItem('aiui.canvasW', String(px));
}
function resetCanvasWidth() {
  canvasEl.style.removeProperty('--cw');
  localStorage.removeItem('aiui.canvasW');
  paintGrip();
}
grip.addEventListener('pointerdown', (e) => {
  const startW = paneW();
  if (!canvasWide.matches || !startW) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  grip.classList.add('dragging');
  document.documentElement.classList.add('canvas-resizing');
  const startX = e.clientX;
  const move = (ev) => pinCanvasWidth(startW + (startX - ev.clientX)); // dragging left widens the pane
  const end = () => {
    grip.classList.remove('dragging');
    document.documentElement.classList.remove('canvas-resizing');
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', end);
    grip.removeEventListener('pointercancel', end);
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
});
grip.addEventListener('dblclick', resetCanvasWidth);
grip.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 160 : 40;
  if (e.key === 'ArrowLeft') pinCanvasWidth(paneW() + step);
  else if (e.key === 'ArrowRight') pinCanvasWidth(paneW() - step);
  else if (e.key === 'Home') resetCanvasWidth();
  else return;
  e.preventDefault();
});
if (+localStorage.getItem('aiui.canvasW')) setCanvasWidth(+localStorage.getItem('aiui.canvasW'));
paintGrip();
window.addEventListener('resize', () => {
  const pinned = +localStorage.getItem('aiui.canvasW');
  if (pinned) setCanvasWidth(pinned); else paintGrip();
});

/* Full screen: the button is hidden below the sheet breakpoint (css/responsive.css),
   where the pane is already full width. The native Fullscreen API puts the pane in
   the top layer, so Esc leaves it for free; where that API is blocked, .full pins
   the pane to the viewport instead. */
const fullBtn = $('canvasFull');
const canvasFull = () => document.fullscreenElement === canvasEl || canvasEl.classList.contains('full');
function paintFullBtn() {
  const on = canvasFull();
  fullBtn.firstElementChild.className = on ? 'ri-fullscreen-exit-line' : 'ri-fullscreen-line';
  fullBtn.title = on ? 'Leave full screen (Esc)' : 'View the canvas in full screen';
}
async function leaveCanvasFull() {
  if (document.fullscreenElement === canvasEl) await document.exitFullscreen().catch(() => {});
  canvasEl.classList.remove('full');
  paintFullBtn();
}
async function toggleCanvasFull() {
  if (canvasFull()) {
    await leaveCanvasFull();
  } else if (canvasEl.requestFullscreen) {
    try { await canvasEl.requestFullscreen(); } catch { canvasEl.classList.add('full'); }
  } else {
    canvasEl.classList.add('full');
  }
  paintFullBtn();
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement !== canvasEl) canvasEl.classList.remove('full');
  paintFullBtn();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && canvasEl.classList.contains('full')) {
    canvasEl.classList.remove('full');
    paintFullBtn();
  }
});

/* The Image engine shows the document the way canvas__render sees it: the strict
   SVG image path for an <svg> document (with the same automatic repair ladder),
   the snapshot path for HTML. Scripts never run in this mode — an SVG image
   cannot execute them — which is exactly the point: it exposes the strict/lenient
   parse asymmetry the Live iframe hides. */
async function paintCanvasImage(view, src, type = canvas.type) {
  const isSvg = type === 'svg' || (type === 'html' && /<svg[\s>]/i.test(src));
  view.innerHTML = '<div class="canvas-busy">rasterizing…</div>';
  const painted = src;
  const box = paneBox() || [1024, 768];   // same layout size the live frame would get
  try {
    const png = await rasterizeCanvas({ content: src, type, mime: isSvg ? 'image/svg+xml' : 'text/html', width: box[0], height: box[1] }).then((r) => r.png);
    if (canvas.painted !== painted) return;   // the document moved while we rasterized
    view.innerHTML = '';
    contentSize = null; naturalBase = false;
    const wrap = document.createElement('div'); wrap.className = 'zoom-wrap';
    const inner = document.createElement('div'); inner.className = 'zoom-inner'; inner.dataset.base = 'natural';
    const img = new Image();
    img.className = 'canvas-raster';
    img.alt = 'Rasterized canvas document';
    img.onload = () => {
      if (!view.contains(img)) return;
      contentSize = [img.naturalWidth, img.naturalHeight];
      applyZoom();
    };
    img.src = png;
    inner.appendChild(img);
    wrap.appendChild(inner);
    view.appendChild(wrap);
    applyZoom();
  } catch (err) {
    if (canvas.painted !== painted) return;
    view.innerHTML = `<div class="canvas-empty">Image engine failed: ${String(err.message).replace(/</g, '&lt;')}</div>`;
  }
}

/* Paints the document into the pane. `src` is the text to render — the saved
   document by default, or the editor's unsaved draft during a draft preview. */
async function paintCanvasPreview(src = canvas.content, type = canvas.type) {
  const view = $('canvasView');
  const engine = settings.canvasEngine === 'image' ? 'image' : 'live';
  const net = !!settings.canvasNet;
  if (canvas.painted === src && canvas.paintType === type && canvas.paintEngine === engine && canvas.paintNet === net && view.firstChild) return;
  if (zoomMode === 'fit' && (canvas.painted !== src || canvas.paintType !== type)) zoomMode = 1;
  contentSize = null; naturalBase = false;
  canvas.paintType = type;
  const painted = src;
  resetCanvasConsole();   // a repaint is a fresh run of the document — its console starts over
  view.innerHTML = src.trim() ? '' : CANVAS_EMPTY;
  if (src.trim()) {
    if (engine === 'image') { canvas.painted = painted; canvas.paintEngine = engine; canvas.paintNet = net; paintCanvasImage(view, src, type); return; }
    canvas.painted = painted;   // claim the paint before the async render, like the image path
    canvas.paintEngine = engine;
    canvas.paintNet = net;
    const doc = await typedDocument(src, type);
    if (canvas.painted !== painted || canvas.paintType !== type) return;   // the document moved while we rendered
    view.innerHTML = '';
    const wrap = document.createElement('div'); wrap.className = 'zoom-wrap';
    const inner = document.createElement('div'); inner.className = 'zoom-inner'; inner.dataset.base = 'pane';
    const frame = document.createElement('iframe');
    frame.className = 'canvas-frame';
    frame.title = 'Canvas preview';
    frame.setAttribute('sandbox', 'allow-scripts allow-pointer-lock');
    frame.allow = 'fullscreen; autoplay';
    frame.srcdoc = doc;
    inner.appendChild(frame);
    wrap.appendChild(inner);
    view.appendChild(wrap);
  }
  applyZoom();
  canvas.painted = painted;
}

/* ---- what the model sees (canvas__render) ----
   The render is answered by this browser, so it should be the picture the user is
   looking at, not a nominal 1024×768: the capture runs at the pane's own layout
   size (drag the divider and the model's image follows it), and force_restart:false
   pulls the still out of the user's running frame instead of starting the document
   over. force_restart (the default) runs it fresh and then rebuilds the pane — the
   same thing the pane's Reset button does, which is why the two agree. */
/* An injected render (see the render tool's script/vars) is not the stored
   document, so the pane shows the page that was actually captured: the model's
   picture and the user's are then the same page, and the document keeps the
   injection out of it. The page is built by captureCanvasRender and handed
   straight in — it is already a full document, so the compile that
   paintCanvasPreview does is skipped. */
function showInjectedRender(page) {
  const view = $('canvasView');
  canvas.painted = canvas.content; canvas.paintEngine = 'live'; canvas.paintNet = !!settings.canvasNet;
  resetCanvasConsole();
  view.innerHTML = '';
  contentSize = null; naturalBase = false;
  const wrap = document.createElement('div'); wrap.className = 'zoom-wrap';
  const inner = document.createElement('div'); inner.className = 'zoom-inner'; inner.dataset.base = 'pane';
  const frame = document.createElement('iframe');
  frame.className = 'canvas-frame';
  frame.title = 'Injected render';
  frame.setAttribute('sandbox', 'allow-scripts allow-pointer-lock');
  frame.allow = 'fullscreen; autoplay';
  frame.srcdoc = page;
  inner.appendChild(frame);
  wrap.appendChild(inner);
  view.appendChild(wrap);
  applyZoom();
}

const CAPTURE_MAX = 4096;

function waitForCapture(delay, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delay);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function liveFrameForRender(render, sid) {
  if (render.force_restart === false && !render.inject?.vars && !render.inject?.script && sid === canvasSession()
    && render.type === canvas.type && render.content === canvas.content
    && !versionPreview && !canvas.editing) {
    return $('canvasView').querySelector('.canvas-frame');
  }
  return null;
}

async function captureCanvasRender(render, sid, signal, { detached = false } = {}) {
  signal?.throwIfAborted();
  const box = detached ? null : paneBox();
  const width = Math.min(CAPTURE_MAX, Math.max(16, Math.round(render.width) || (box ? box[0] : 1024)));
  const height = Math.min(CAPTURE_MAX, Math.max(16, Math.round(render.height) || (box ? box[1] : 768)));
  const type = render.type || 'html';
  const mime = render.mime || (type === 'svg' ? 'image/svg+xml' : 'text/html');
  const content = render.content ?? canvas.content; // a background run: use its own chat's document
  if (!content.trim()) throw new Error('the canvas is empty — write something before rendering it');
  const delay = render.captureAfterMs ?? render.settleMs;
  const captureAfterMs = Number.isFinite(delay) ? Math.max(0, Math.min(60000, delay)) : 1200;
  // A render that is only there to look at is no reason to start the document
  // over: the user's live frame is the better picture, and a game reset by a
  // screenshot is a broken feature. Anything else (the default) is a real run —
  // and an injected script has no meaning outside the page it runs in, so an
  // injection is always a real run of that page, never a still of the pane.
  const injects = !!(render.inject && (render.inject.vars || render.inject.script));
  if (Number.isFinite(render.durationMs) && render.durationMs > 0) {
    const durationMs = Math.max(250, Math.min(60000, render.durationMs));
    const fps = Number.isFinite(render.fps) ? Math.max(4, Math.min(20, render.fps)) : 10;
    return captureCanvasVideo({ ...render, content, type, width, height, captureAfterMs, durationMs, fps }, sid, signal, detached);
  }
  const liveRender = { ...render, content, type };
  const liveFrame = detached ? null : liveFrameForRender(liveRender, sid);
  if (liveFrame) {
    if (captureAfterMs) await waitForCapture(captureAfterMs, signal);
    try {
      if (liveFrame === liveFrameForRender(liveRender, sid)) {
        const shot = await captureLiveStill(liveFrame, width, height, signal);
        signal?.throwIfAborted();
        return { ...shot, width, height };
      }
    } catch (error) { if (error.name === 'AbortError') throw error; /* nothing live to capture: run it fresh */ }
  }
  // An injected script has no meaning outside the page it runs in: the stored
  // document is untouched, the capture runs the page, and the pane shows that
  // page instead of the document the render isn't. So the page is built once
  // here and handed to the throwaway frame as the finished document — the
  // snapshot bootstrap takes the timed snapshot and brings its console back.
  const page = injects
    ? await canvasRenderDocument({ ...render, content, type, mime }, `<script>(${snapshotBootstrap.toString()})(${captureAfterMs});</script>`)
    : '';
  signal?.throwIfAborted();
  const afterLoad = render.inject?.scriptTiming === 'after_load';
  const shot = await rasterizeCanvas({ content, doc: page, type, mime, width, height, captureAfterMs, afterLoad, signal });
  signal?.throwIfAborted();
  if (!detached && page && sid === canvasSession() && canvas.open && !versionPreview && !canvas.editing) {
    const preview = await canvasRenderDocument({ ...render, content, type, mime });
    signal?.throwIfAborted();
    if (sid === canvasSession() && canvas.open && !versionPreview && !canvas.editing) showInjectedRender(preview);
  }
  // Only restart the pane if it is showing this chat and document.
  if (!detached && render.force_restart !== false && !page && sid === canvasSession() && canvasSession() === sid
    && !versionPreview && !canvas.editing && type === canvas.type && content === canvas.content) {
    rebuildCanvasView({ keepZoom: true });
  }
  return { ...shot, width, height };
}

// Runs inside the isolated recording frame, before the document's own scripts.
function videoReadyBootstrap() {
  const reply = (error) => parent.postMessage({ aiuiVideoReady: true, error }, '*');
  if (window.__aiuiAfterLoad) {
    window.__aiuiAfterLoad.then(() => reply(), (error) => reply(String(error?.message || error)));
  } else {
    const timer = setTimeout(() => reply(), 3000);
    addEventListener('load', () => { clearTimeout(timer); reply(); }, { once: true });
  }
}

function loadVideoFrame(frame, page, afterLoad, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const finish = (error) => {
      clearTimeout(timer);
      removeEventListener('message', ready);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const ready = (ev) => {
      if (ev.source === frame.contentWindow && ev.data?.aiuiVideoReady) {
        finish(ev.data.error && new Error('The after_load script failed: ' + ev.data.error));
      }
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('The canvas video frame did not finish loading.')), afterLoad ? 14000 : 4000);
    addEventListener('message', ready);
    signal?.addEventListener('abort', abort, { once: true });
    document.body.appendChild(frame);
    frame.getBoundingClientRect();
    frame.srcdoc = page;
  });
}

async function captureCanvasVideo(render, sid, signal, detached) {
  const { width, height, captureAfterMs } = render;
  const live = detached ? null : liveFrameForRender(render, sid);
  const frame = live || document.createElement('iframe');
  try {
    if (!live) {
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:fixed;left:0;top:0;width:' + width + 'px;height:' + height + 'px;border:0;opacity:.001;pointer-events:none';
      const boot = '<script>(' + videoReadyBootstrap.toString() + ')();<\/script>';
      const page = await canvasRenderDocument(render, boot);
      await loadVideoFrame(frame, page, render.inject?.scriptTiming === 'after_load', signal);
    }
    if (captureAfterMs) await waitForCapture(captureAfterMs, signal);
    return await recordCanvasVideo(async (captureSignal) => {
      const snap = await liveSnapshot(captureSignal, frame, true);
      return rasterSurface({ svg: foreignSvg(snap.html, width, height), bitmaps: snap.bitmaps, logs: snap.logs, width, height });
    }, { ...render, signal, detached });
  } finally {
    if (!live) frame.remove();
  }
}

function paneBox() {
  // The pre-transform layout size: what the document is laying itself out for, which
  // is what decides the picture. Zooming only magnifies it, so zoom is ignored.
  // With no frame yet (the pane is between paints) the view itself is the box a
  // pane-sized document would get.
  const frame = $('canvasView').querySelector('.canvas-frame, .canvas-raster') || $('canvasView');
  const w = Math.round(frame.clientWidth), h = Math.round(frame.clientHeight);
  if (w < 16 || h < 16) return null;    // not laid out yet: there is no box to match
  return [Math.min(w, CAPTURE_MAX), Math.min(h, CAPTURE_MAX)];
}

// Ask the live preview frame for a still of itself (see liveCaptureBootstrap).
let snapSeq = 0;
function liveSnapshot(signal, frame = $('canvasView').querySelector('.canvas-frame'), sampleMotion = false) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (!frame || !frame.contentWindow) return reject(new Error('the pane has no live frame to capture'));
    const id = ++snapSeq;
    const off = () => { clearTimeout(timer); window.removeEventListener('message', onMessage); signal?.removeEventListener('abort', onAbort); };
    const onAbort = () => { off(); reject(signal.reason); };
    function onMessage(ev) {
      if (ev.source !== frame.contentWindow || ev.data?.__aiuiSnap !== 1 || ev.data.id !== id) return;
      off();
      if (ev.data.error) reject(new Error(ev.data.error));
      else resolve({ html: ev.data.html, bitmaps: ev.data.bitmaps || [], logs: ev.data.logs });
    }
    const timer = setTimeout(() => { off(); reject(new Error('the live canvas did not answer the capture')); }, 6000);
    window.addEventListener('message', onMessage);
    signal?.addEventListener('abort', onAbort, { once: true });
    frame.contentWindow.postMessage({ __aiuiSnap: 1, id, sampleMotion }, '*');
  });
}

async function captureLiveStill(frame, width, height, signal) {
  const snap = await liveSnapshot(signal, frame, true);
  return rasterFromSvg({ svg: foreignSvg(snap.html, width, height), bitmaps: snap.bitmaps, logs: snap.logs, width, height, needsRun: true });
}

$('canvasCapture').addEventListener('click', async () => {
  const preview = canvasView.querySelector('.canvas-frame, .canvas-raster');
  if (capturingCanvas || canvasView.classList.contains('hidden')) return;
  if (!preview) {
    toast('Open a Canvas preview before capturing.', 'warn');
    return;
  }
  const box = preview.matches('iframe') ? paneBox() : null;
  const imageReady = preview.matches('img') && preview.complete && preview.naturalWidth > 0;
  if (!box && !imageReady) {
    toast('Wait for the Canvas preview to load before capturing.', 'warn');
    return;
  }
  const session = canvasSession();
  const button = $('canvasCapture');
  capturingCanvas = true;
  button.disabled = true;
  try {
    if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error('Image clipboard access is unavailable.');
    // Start the clipboard write during the click, even if rasterization takes longer.
    const image = (async () => {
      const png = imageReady ? preview.src : (await captureLiveStill(preview, ...box)).png;
      if (session !== canvasSession() || !canvas.open || !canvasView.contains(preview) || canvasView.classList.contains('hidden')) {
        throw new DOMException('The Canvas preview changed during capture.', 'AbortError');
      }
      return (await fetch(png)).blob();
    })();
    await Promise.all([image, navigator.clipboard.write([new ClipboardItem({ 'image/png': image })])]);
    toast('Canvas image copied.', 'ok');
  } catch (error) {
    if (error.name !== 'AbortError') toast('Canvas capture failed: ' + error.message, 'err');
  } finally {
    capturingCanvas = false;
    button.disabled = canvas.editing && !canvas.previewing;
  }
});

/* Throw the pane's frame away and paint the document again: the document's own
   timers, animations and state start over, and the frozen size bookkeeping is
   cleared for the new frame. */
function rebuildCanvasView({ keepZoom = false } = {}) {
  if (!keepZoom) zoomMode = 1;
  contentSize = null; naturalBase = false;
  canvas.paintEngine = null;
  resetCanvasConsole();   // brand-new frame means a brand-new console
  if (!canvas.editing || canvas.previewing) $('canvasView').innerHTML = '';
  syncCanvas();
}

/* The Reset button: rebuild the canvas view. Out of Edit mode (the saved document
   is what gets shown, so the discarded text is the unsaved edit), brand-new frame,
   zoom back to 100% — and the saved document re-read underneath, in case a failed
   write left a half-streamed preview behind. */
function resetCanvasView() {
  if (canvas.dirty && !confirm('Discard your unsaved canvas edits and rebuild the view?')) return;
  canvas.editing = false; canvas.previewing = false;
  canvas.dirty = false;
  canvas.loaded = canvas.content;
  $('canvasCode').value = canvas.content;
  $('canvasApply').disabled = true;
  rebuildCanvasView();
  loadCanvas({ silent: true }).catch(() => {});
  toast('Canvas view rebuilt.');
}

function paintCanvasMeta() {
  const bits = [fmtSize(canvas.content.length)];
  if (canvas.live) bits.push('model writing…');
  if (canvas.dirty) bits.push('unsaved edit');
  $('canvasMeta').textContent = bits.join(' · ');
}

/* A canvas__create streams the whole document as one string argument, so the pane
   can show it being built. Pull that value out of the half-written JSON (an
   escape sequence split across chunks just stops the read — the next tick picks
   it back up) and repaint once a second. Nothing is saved here: the real
   document lands when the tool call runs and loadCanvas() re-reads it. */
let liveAt = 0;

function partialJsonString(src, key) {
  const m = new RegExp('"' + key + '"\\s*:\\s*"').exec(src || '');
  if (!m) return null;
  let out = '';
  for (let i = m.index + m[0].length; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') break;
    if (ch !== '\\') { out += ch; continue; }
    const nx = src[i + 1];
    if (nx === undefined) break;
    if (nx === 'n') out += '\n';
    else if (nx === 't') out += '\t';
    else if (nx === 'r') out += '\r';
    else if (nx === 'u') {
      const hex = src.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else out += nx;
    i++;
  }
  return out;
}

function canvasLive(name, args, session = null) {
  // a closed pane stays closed: no live preview to draw into; and a run that
  // belongs to another chat (user switched away mid-turn) never paints here
  if (name !== 'canvas__create' || canvas.dirty || !canvas.open || versionPreview) return;
  if (session != null && session !== canvasSession()) return;
  const content = partialJsonString(args, 'content');
  if (content === null) return;
  const now = Date.now();
  if (now - liveAt < 1000) return;
  liveAt = now;
  canvas.live = true;
  canvas.content = content;
  if (canvas.editing) $('canvasCode').value = content;
  syncCanvas();
}

function canvasLiveDone(session = null) {
  if (session != null && session !== canvasSession()) return;
  liveAt = 0;
  if (!canvas.live) return;
  canvas.live = false;
  paintCanvasMeta();
}

/* Broad layout (side by side) vs narrow (button + sheet) is pure CSS; this only
   decides what is visible right now. */
function syncCanvas() {
  const open = canvas.open;
  if (!open && canvasFull()) leaveCanvasFull(); // a shut pane must not stay fullscreen over the app
  $('canvas').classList.toggle('hidden', !open);
  $('btnCanvas').classList.toggle('hidden', open);
  if (open) canvas.pending = false;
  $('btnCanvas').classList.toggle('changed', canvas.pending); // the document moved while the pane was shut
  paintCanvasMeta(); // keep the meta honest even while the pane is closed
  paintGrip();       // the grip's aria width is only measurable while the pane is on screen
  if (!open) return;
  // editing has two faces: the code textarea, or a draft preview of the unsaved
  // edit rendered over the view (Preview in the header) — the footer stays for both
  $('canvasView').classList.toggle('hidden', canvas.editing && !canvas.previewing);
  $('canvasCode').classList.toggle('hidden', !canvas.editing || canvas.previewing);
  $('canvasFoot').classList.toggle('hidden', !canvas.editing);
  $('canvasMode').textContent = canvas.editing ? (canvas.previewing ? 'Edit' : 'Preview') : 'Edit';
  $('canvasVersions').disabled = canvas.editing;
  $('canvasMode').disabled = !!versionPreview;
  $('canvasCapture').disabled = capturingCanvas || (canvas.editing && !canvas.previewing);
  $('canvasType').disabled = !!versionPreview;
  $('canvasType').classList.toggle('hidden', canvas.editing);
  $('canvasType').value = canvas.type;
  $('zoomCtl').classList.toggle('hidden', canvas.editing && !canvas.previewing);
  if (canvas.previewing) paintCanvasPreview($('canvasCode').value); // the unsaved draft, never written anywhere
  else if (!canvas.editing) paintCanvasPreview(versionPreview?.content ?? canvas.content, versionPreview?.type || canvas.type);
}

function openCanvasEdit() {
  canvas.editing = true;
  canvas.previewing = false;
  canvas.loaded = canvas.content;
  canvas.dirty = false;
  $('canvasCode').value = canvas.content;
  $('canvasApply').disabled = true;
  syncCanvas();
  $('canvasCode').focus();
}

/* The browser's record of this chat IS the document: the pane, the canvas tools
   (js/canvas-tools.js) and the rewind all read and write that one record, so
   there is no second copy anywhere to adopt from or hand to. */
async function loadCanvas({ silent = false } = {}) {
  const id = canvasSession();
  const switched = canvas.chatId !== id;
  canvas.chatId = id;
  if (switched) {
    // a different chat's pane starts from nothing: drop the old document (and
    // any live preview of it) so it can't linger under the new chat's name
    canvasLiveDone();
    if (zoomMode === 'fit') zoomMode = 1;
    canvas.editing = false; canvas.previewing = false; canvas.dirty = false; canvas.painted = null; canvas.pending = false;
    canvas.content = ''; canvas.type = 'html'; canvas.loaded = '';
    versionPreview = null; updateVersionList(null);
    $('canvasCode').value = '';
    syncCanvas();
  }
  let doc;
  try { doc = await canvasDocGet(id); }
  catch (err) {
    if (!silent) notify(err.message, 'err', { id: 'canvas', title: 'Canvas could not be read' });
    return; // the pane already shows this chat's blank state — nothing stale is left behind
  }
  if (canvas.chatId !== id || canvasSession() !== id) return; // a newer chat won the race
  updateVersionList(doc);
  const content = doc?.content || '', type = doc?.type || 'html';
  canvasLiveDone(); // the real document is in, so the streamed preview is over
  const changed = content !== canvas.content || type !== canvas.type;
  if (type !== canvas.type) canvas.painted = null; // same document, new interpretation — repaint
  canvas.content = content;
  canvas.type = type;
  // a document appeared or was rewritten — flag the composer button rather than
  // yanking the pane open on top of the chat
  if (changed && content.trim() && !canvas.open) canvas.pending = true;
  if (canvas.dirty) {
    if (changed) notify('The model rewrote the canvas while you were editing — your text is untouched.', 'warn', { id: 'canvas', title: 'Canvas changed underneath you' });
  } else if (changed) {
    canvas.loaded = content;
    $('canvasCode').value = content;
  }
  syncCanvas();
}

/* Open or close the pane, remembering the choice across reloads. Opening is the
   moment the document is re-read and redrawn; while it is shut nothing paints
   and nothing steals the screen. */
function setCanvasOpen(open) {
  if (!open) {
    previewRequest++;
    if (versionPreview?.kind === 'revision') {
      versionPreview = null;
      paintVersionList();
    }
  }
  canvas.open = open;
  localStorage.setItem('aiui.canvasClosed', open ? '0' : '1');
  syncCanvas();
  if (open) loadCanvas({ silent: true }).catch(() => {});
}

/* Line-level unified diff: trim the common prefix/suffix, LCS the middle.
   Canvas documents are small; the guard keeps pathological edits cheap. */
function lineDiff(before, after) {
  let a = String(before || '').split('\n'), b = String(after || '').split('\n');
  if (!String(before || '').trim()) a = [];
  if (!String(after || '').trim()) b = [];
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const am = a.slice(s, a.length - e), bm = b.slice(s, b.length - e);
  const ops = [];
  for (let i = 0; i < s; i++) ops.push({ t: ' ', l: a[i] });
  if (am.length * bm.length > 250000) {
    for (const l of am) ops.push({ t: '-', l });
    for (const l of bm) ops.push({ t: '+', l });
  } else {
    const m = am.length, n = bm.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1)); // LCS ≤ min(m,n) ≤ 500 here
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
      dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (am[i] === bm[j]) { ops.push({ t: ' ', l: am[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', l: am[i] }); i++; }
      else { ops.push({ t: '+', l: bm[j] }); j++; }
    }
    while (i < m) ops.push({ t: '-', l: am[i++] });
    while (j < n) ops.push({ t: '+', l: bm[j++] });
  }
  for (let i = a.length - e; i < a.length; i++) ops.push({ t: ' ', l: a[i] });
  return ops;
}

/* Keep only a couple of context lines around each change, like git does. */
function collapseDiff(ops, ctx = 2) {
  const keep = new Set();
  ops.forEach((o, i) => {
    if (o.t === ' ') return;
    for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) keep.add(k);
  });
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    if (keep.has(i)) { out.push(ops[i]); continue; }
    if (out.length && i + 1 < ops.length && keep.has(i + 1)) out.push({ t: '…', l: '' });
  }
  return out;
}

/* Consecutive manual edits belong to one turn; retain the first pre-edit
   document so deleting that turn still restores the whole edit sequence. */
function logCanvasEdit(before, after) {
  const c = chat();
  if (!c) return;
  const last = c.messages[c.messages.length - 1];
  const merge = last?.role === 'user' && last.canvasEdit;
  const original = merge && typeof last.canvasBefore === 'string' ? last.canvasBefore : before;
  const ops = collapseDiff(lineDiff(original, after));
  const added = ops.filter((o) => o.t === '+').length, removed = ops.filter((o) => o.t === '-').length;
  let diff = ops.map((o) => o.t === '…' ? '…' : o.t + o.l).join('\n');
  if (diff.length > 6000) diff = diff.slice(0, 6000) + '\n…(diff truncated)';
  const content = `I ${original.trim() ? 'edited' : 'created'} the canvas document by hand (${added} lines added, ${removed} removed); it is now ${fmtSize(after.length)}. The change:\n` +
    `\`\`\`diff\n${diff}\n\`\`\`\nCall canvas__read if you need the current content before you change it again.`;
  if (merge) {
    last.content = content;
    last.canvasDiff = ops.slice(0, 400);
    last.ts = Date.now();
  } else {
    contextFor(c).appendMessage({ id: uid(), role: 'user', canvasEdit: true, ts: Date.now(), content,
      canvasDiff: ops.slice(0, 400), canvasBefore: before.length <= 200000 ? before : null });
  }
  saveChats();
  if (!busy) renderThread();
  paintCanvasMeta();
}

async function applyCanvasEdit() {
  if (!canvas.dirty) return;
  const next = $('canvasCode').value;
  const before = canvas.content;
  try { await canvasFetch('PUT', next); }
  catch (err) { notify(err.message + ' — your edit is still in the editor, nothing was lost.', 'err', { id: 'canvas', title: 'Canvas not saved' }); return; }
  canvas.content = next; canvas.loaded = next; canvas.dirty = false;
  canvas.painted = null;      // the preview behind the editor is stale now
  if (canvas.previewing) {    // applied from the draft preview: the flow is done, show the saved doc
    canvas.editing = false;
    canvas.previewing = false;
  }
  syncCanvas();
  paintCanvasMeta();
  $('canvasApply').disabled = true;
  toast('Canvas updated.');
  if (next !== before) logCanvasEdit(before, next);
}

/* Editor niceties for the code textarea. All of them edit the value directly,
   so they dispatch an `input` event to keep the dirty/Apply state honest. */
const INDENT = '  ';

function replaceRange(ta, from, to, text, selStart, selEnd) {
  ta.setRangeText(text, from, to, 'preserve');
  ta.selectionStart = selStart;
  ta.selectionEnd = selEnd;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

/* Enter keeps the current line's indentation, and steps one level deeper when
   the text before the caret opens a block (`{`, or an HTML tag that isn't a
   closing or self-closing tag). If a closing token sits right after the caret
   (`<div>|</div>`), it gets its own line back at the original indent. */
function smartEnter(ta) {
  if (ta.selectionStart !== ta.selectionEnd) return false;
  const v = ta.value, pos = ta.selectionStart;
  const ls = v.lastIndexOf('\n', pos - 1) + 1;
  let le = v.indexOf('\n', pos); if (le < 0) le = v.length;
  const before = v.slice(ls, pos), after = v.slice(pos, le);
  const indent = /^[ \t]*/.exec(before)[0];
  const trimmed = before.trimEnd();
  const opens = /[{>]$/.test(trimmed) && !/(<\/[^>]*>|\/>)$/.test(trimmed); // `{`, or an opening tag (not `</x>`, not `<x/>`)
  const tail = after.trimStart();
  if (opens && tail && /^(<\/[^>]*>|[}>])/.test(tail)) {
    const close = tail.trimEnd();
    const line1 = indent + trimmed, line2 = indent + INDENT, line3 = indent + close;
    replaceRange(ta, ls, le, line1 + '\n' + line2 + '\n' + line3,
      ls + line1.length + 1 + line2.length, ls + line1.length + 1 + line2.length);
    return true;
  }
  const ins = '\n' + indent + (opens ? INDENT : '');
  replaceRange(ta, pos, pos, ins, pos + ins.length, pos + ins.length);
  return true;
}

/* Tab indents, Shift+Tab outdents every line the selection touches. Blank lines
   are never padded. The re-indented block stays selected so you can keep going. */
function indentSelection(ta, out) {
  const v = ta.value;
  const from = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
  let end = v.indexOf('\n', Math.max(ta.selectionEnd - 1, from));
  if (end < 0) end = v.length;
  const block = v.slice(from, end);
  const next = block.split('\n')
    .map((l) => (out ? l.replace(/^(?: {1,2}|\t)/, '') : (l.trim() ? INDENT + l : l)))
    .join('\n');
  if (next === block) return false;
  replaceRange(ta, from, end, next, from, from + next.length);
  return true;
}

/* Deleting a canvas turn also puts the document back the way it was before
   that hand edit (the turn carries its own "before" snapshot). */
/* Put the pane back on a given document — what both the canvas-turn delete
   below and a chat rewind do. Everything the pane tracks (code box, dirty
   flag, painted frame, type select) has to move with the document — unless
   the document and its interpretation are exactly what is already showing:
   a rewind back to an unchanged canvas (Regenerate on a turn that never
   touched it) must not restart the user's running frame. */
function restoreCanvasDoc(content, type) {
  if (content === canvas.content && (type || 'html') === canvas.type) { syncCanvas(); return; }
  canvas.content = content;
  canvas.type = type || 'html';
  canvas.loaded = content;
  canvas.dirty = false;
  canvas.editing = false;
  canvas.previewing = false;
  canvas.painted = null;
  canvasLiveDone();
  $('canvasType').value = canvas.type;
  $('canvasCode').value = content;
  $('canvasApply').disabled = true;
  syncCanvas();
}

async function deleteCanvasTurn(msgId) {
  const c = chat();
  if (!c) return;
  const i = c.messages.findIndex((m) => m.id === msgId);
  if (i < 0) return;
  const m = c.messages[i];
  const canRevert = typeof m.canvasBefore === 'string';
  if (!confirm(canRevert
    ? 'Delete this canvas turn and revert the canvas to how it was before that edit?'
    : 'Delete this canvas turn?')) return;
  c.messages.splice(i, 1);
  saveChats();
  if (canRevert) {
    try { await canvasFetch('PUT', m.canvasBefore); }
    catch (err) { notify(err.message + ' — the turn was deleted, but the canvas still holds the newer version.', 'err', { id: 'canvas', title: 'Canvas not reverted' }); if (!busy) renderThread(); return; }
    restoreCanvasDoc(m.canvasBefore, canvas.type);
    toast('Turn deleted — canvas reverted.');
  } else {
    toast('Turn deleted.');
  }
  if (!busy) renderThread();
}

/*
 * Canvas rewind, keyed by message.
 * At the start of every model turn the document is filed away with the chat
 * (canvas-store.js, under that turn's message id — not in the chat record
 * itself, which is rewritten on every save and lives in a tight localStorage).
 * Editing an older turn, Regenerating, or deleting a turn drops later turns
 * from the transcript; the canvas goes back to the snapshot that turn started
 * from, so the pane always matches what's left on screen.
 */

// Never fatal: a canvas that failed to snapshot simply can't be rewound later.
async function canvasSnapshot(msgId, id = canvasSession()) {
  if (!msgId) return false;
  const doc = await canvasDocGet(id);
  if (!doc) return false;
  const r = await canvasSnap(id, msgId);
  return !!r?.ok;
}

async function canvasRewind(msgId, id = canvasSession()) {
  if (!msgId) return;
  const back = await canvasRevertTo(id, msgId);
  if (id !== canvasSession()) return;
  if (!back) {
    // Nothing was filed for that turn (an older chat, or a turn that never
    // touched the canvas): say so only when there is a canvas to be confused by.
    if (canvas.content) toast('No canvas snapshot for that turn — the canvas is left as it is.');
    return;
  }
  restoreCanvasDoc(back.content, back.type);
  toast(back.droppedVers ? `Canvas rewound to before that turn — ${back.droppedVers} pinned copy (ies) went back with it.` : 'Canvas rewound to before that turn.');
}

/* Type dropdown: changes how the document is interpreted — html/svg run as-is,
   markdown renders through md(), mermaid loads the CDN library in the frame,
   code/xml/plaintext show as escaped text. The type is stored with the document
   (in the chat's own record, js/canvas-store.js) and reaches the canvas tools the
   same way, so canvas__render and every future load agree with the pane. */
const CANVAS_TYPES = ['html', 'svg', 'xml', 'markdown', 'mermaid', 'code', 'plaintext'];

async function setCanvasType(type) {
  if (!CANVAS_TYPES.includes(type) || type === canvas.type) return;
  const prev = canvas.type;
  canvas.type = type;
  canvas.painted = null; // force a repaint through the new interpretation
  syncCanvas();
  try { await canvasFetch('PUT', canvas.content, type); }
  catch (err) {
    canvas.type = prev;
    canvas.painted = null;
    syncCanvas();
    notify(err.message + ' — the canvas type was left as it was.', 'err', { id: 'canvas', title: 'Canvas type not saved' });
  }
}

/* ---- the copies the model keeps (canvas__pin_version / canvas__restore_version)
   A pinned copy is the one canvas state that survives a rewind, so it is the
   escape hatch from "the model overwrote the good version": a label, and the copy
   is kept. The copy lives in this chat's own record (js/canvas-store.js), the same
   record a rewind trims — and it is filed under the turn that made it
   (canvasTurnKey), so rewinding past that turn drops the copy with it: undoing the
   turns undoes what they did to the canvas, pins included.

   Both answer with the text of a tool result, so js/canvas-tools.js only has to
   hand over the record. A background run works on its own chat's canvas. */

async function canvasPinVersion(args, sid, meta) {
  const id = sid || canvasSession();
  const doc = await canvasDocGet(id);
  const content = doc?.content || '';
  if (!args.label) {
    const list = await canvasVerIndex(id);
    if (!list.length) return `Nothing is pinned for this canvas (${contentLength(content)} live). Call canvas__pin_version with a label to pin the current state — it survives a rewind, so it is how you keep a working version before trying a risky edit.`;
    const n = list.length;
    return `${n} pinned version(s) of this canvas (oldest first):\n` +
      list.map((v, i) => `${i + 1}. ${v.vid}` + (v.label ? `  "${v.label}"` : '') + `  ${new Date(v.ts).toISOString()}  ${v.bytes} bytes`).join('\n') +
      '\nPass one as id to canvas__restore_version.';
  }
  // The turn the copy is pinned for travels with it: that is what makes a rewind
  // undo the pin, and what the pane can point a pin at.
  const pin = await canvasPin(id, { key: canvasTurnKey(meta), label: String(args.label), content, type: doc?.type || 'html' });
  if (id === canvasSession() && canvasSession() === id) canvasApplyDoc(id, content, doc?.type || 'html');
  return `Pinned ${pin.vid} "${pin.label}": ${contentLength(content)}. Restore with canvas__restore_version (id: "${pin.vid}").`;
}

/* Restore is a live change, not history: the pinned copy becomes the chat's
   document, and the pane follows it through the same flow its own Restore button
   uses (restoreCanvasDoc). */
async function canvasRestoreVersion(args, sid, meta) {
  const id = sid || canvasSession();
  // the tool's field is `id`; the pane's own rows use `version`
  const wanted = String(args.id || args.version || args.vid || '').trim();
  const list = await canvasVerIndex(id);
  if (!wanted) {
    const doc = await canvasDocGet(id);
    if (!list.length) return `Nothing is pinned for this canvas, so there is nothing to restore (${contentLength(doc?.content || '')} live). Pin the current state first: canvas__pin_version with a label.`;
    return `Which version? ${list.length} pinned (oldest first):\n` +
      list.map((v, i) => `${i + 1}. ${v.vid}` + (v.label ? `  "${v.label}"` : '') + `  ${(v.bytes / 1024).toFixed(1)} KB`).join('\n') +
      '\nPass one as id.';
  }
  const hit = wanted === 'newest'
    ? list[list.length - 1]
    : list.filter((v) => v.vid === wanted || v.vid.startsWith(wanted)).slice(-1)[0];
  if (!hit) {
    const names = list.map((v) => v.vid + (v.label ? ` "${v.label}"` : '')).join(', ');
    return `No pinned version "${wanted}" on this canvas. Pinned: ${names || 'nothing'}.`;
  }
  const ver = await canvasVerRestore(id, hit.vid);
  if (!ver) return `Pin ${hit.vid} is gone — the chat's history was rewritten since it was pinned.`;
  await canvasDocPut(id, { content: ver.content, type: ver.type });
  if (id === canvasSession() && canvasSession() === id) canvasApplyDoc(id, ver.content, ver.type);
  const where = ver.content.includes('`') ? '~~~' : '```';
  return `Restored pin ${hit.vid}${ver.label ? ` "${ver.label}"` : ''} (${contentLength(ver.content)}). Live in the pane now.\n${where}${ver.type === 'markdown' ? 'md' : ''}\n${ver.content}\n${where}`;
}

export { CANVAS_EMPTY, CANVAS_TYPES, applyCanvasEdit, applyZoom, canvas, canvasApplyDoc, canvasCsp, canvasDocument, canvasFetch, canvasLive, canvasLiveDone, canvasPinVersion, canvasRestoreVersion, canvasRewind, canvasSession, canvasSnapshot, canvasTurnKey, canvasWide, captureCanvasRender, collapseDiff, contentLength, deleteCanvasTurn, fmtSize, indentSelection, lineDiff, loadCanvas, openCanvasEdit, paneBox, paintCanvasMeta, paintCanvasPreview, partialJsonString, previewCanvasCall, rebuildCanvasView, resetCanvasView, restoreCanvasDoc, setCanvasOpen, setCanvasType, smartEnter, syncCanvas, toggleCanvasFull, typedDocument, zoomFit, zoomIn, zoomOut, zoomReset };
