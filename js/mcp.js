/* MCP tool discovery/invocation and the MCP settings list. */
import { chat, load, requestPrefs, settings } from './state.js';
import { headers, send } from './chat.js';
import { availableAgents, delegationTools } from './agents.mjs';
import { flattenMcpResult } from './mcp-result.mjs';
import { $, dismiss, notify, toast } from './util.js';
import { canvasDocument, captureCanvasRender, typedDocument } from './canvas.js';
import { canvasToolDefs, canvasToolsCall, isCanvasTool } from './canvas-tools.js';
import { renderHints } from './render.js';
import { renderToolGroups } from './settings.js';
import { alarmToolDefs, isAlarmTool, alarmToolsCall } from './alarm-tools.js';
import { api, serverMode } from './server-api.js';
import { loadCanvas } from './canvas.js';
import { flushAlarmChanges } from './alarm-store.js';
import { dataBytes, fitImage, inlinable, mediaLine, mediaPut, mediaPutAll, mediaRef, resolveB64Args, resolveMediaRefs, visionInlineBytes } from './media.js';

let mcpTools = [];         // flattened, namespaced MCP tools
let mcpServers = [];

/* ------------------------------ MCP tools ------------------------------ */
// Provider function names must match ^[a-zA-Z0-9_-]{1,64}$, so both halves are sanitized.
const nsName = (server, tool) => (server.name.replace(/[^\w-]/g, '_') + '__' + String(tool.name).replace(/[^\w-]/g, '_')).slice(0, 64);

// the Tools panel can switch individual tools off; disabled ones are never sent
function activeTools(c = chat(), prefs = requestPrefs(c)) {
  const { disabledTools = [], agentTools } = prefs;
  const tools = mcpTools.filter(({ function: { name } }) => agentTools ? agentTools.includes(name) : !disabledTools.includes(name));
  if (serverMode() && availableAgents(prefs).length) tools.push(...delegationTools);
  return tools;
}

let mcpLoading = Promise.resolve();

function loadMcp() {
  const next = mcpLoading.catch(() => {}).then(discoverMcp);
  mcpLoading = next;
  return next;
}

async function waitForMcp() {
  let pending;
  do { pending = mcpLoading; await pending; } while (pending !== mcpLoading);
}

async function discoverMcp() {
  const r = await fetch('/api/mcp').then((x) => x.json()).catch((err) => {
    notify('The MCP host could not be read: ' + err.message, 'err', { id: 'mcp-host', title: 'MCP' });
    return { servers: [] };
  });
  const nextServers = r.servers || [];
  const nextTools = [];
  for (const s of nextServers) {
    if (s.enabled === false) {
      // disabled: never connect, never contribute tools
      s.connected = false; s.lastError = null;
      dismiss('mcp-' + s.id);
      continue;
    }
    // the server lazily spawns/connects on this call, so ask every configured server
    const t = await fetch(`/api/mcp/${s.id}/tools`).then((x) => x.json()).catch(() => ({ tools: [], error: null }));
    s.connected = !!t.tools;
    s.lastError = t.error?.message || null;
    if (t.error) notify(t.error.message, 'err', { id: 'mcp-' + s.id, title: `MCP "${s.name}" is not connected` });
    else dismiss('mcp-' + s.id);
    for (const tool of t.tools || []) {
      nextTools.push({
        type: 'function',
        serverId: s.id, serverName: s.name, mcpName: tool.name,
        function: {
          name: nsName(s, tool),
          description: (tool.description || `MCP tool ${tool.name} from ${s.name}`).slice(0, 1000),
          parameters: tool.inputSchema && tool.inputSchema.type ? tool.inputSchema : { type: 'object', properties: {} },
        },
      });
    }
  }
  // the alarm tools run in this browser (js/alarm-tools.js), not on the server:
  // they read this browser's localStorage alarms, so they ride along as a
  // pseudo-server row that is always connected, and its tools can be switched
  // off in the Tools panel like any other server's
  if (!nextServers.some((s) => s.id === 'alarm')) {
    nextServers.push({ id: 'alarm', name: 'alarm', builtin: true, client: !serverMode(), enabled: true, connected: true, lastError: null });
  }
  // the canvas tools run in this browser as well: they answer out of this chat's
  // own record, so — like the alarm tools — they ride along as a pseudo-server
  // row that is always connected and can be switched off tool by tool
  if (!nextServers.some((s) => s.id === 'canvas')) {
    nextServers.push({ id: 'canvas', name: 'canvas', builtin: true, client: !serverMode(), enabled: true, connected: true, lastError: null });
  }
  if (!nextTools.some((t) => t.serverId === 'canvas')) {
    nextTools.push(...canvasToolDefs().map((t) => ({
      type: 'function',
      serverId: 'canvas', serverName: 'canvas', mcpName: t.name,
      function: {
        // published under the same namespace the MCP host would give these tools,
        // and under the same description cap a server's tools get
        name: nsName({ name: 'canvas' }, t),
        description: (t.description || `Canvas tool ${t.name}`).slice(0, 1000),
        parameters: t.inputSchema && t.inputSchema.type ? t.inputSchema : { type: 'object', properties: {} },
      },
    })));
  }
  if (!nextTools.some((t) => t.serverId === 'alarm')) {
    nextTools.push(...alarmToolDefs().map((t) => ({
      type: 'function',
      serverId: 'alarm', serverName: 'alarm', mcpName: t.name,
      function: {
        name: t.name,
        description: (t.description || `Alarm tool ${t.name}`).slice(0, 1000),
        parameters: t.inputSchema && t.inputSchema.type ? t.inputSchema : { type: 'object', properties: {} },
      },
    })));
  }
  mcpServers = nextServers;
  mcpTools = nextTools;
  renderMcpList();
  renderHints();
  renderToolGroups(); // the Tools panel mirrors what was just discovered
}

/* Where a returned image is stored and how big the model's copy is — Settings →
   General. The mode travels with the part because media.js reads no settings
   (state.js imports it, so it must not import back). */
const storeCtx = (chatId, src) => ({ chatId, src, store: settings.imageStore, maxEdge: Number(settings.imageMaxEdge) || undefined });

/* The copy that goes to the model in this request. "Keep original size" means
   exactly that, inline byte cap aside; the other modes cap the long edge, since
   every replayed turn pays for the pixels again. */
const modelCopy = (dataUrl) => (settings.imageStore === 'original'
  ? dataUrl
  : fitImage(dataUrl, Number(settings.imageMaxEdge) || undefined));

async function callTool(tc, signal, session = null, meta = {}) {
  let args = {};
  try { args = tc.args ? JSON.parse(tc.args) : {}; } catch { return { content: `Invalid JSON arguments: ${tc.args}`, isError: true }; }
  // `b64(aiui-media://…)` in an argument stands for stored media: expand it here,
  // so a tool that wants base64 receives bytes, not the model's shorthand
  if (!serverMode()) args = await resolveB64Args(args);
  // Alarm commands use the shared store and check endpoint in server mode.
  if (isAlarmTool(tc.name)) {
    const sid = session || chat()?.id || '';
    const result = await alarmToolsCall(tc.name, args, { sessionId: sid, servers: mcpServers });
    if (serverMode()) await flushAlarmChanges();
    return result;
  }
  // Canvas source changes go through the store. Capturing a live frame uses the pane.
  if (isCanvasTool(tc.name)) {
    const sid = session || chat()?.id || '';
    let r;
    if (serverMode()) {
      try {
        r = await api('canvas/' + encodeURIComponent(sid) + '/tool', 'POST', { name: tc.name, args, meta }, { signal });
        if (sid === chat()?.id && !r.render && tc.name !== 'canvas__render') await loadCanvas({ silent: true });
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        return { content: error.message, isError: true };
      }
    } else r = await canvasToolsCall(tc.name, args, { sessionId: sid, meta });
    // a render is rasterized by this browser's engine and attaches a real PNG
    if (r.render) { await attachCanvasShot(r, r.render, sid, tc.name, signal); delete r.render; }
    return r;
  }
  const spec = mcpTools.find((t) => t.function.name === tc.name);
  if (!spec) return { content: `Unknown tool "${tc.name}".`, isError: true };
  // the run's chat, snapshotted when the turn started: if that chat is deleted
  // or switched away mid-run, chat()?.id would silently move the write to
  // whichever chat is active now
  const sid = session || chat()?.id;

  try {
    const r = await fetch(`/api/mcp/${spec.serverId}/call`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: spec.mcpName, arguments: args, session: sid }),
      signal, // Stop tears the call down mid-flight instead of waiting it out
    });
    const j = await r.json();
    if (!r.ok) return { content: j?.error?.message || `Tool call failed (HTTP ${r.status})`, isError: true };
    /* Media never goes into the chat: it is stored here in the browser and the
       model gets a short reference instead. `refs[i]` belongs to content part i
       (so nothing moves: the reference simply replaces "[image ...]"), and
       `images` keeps the actual data URLs so the picture still reaches a
       vision-capable model and the tool card still shows it immediately. */
    const parts = (j.result?.content || []).map((item) => (/^(image|audio|video|resource)$/.test(item?.type) ? item : null));
    const stored = serverMode() ? (j.result?.content || []).map((item) => item?.media)
      : await mediaPutAll(parts, storeCtx(sid, spec.mcpName));
    const refs = stored.map((rec) => rec ? mediaRef(rec) : null);
    const out = { content: flattenMcpResult(j.result, stored.map((rec) => (rec ? mediaLine(rec) : null))), isError: !!j.result?.isError };
    const pics = [];
    for (const rec of stored) {
      if (rec?.kind !== 'image') continue;
      if (serverMode()) {
        if (rec.model) pics.push('aiui-media://' + rec.id);
        continue;
      }
      if (!rec.dataUrl) continue;
      // only what this browser (and the provider) can decode rides inline: SVG
      // and undecodable bytes stay a stored reference — a part the provider's
      // toolkit would refuse is dropped server-side, and that divergence rides
      // every replayed turn, breaking the prefix cache
      if (!(await inlinable(rec.dataUrl))) continue;
      const url = await modelCopy(rec.dataUrl); // the model decodes what we send — cap its pixels
      if (dataBytes(url) <= visionInlineBytes()) pics.push(url);
    }
    if (pics.length) out.images = pics;
    const found = refs.filter(Boolean);
    if (found.length) out.media = found;
    // a render is requested by a server's tool (a canvas render, an image
    // capture): rasterize it in this browser and attach the PNG.
    if (j.result?.render) await attachCanvasShot(out, j.result.render, sid, spec.mcpName, signal);
    return out;
  } catch (err) {
    // a user Stop is not a tool failure — let the run loop unwind as an abort
    if (err.name === 'AbortError') throw err;
    return { content: `Tool call failed: ${err.message}`, isError: true };
  }
}

/* A render the model asked for is rasterized here (this browser is the only
   engine in the app) and the PNG is attached to the tool answer: a copy capped
   for the model, the document's console output as text, and a stored reference
   for the picture the model was shown. */
async function attachCanvasShot(out, render, sid, label, signal) {
  try {
    // canvas.js decides the size, the injection and whether to reuse the user's
    // live pane, so the picture the model gets is the one the user is looking at
    const shot = await captureCanvasRender(render, sid, signal);
    signal?.throwIfAborted();
    if (shot.video) {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(shot.video);
      });
      signal?.throwIfAborted();
      const extension = shot.video.type === 'video/mp4' ? 'mp4' : 'webm';
      const rec = await mediaPut({ kind: 'video', dataUrl, mimeType: shot.video.type, name: (label || 'canvas') + '.' + extension }, storeCtx(sid, label));
      signal?.throwIfAborted();
      if (!rec) throw new Error('The recorded clip could not be stored.');
      out.content += '\n\n' + mediaLine(rec);
      out.media = [...(out.media || []), mediaRef(rec)];
      if (shot.log) out.content += '\n\nConsole output while the document ran:\n' + shot.log;
      return out;
    }
    // only a decodeable raster rides inline — see the attach loop in callTool
    if (!serverMode() && await inlinable(shot.png)) out.images = [await modelCopy(shot.png), ...(out.images || [])];
    // The document's console output rides along as text: a script that threw,
    // or one that prints state, can be debugged from the render itself.
    if (shot.log) out.content += `\n\nConsole output while the document ran:\n${shot.log}`;
    // A render the user may not even have open in the pane, so the picture the
    // model was shown gets a reference of its own, like any other media part —
    // last, because a quoted link is more useful than anything above it.
    signal?.throwIfAborted();
    const rec = await mediaPut({ kind: 'image', dataUrl: shot.png, mimeType: 'image/png', name: `${label || 'render'}.png` }, storeCtx(sid, label));
    if (rec) {
      out.content += `\n\n${mediaLine(rec)}`;
      out.media = [...(out.media || []), mediaRef(rec)];
      if (serverMode() && rec.model) out.images = ['aiui-media://' + rec.id, ...(out.images || [])];
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    out.content = `Canvas render failed: ${err.message}`;
    out.isError = true;
  }
  return out;
}
/* Rasterize HTML/SVG in the browser engine — zero dependencies.
   SVG passes through (namespace ensured). Any other markup first runs once in a
   throwaway sandboxed frame so the model sees the DOM at capture time — games,
   D3, anything drawing into <canvas> — and that snapshot is then wrapped in an SVG
   foreignObject. A page script that throws, or a frame that never answers, is
   reported to the model as a failed render instead of answered with a blank image. */

/* Injected first into every canvas document — the pane's live frame and the
   rasterizer's throwaway frame alike — so a render can carry the document's own
   console output. Wraps the console methods and listens for runtime errors,
   keeps a bounded ring of entries, and (a) posts each entry to the parent as it
   happens for the pane's live console strip, (b) exposes the accumulated list
   through window.__aiuiConsole() for the snapshot reply to pick up. Self-contained
   like the other bootstraps: serialized with toString(), runs inside the frame. */
function consoleCaptureBootstrap() {
  var KEEP = 300, WIDTH = 500;   // entries kept / max chars per entry
  var entries = [], total = 0;
  function fmt(v, d) {
    d = d || 0;
    try {
      if (v === null) return 'null';
      var t = typeof v;
      if (t === 'string') return d ? '"' + v + '"' : v;
      if (t !== 'object') return String(v);
      if (v instanceof Error) return String(v.stack || v.name + ': ' + v.message).split('\n').slice(0, 4).join('\n');
      if (typeof Element !== 'undefined' && v instanceof Element) return '<' + v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + '>';
      if (d > 2) return '…';
      if (Array.isArray(v)) return '[' + v.slice(0, 40).map(function (x) { return fmt(x, d + 1); }).join(', ') + (v.length > 40 ? ', …' : '') + ']';
      var ks = Object.keys(v).slice(0, 12);
      return '{' + ks.map(function (k) { return k + ': ' + fmt(v[k], d + 1); }).join(', ') + '}';
    } catch (e) { return String(v); }
  }
  function add(kind, args) {
    var text;
    try { text = Array.prototype.map.call(args, fmt).join(' '); } catch (e) { text = '(unprintable)'; }
    if (!text) return;
    total++;
    if (text.length > WIDTH) text = text.slice(0, WIDTH) + '…';
    entries.push({ kind: kind, text: text });
    if (entries.length > KEEP) entries.shift();
    try { parent.postMessage({ __aiuiLog: 1, kind: kind, text: text }, '*'); } catch (e) { /* a hostile CSP can block the parent — capture still works */ }
  }
  var kinds = { log: 'log', info: 'info', warn: 'warn', error: 'error', debug: 'log', trace: 'log', dir: 'log' };
  Object.keys(kinds).forEach(function (m) {
    var orig = console[m];
    console[m] = function () {
      add(kinds[m], arguments);
      try { if (orig) orig.apply(console, arguments); } catch (e) { /* nothing to fall back to */ }
    };
  });
  // capture=true: resource load failures (img/script/…) never bubble, but they are
  // exactly the kind of thing a render should be able to explain.
  addEventListener('error', function (ev) {
    if (ev && ev.message) add('error', [ev.message + (ev.filename ? ' (' + String(ev.filename).split('/').pop() + ':' + ev.lineno + ':' + ev.colno + ')' : '')]);
    else add('error', ['resource failed to load: ' + ((ev && ev.target && (ev.target.src || ev.target.href)) || 'unknown')]);
  }, true);
  addEventListener('unhandledrejection', function (ev) {
    var r = ev && ev.reason;
    add('error', ['Unhandled promise rejection: ' + fmt(r && (r.stack || r.message) ? (r.stack || r.message) : r)]);
  });
  window.__aiuiConsole = function () { return { entries: entries.slice(), total: total }; };
}

// Injected into the throwaway frame. Must be self-contained: it is serialized with
// toString() and runs inside that document, not in this module's scope.
function snapshotBootstrap(captureAfterMs) {
  let sent = false, scriptError = '';
  const post = (msg) => { if (sent) return; sent = true; parent.postMessage({ aiuiSnapshot: 1, ...msg }, '*'); };
  // Don't abort on a script error: just record it. freeze() still returns the half-built
  // render (plus the console log), which beats failing the whole call over one bad line.
  addEventListener('error', (ev) => { scriptError = scriptError || ((ev && ev.message) || 'script error'); });
  // An SVG image can't load bitmaps — not even data: URLs — so <canvas>/<video>
  // pixels are handed back separately and composited onto the raster afterwards.
  const bitmaps = [];
  let missingCanvasPixels = 0;
  function grab(el, kind) {
    try {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) return;
      let src;
      if (kind === 'canvas') {
        if (!el.width || !el.height) { missingCanvasPixels++; return; }
        src = el.toDataURL('image/png');
        if (src === 'data:,') { missingCanvasPixels++; return; }
      }
      else {
        if (!el.videoWidth) return;
        const tmp = document.createElement('canvas');
        tmp.width = el.videoWidth; tmp.height = el.videoHeight;
        tmp.getContext('2d').drawImage(el, 0, 0);
        src = tmp.toDataURL('image/png');
      }
      bitmaps.push({ src, x: box.left, y: box.top, w: box.width, h: box.height });
    } catch { /* tainted by cross-origin pixels: nothing we can do about it */ }
  }
  function freeze() {
    if (sent) return;
    if (!innerWidth || !innerHeight) {
      post({ error: 'The capture frame has a zero-sized viewport. Retry canvas__render when the browser tab is visible.' });
      return;
    }
    // Freeze CSS animations/transitions at capture time:
    // the snapshot restarts stylesheets from t=0, which would otherwise capture
    // the un-animated start state. commitStyles bakes the current progress into
    // inline styles; the kill-style keeps later restarts from replaying them.
    try {
      if (typeof document.getAnimations === 'function') {
        document.getAnimations().forEach((a) => { try { a.pause(); a.commitStyles(); } catch { /* some animations refuse commitStyles */ } });
      }
      const s = document.createElement('style');
      s.textContent = '*,*::before,*::after{animation:none !important;transition:none !important}';
      (document.head || document.documentElement).appendChild(s);
    } catch { /* an engine without the Animations API still gets the raw DOM */ }
    document.querySelectorAll('canvas').forEach((c) => grab(c, 'canvas'));
    if (missingCanvasPixels && !bitmaps.length) {
      post({ error: 'The document created a canvas without a drawable buffer. Check its canvas sizing or WebGL initialization.' });
      return;
    }
    document.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch {} grab(v, 'video'); });
    // a clip still playing means there is no final frame, and a nested frame would
    // just be blank — swap it for an empty box so the rest of the layout holds
    document.querySelectorAll('audio, embed, object').forEach((n) => n.remove());
    document.querySelectorAll('iframe').forEach((f) => {
      const box = f.getBoundingClientRect();
      const ph = document.createElement('div');
      ph.setAttribute('style', `${f.getAttribute('style') || ''};width:${box.width}px;height:${box.height}px`);
      f.replaceWith(ph);
    });
    document.querySelectorAll('script').forEach((n) => n.remove());
    // XMLSerializer, not outerHTML: the raster embeds this in an SVG document, which
    // is parsed as XML, so void tags have to be self-closed and entities escaped.
    // A throwing script shouldn't cost us the whole picture — a half-built render
    // with a note is worth more to the model than a failed call, and the script's
    // full output is already in the console log the caller gets back. The note goes
    // into the DOM (textContent: the message can't break the XML raster) so the
    // rendered image shows where the document stopped.
    if (scriptError) {
      const n = document.createElement('div');
      n.textContent = `The document threw while it ran (${scriptError}). Rendered as far as it got.`;
      n.setAttribute('style', 'border:1px dashed #c0392b;color:#c0392b;padding:6px 8px;font:12px system-ui');
      if (document.body) document.body.insertBefore(n, document.body.firstChild);
    }
    // Serialize the WHOLE document, not just body: the document's <style> tags
    // live in <head>, and body-only markup would rasterize without any CSS.
    // (The live-capture path below does the same via its documentElement clone.)
    post({
      html: new XMLSerializer().serializeToString(document.documentElement),
      bitmaps,
      logs: window.__aiuiConsole ? window.__aiuiConsole() : { entries: [], total: 0 },
    });
  }
  if (window.__aiuiAfterLoad) {
    window.__aiuiAfterLoad.then(() => setTimeout(freeze, captureAfterMs), error => {
      post({ error: 'The after_load script failed: ' + String(error?.message || error) });
    });
  } else if (document.readyState === 'complete') setTimeout(freeze, captureAfterMs);
  else {
    const start = () => {
      clearTimeout(timer);
      removeEventListener('load', start);
      setTimeout(freeze, captureAfterMs);
    };
    const timer = setTimeout(start, 3000);
    addEventListener('load', start, { once: true });
  }
}

/* Injected into the canvas pane's live preview frame. It answers a capture request
   from the parent without disturbing what the user is watching: everything is
   serialized from a clone, so the document's scripts, timers and media keep
   running while the model gets a still of the current frame. Self-contained —
   serialized with toString() and run inside that document. */
function liveCaptureBootstrap() {
  addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== parent || !d || d.__aiuiSnap !== 1) return;
    const id = d.id;
    // Deferred one task so the frame can finish whatever it is mid-way through.
    const reply = (msg) => setTimeout(() => { try { parent.postMessage({ __aiuiSnap: 1, id, ...msg }, '*'); } catch {} }, 0);
    try {
      // Pixels of a live <canvas>/<video> don't survive cloning (and an SVG image
      // can't load them anyway), so they travel separately and get composited back
      // on by the parent, at their on-screen position.
      const canvases = document.querySelectorAll('canvas');
      const videos = document.querySelectorAll('video');
      const frames = document.querySelectorAll('iframe');
      const clone = document.documentElement.cloneNode(true);
      const animations = d.sampleMotion ? document.getAnimations?.() : null;
      if (animations?.length) {
        const nodes = [document.documentElement, ...document.documentElement.querySelectorAll('*')];
        const copies = [clone, ...clone.querySelectorAll('*')];
        const byElement = new Map(nodes.map((node, index) => [node, copies[index]]));
        for (const animation of animations) {
          const effect = animation.effect;
          const copy = byElement.get(effect?.target);
          if (!copy?.style || effect.pseudoElement || !effect.getKeyframes) continue;
          const computed = getComputedStyle(effect.target);
          for (const frame of effect.getKeyframes()) {
            for (const property of Object.keys(frame)) {
              if (['offset', 'computedOffset', 'easing', 'composite'].includes(property)) continue;
              const css = property.startsWith('--') ? property : property.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
              copy.style.setProperty(css, computed.getPropertyValue(css), 'important');
            }
          }
        }
        const style = document.createElement('style');
        style.textContent = '*,*::before,*::after{animation:none !important;transition:none !important}';
        (clone.querySelector('head') || clone).appendChild(style);
      }
      const bitmaps = [];
      const grab = (el, kind) => {
        try {
          const box = el.getBoundingClientRect();
          if (!box.width || !box.height) return;
          let src;
          if (kind === 'canvas') src = el.toDataURL('image/png');
          else {
            if (!el.videoWidth) return;
            const tmp = document.createElement('canvas');
            tmp.width = el.videoWidth; tmp.height = el.videoHeight;
            tmp.getContext('2d').drawImage(el, 0, 0);
            src = tmp.toDataURL('image/png');
          }
          bitmaps.push({ src, x: box.left, y: box.top, w: box.width, h: box.height });
        } catch { /* tainted by cross-origin pixels: nothing we can do about it */ }
      };
      canvases.forEach((canvas) => grab(canvas, 'canvas'));
      videos.forEach((video) => grab(video, 'video'));
      clone.querySelectorAll('iframe').forEach((f, index) => {
        // A cloned iframe would re-navigate to a blank page: swap it for a box the
        // size the live one is, so the rest of the layout holds.
        const box = frames[index].getBoundingClientRect();
        const ph = document.createElement('div');
        ph.setAttribute('style', `${f.getAttribute('style') || ''};width:${box.width}px;height:${box.height}px`);
        f.replaceWith(ph);
      });
      clone.querySelectorAll('script, audio, embed, object').forEach((n) => n.remove());
      // XMLSerializer, not outerHTML: the raster embeds this in an SVG document,
      // which is parsed as XML, so void tags must be self-closed and entities escaped.
      reply({ html: new XMLSerializer().serializeToString(clone), bitmaps,
        logs: d.sampleMotion ? window.__aiuiConsole?.() : undefined });
    } catch (err) {
      reply({ error: String((err && err.message) || err) });
    }
  });
}

function snapshotDocument({ content, doc = '', width, height, captureAfterMs, afterLoad, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');   // opaque origin: no /api, no storage, no reach into this page
    // `doc` is a finished document (a canvas render with its injection already
    // in it); otherwise the plain document for this content.
    const source = doc || canvasDocument(content, `<script>(${snapshotBootstrap.toString()})(${captureAfterMs});</script>`);
    // Keep the frame in the viewport and eligible for compositing. Fully
    // invisible frames can skip animation and WebGL frame production.
    frame.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;border:0;margin:0;opacity:.001;pointer-events:none`;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    let settled = false;
    const finish = () => { clearTimeout(timer); removeEventListener('message', onMessage); signal?.removeEventListener('abort', onAbort); frame.remove(); };
    const onAbort = () => { if (settled) return; settled = true; finish(); reject(signal.reason); };
    function onMessage(ev) {
      if (ev.source !== frame.contentWindow || !ev.data?.aiuiSnapshot) return;
      settled = true;
      finish();
      if (ev.data.error) reject(new Error(ev.data.error));
      else resolve({ html: ev.data.html, bitmaps: ev.data.bitmaps || [], logs: ev.data.logs || { entries: [], total: 0 } });
    }
    const timeoutMs = captureAfterMs + (afterLoad ? 14000 : 4000);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      finish();
      reject(new Error(afterLoad ? `window load, the after_load script, or capture did not finish within ${timeoutMs}ms` : `the canvas did not return a snapshot within ${timeoutMs}ms`));
    }, timeoutMs);
    addEventListener('message', onMessage);
    signal?.addEventListener('abort', onAbort, { once: true });
    document.body.appendChild(frame);
    // Establish the iframe's layout before navigating it. Initializing a 3D
    // camera in a 0×0 viewport can poison the aspect ratio and drawing buffer.
    frame.getBoundingClientRect();
    frame.srcdoc = source;
  });
}

// XML comments may not contain `--`, but the preview pane parses the document as
// HTML, which tolerates it — so a document that looks fine in the preview can still
// fail as a strict SVG image. Comments draw nothing, so dropping them is a safe repair.
const withoutComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '');

/* The snapshot is XHTML, which an <img> only renders inside an SVG foreignObject.
   The outer <svg> always carries px units: Chrome won't rasterize one whose
   width/height are missing or auto. */
const foreignSvg = (html, width, height) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
  `<foreignObject width="100%" height="100%">` +
  `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${width}px;height:${height}px;background:#fff;overflow:hidden">${html}</div>` +
  `</foreignObject></svg>`;

/* Turn a document into the markup a raster can be built from — the static
   SVG source untouched, anything that can move or draw first run in the throwaway
   frame at the requested size. */
async function snapshotSvg({ content, doc = '', type = 'html', mime, width = 1024, height = 768, captureAfterMs = 1200, forceRun = false, afterLoad, signal }) {
  // A stored aiui-media:// reference cannot be fetched from here either — the
  // throwaway frame is opaque-origin — so the bytes travel with the document.
  // A supplied doc is already compiled with its media and replaces content.
  if (!doc) content = await resolveMediaRefs(content);
  signal?.throwIfAborted();
  // Typed documents (markdown, mermaid, code, xml, plaintext) are turned into the
  // same HTML the preview pane runs — shared with canvas.js so the two never drift.
  if (!doc && type && !['html', 'svg', 'auto'].includes(type)) {
    content = await typedDocument(content, type);
    mime = 'text/html';
  }
  const isSvg = mime === 'image/svg+xml';
  // SVG-as-image can't run scripts either, so a scripted SVG goes through the same
  // throwaway frame and comes back as an XHTML snapshot.
  const needsRun = forceRun || !!doc || !isSvg || /<script\b/i.test(content);
  if (!needsRun) {
    let svg = content.trim();
    if (!/xmlns=/.test(svg)) svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    return { svg, bitmaps: [], needsRun: false, logs: { entries: [], total: 0 } };   // a static document runs no scripts, so has no console
  }
  // Skip the capture delay for static markup.
  // A <style> tag alone isn't motion — only one carrying keyframes/animation/transition
  // rules is — otherwise every styled document would pay the wait for nothing.
  const moves = /@keyframes\b|\b(?:animation|transition)(?:-[a-z-]+)?\s*:/i;
  const live = !!doc || /<(script|canvas|video|audio|embed|iframe|animate|set)\b/i.test(content) || moves.test(content);
  const snap = await snapshotDocument({ content, doc, width, height, captureAfterMs: live ? captureAfterMs : 0, afterLoad, signal });
  return { svg: foreignSvg(snap.html, width, height), bitmaps: snap.bitmaps, needsRun: true, logs: snap.logs };
}

/* Raster an SVG string through the browser's image decoder, then paint the
   <canvas>/<video> layer the snapshot handed back by hand (an SVG image can't load
   bitmaps itself). `repair` re-captures the document with the preview's lenient
   HTML parser, for the rare source the strict XML parser refuses. Returns the PNG
   data URL plus the console text the run produced (see renderLogs). */
async function rasterSurface({ svg, bitmaps = [], width, height, needsRun = true, repair = null, logs = null }) {
  const load = (s) => new Promise((resolve, reject) => {
    const im = new Image();
    im.decoding = 'sync';
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('unparseable'));
    im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s);
  });
  let img;
  try {
    img = await load(svg);
  } catch {
    // Repair ladder: strip illegal comments, and for a static SVG give the lenient
    // HTML parser (the same one the preview uses) a chance to fix void tags and
    // other HTML-isms before giving up.
    try {
      img = await load(withoutComments(svg));
    } catch {
      const again = !needsRun && repair ? await repair().catch(() => null) : null;
      if (!again) throw new Error('the browser could not parse the document as SVG/HTML');
      svg = again.svg; bitmaps = again.bitmaps || []; logs = again.logs || logs;
      try { img = await load(svg); }
      catch { try { img = await load(withoutComments(svg)); } catch { throw new Error('the browser could not parse the document as SVG/HTML'); } }
    }
  }
  const w = img.naturalWidth || width, h = img.naturalHeight || height;
  const surface = document.createElement('canvas');
  surface.width = Math.min(w, 4096); surface.height = Math.min(h, 4096);
  const ctx = surface.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, surface.width, surface.height);
  ctx.drawImage(img, 0, 0, surface.width, surface.height);
  const sx = surface.width / w, sy = surface.height / h;
  for (const b of bitmaps) {
    const bi = new Image();
    try {
      await new Promise((resolve, reject) => { bi.onload = resolve; bi.onerror = () => reject(new Error('bitmap')); bi.src = b.src; });
      ctx.drawImage(bi, b.x * sx, b.y * sy, b.w * sx, b.h * sy);
    } catch { /* the grab was tainted or empty: leave the hole rather than fail the render */ }
  }
  return { surface, log: renderLogs(logs) };
}

async function rasterFromSvg(options) {
  const { surface, log } = await rasterSurface(options);
  return { png: surface.toDataURL('image/png'), log };
}

/* The console half of a render: the captured entries as compact text for the
   model. Bounded so a document that logs in a loop can't drown the tool result. */
const LOG_LINES = 200, LOG_CHARS = 6000;
function renderLogs(logs) {
  const entries = logs?.entries;
  if (!entries?.length) return '';
  const shown = entries.slice(-LOG_LINES);
  const older = (logs.total || entries.length) - shown.length;
  const head = older > 0 ? `…${older} older entries dropped, showing the last ${shown.length}\n` : '';
  const body = shown.map((e) => `[${e.kind}] ${e.text}`).join('\n');
  const s = head + body;
  return s.length > LOG_CHARS ? s.slice(0, LOG_CHARS) + `\n…(${shown.length} entries, truncated)` : s;
}

async function rasterizeCanvas(opts) {
  const width = opts.width || 1024, height = opts.height || 768;
  const shot = await snapshotSvg({ ...opts, width, height });
  opts.signal?.throwIfAborted();
  return rasterFromSvg({
    ...shot, width, height,
    repair: () => snapshotSvg({ ...opts, width, height, mime: 'text/html', forceRun: true }),
  });
}

/* The media parts are flattened by index: a stored part becomes the reference
   line the model can quote, an unstorable one keeps a description of what was
   dropped (a 20 MB video the browser refused to keep is still worth telling the
   model about). `refs` is position-for-position with result.content. */
/* ------------------------------ canvas pane ------------------------------ */
/* The canvas lives in this browser: one document per chat in the chat's own
   record (js/canvas-store.js), read and written by this pane and by the canvas
   tools (js/canvas-tools.js). Consecutive hand edits write that document and share one user turn. */

/* ------------------------------ MCP settings ------------------------------ */
async function loadMcpList() {
  const r = await fetch('/api/mcp').then((x) => x.json()).catch(() => ({ servers: [] }));
  mcpServers = r.servers || [];
  // the browser-side alarm pseudo-server rides along in this list too
  if (!mcpServers.some((s) => s.id === 'alarm')) {
    mcpServers.push({ id: 'alarm', name: 'alarm', builtin: true, client: !serverMode(), enabled: true, connected: true, lastError: null });
  }
  // the canvas tools ride along here too: they answer out of this chat's record
  if (!mcpServers.some((s) => s.id === 'canvas')) {
    mcpServers.push({ id: 'canvas', name: 'canvas', builtin: true, client: !serverMode(), enabled: true, connected: true, lastError: null });
  }
  // the row being edited can vanish (removed, or the host restarted) — drop the form back to "add"
  if (editingMcpId !== null && !mcpServers.some((s) => s.id === editingMcpId)) closeMcpEditor();
  renderMcpList();
}

function renderMcpList() {
  const box = $('mcpList');
  if (!box) return;
  box.innerHTML = '';
  if (!mcpServers.length) {
    box.innerHTML = '<div class="note">No MCP servers yet.</div>';
    return;
  }
  for (const s of mcpServers) {
    const on = s.enabled !== false;
    const el = document.createElement('div');
    el.className = 'mcp-item' + (on ? '' : ' off');
    el.dataset.id = s.id;
    if (s.id === editingMcpId) el.classList.add('editing');
    const dot = document.createElement('span');
    dot.className = 'dot ' + (on ? (s.connected ? 'on' : (s.lastError ? 'err' : 'idle')) : 'idle');
    dot.title = on ? (s.connected ? 'Connected' : (s.lastError || 'Not connected yet')) : 'Disabled';
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = s.name;
    const tg = document.createElement('span'); tg.className = 'tg';
    tg.textContent = s.builtin
      ? (s.id === 'canvas' ? 'built-in · one scratch document per chat'
        : s.id === 'alarm' ? 'built-in · monitors a tool, alerts a chat'
        : 'built-in')
      : (s.transport === 'http' ? s.url : [s.command, ...(s.args || [])].join(' '));
    if (s.lastError) { el.title = s.lastError; el.classList.add('bad'); }
    const tools = document.createElement('button'); tools.className = 'ghost'; tools.textContent = 'tools'; tools.style.padding = '4px 10px';
    tools.onclick = async () => {
      if (s.builtin) {
        // browser-resident pseudo-server: the canvas tools answer out of this
        // chat's record, the alarm tools out of localStorage — nothing to ask the host
        const defs = s.id === 'canvas' ? canvasToolDefs().map((t) => `canvas__${t.name}`) : alarmToolDefs().map((t) => t.name);
        toast(`${s.name}: ${defs.join(', ')}`);
        return;
      }
      const r = await fetch(`/api/mcp/${s.id}/tools`).then((x) => x.json()).catch((e) => ({ error: { message: e.message } }));
      if (r.tools) toast(`${s.name}: ${r.tools.map((t) => t.name).join(', ') || 'no tools'}`);
      else notify(r.error?.message || 'failed', 'err', { id: 'mcp-' + s.id, title: `MCP "${s.name}" is not connected` });
    };
    el.append(dot, nm, tg);
    if (on) el.append(tools);
    if (s.client) {
      // browser-resident pseudo-server: nothing to reconnect, remove or toggle;
      // the canvas tools belong to the canvas pane, the alarm tools to the Alarms tab
      tg.textContent = s.id === 'canvas' ? 'built-in · runs in this browser (canvas pane)' : 'built-in · runs in this browser (Alarms tab)';
      dot.className = 'dot on';
      dot.title = 'Runs in this browser';
    } else if (!s.builtin) {
      const rc = document.createElement('button'); rc.className = 'ghost'; rc.textContent = 'reconnect'; rc.style.padding = '4px 10px';
      rc.onclick = async () => {
        const r = await fetch(`/api/mcp/${s.id}/reconnect`, { method: 'POST' }).then((x) => x.json()).catch(() => ({}));
        if (r.ok) { dismiss('mcp-' + s.id); toast(`Reconnected ${s.name}.`); }
        else notify(r.error?.message || 'failed', 'err', { id: 'mcp-' + s.id, title: `MCP "${s.name}" is not connected` });
        await loadMcp();
      };
      if (on) el.append(rc);
      const ed = document.createElement('button'); ed.className = 'ghost'; ed.textContent = 'edit'; ed.style.padding = '4px 10px';
      ed.title = 'Edit this server';
      ed.onclick = () => mcpEditServer(s);
      el.append(ed);
      const rm = document.createElement('button'); rm.className = 'ghost'; rm.textContent = 'remove'; rm.style.padding = '4px 10px';
      rm.onclick = async () => {
        await fetch('/api/mcp/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: s.id }) });
        await loadMcp();
      };
      el.append(rm);
    } else if (on) {
      dot.className = 'dot on';
      dot.title = 'Built-in';
      tg.textContent = 'built-in · server';
    }
    // enable/disable switch — disabled servers never connect and send no tools
    const sw = document.createElement('label');
    sw.className = 'switch';
    sw.title = on ? 'Enabled — click to disable' : 'Disabled — click to enable';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = on;
    cb.onchange = async () => {
      if (s.client) return; // the alarm pseudo-server has no server-side state to toggle
      const r = await fetch(`/api/mcp/${s.id}/toggle`, { method: 'POST' }).then((x) => x.json()).catch((e) => ({ error: { message: e.message } }));
      if (!r.ok) notify(r.error?.message || 'Could not toggle the server.', 'err', { id: 'mcp-' + s.id, title: `MCP "${s.name}"` });
      await loadMcp();
    };
    sw.append(cb, document.createElement('i'));
    el.append(sw);
    box.appendChild(el);
  }
}

/* The add form doubles as the editor: editingMcpId is the server whose save
   writes back over an existing entry (null = adding a new one). The stored access
   key never leaves the server, so a blank key on save keeps what is already set. */
let editingMcpId = null;

function showMcpFields() {
  const http = $('mcpKind').value === 'http';
  for (const el of document.querySelectorAll('.mcp-stdio')) el.classList.toggle('hidden', http);
  for (const el of document.querySelectorAll('.mcp-http')) el.classList.toggle('hidden', !http);
}

$('mcpKind').onchange = showMcpFields;

function mcpFormLabel(name) {
  $('mcpAddBtn').textContent = name ? 'Save & re-connect' : 'Add & connect';
  $('mcpAddTitle').textContent = name ? `Editing “${name}”` : 'New server';
}

function openMcpEditor() {
  $('mcpStatus').className = 'status';
  $('mcpStatus').textContent = '';
  $('mcpEdit').classList.remove('hidden');
}

function closeMcpEditor() {
  mcpAddMode();
  $('mcpEdit').classList.add('hidden');
}

function mcpAddMode() {
  editingMcpId = null;
  for (const row of document.querySelectorAll('.mcp-item.editing')) row.classList.remove('editing');
  for (const id of ['mcpName', 'mcpCmd', 'mcpArgs', 'mcpUrl', 'mcpAccess', 'mcpHeaders', 'mcpEnv', 'mcpTimeoutPer']) $(id).value = '';
  $('mcpKind').value = 'stdio';
  $('mcpAccess').placeholder = '';
  showMcpFields();
  mcpFormLabel('');
}

function mcpEditServer(s) {
  editingMcpId = s.id;
  // mark the row without re-rendering the list under the click that got us here
  for (const row of document.querySelectorAll('.mcp-item')) row.classList.toggle('editing', row.dataset.id === s.id);
  openMcpEditor();
  $('mcpName').value = s.name || '';
  $('mcpKind').value = s.transport === 'http' ? 'http' : 'stdio';
  $('mcpCmd').value = s.command || '';
  $('mcpArgs').value = (s.args || []).join(' ');
  $('mcpUrl').value = s.url || '';
  $('mcpAccess').value = '';
  $('mcpAccess').placeholder = s.hasApiKey ? '•••••• (leave blank to keep)' : '';
  $('mcpHeaders').value = Object.entries(s.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
  $('mcpTimeoutPer').value = s.timeoutMs ? String(Math.round(s.timeoutMs / 1000)) : '';
  $('mcpEnv').value = Object.entries(s.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  showMcpFields();
  mcpFormLabel(s.name);
  $('mcpName').focus();
}

$('mcpNew').onclick = () => { mcpAddMode(); openMcpEditor(); $('mcpName').focus(); };

$('mcpCancelBtn').onclick = closeMcpEditor;

$('mcpAddBtn').onclick = async () => {
  const st = $('mcpStatus');
  const editing = editingMcpId !== null;
  st.className = 'status'; st.textContent = editing ? 'Saving…' : 'Connecting…';
  const env = {};
  for (const line of $('mcpEnv').value.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const http = $('mcpKind').value === 'http';
  const headers = {};
  for (const line of $('mcpHeaders').value.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const cfg = {
    name: $('mcpName').value.trim() || 'mcp',
    // only the fields the chosen transport actually uses, so a value typed (or
    // prefilled) for the other one can't silently win
    command: http ? '' : $('mcpCmd').value.trim(),
    args: http ? [] : $('mcpArgs').value.trim().split(/\s+/).filter(Boolean),
    env,
    url: http ? $('mcpUrl').value.trim() : '',
    headers: http && Object.keys(headers).length ? headers : undefined,
    apiKey: $('mcpAccess').value.trim(),
    timeoutMs: Math.round((Number($('mcpTimeoutPer').value) || Number(settings.mcpTimeout) || 0) * 1000) || undefined,
  };
  const body = editing ? { ...cfg, id: editingMcpId } : cfg;
  const r = await fetch(editing ? '/api/mcp/update' : '/api/mcp/add', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json()).catch((e) => ({ error: { message: e.message } }));
  if (r.error) { st.className = 'status err'; st.textContent = r.error.message; return; }
  toast(editing ? `Saved “${body.name}”.` : `Added “${body.name}”.`);
  closeMcpEditor();
  await loadMcp();
  await loadMcpList();
};

export { activeTools, waitForMcp, attachCanvasShot, callTool, closeMcpEditor, consoleCaptureBootstrap, flattenMcpResult, foreignSvg, liveCaptureBootstrap, loadMcp, loadMcpList, mcpAddMode, mcpServers, mcpTools, nsName, rasterFromSvg, rasterizeCanvas, rasterSurface, renderMcpList, snapshotBootstrap };
