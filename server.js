/*
 * AIUI — tiny dev server (Node >= 18)
 *
 *   node server.js            -> http://localhost:8007
 *
 * Serves the static UI and provides two things the browser cannot do itself:
 *   1. /proxy/<provider-base-url>/...  same-origin passthrough (kills CORS + hides keys)
 *   2. /api/mcp/*                      hosts MCP servers (stdio or streamable HTTP)
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createWorkspace, fail, validId } = require('./server-workspace');
const { createMedia } = require('./server-media');
const { createCanvas } = require('./server-canvas');
const { storedPrompt } = require('./server-prompt');
const { promptTools } = require('./server-prompt-tools');
const { compactEarlier, updateContextSummary } = require('./server-chat-history');
const { createAlarms } = require('./server-alarms');
const { liveChat } = require('./server-live-chat');
const { createServerTurns } = require('./server-turn');
const { attachLiveSocket } = require('./server-live-socket');

const ROOT = __dirname;
const HOST = process.env.AIUI_LEGACY_LOCAL === '1' ? '127.0.0.1' : process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 8007);
/* Everything the server writes lives here. The AIUI_* overrides let a test run
   point at a throwaway directory — never mutate the real providers.json,
   mcp.json or a canvas document just because a smoke test ran. */
const DATA_DIR = process.env.AIUI_DATA ? path.resolve(process.env.AIUI_DATA) : path.join(ROOT, 'data');
const MCP_FILE = process.env.AIUI_MCP ? path.resolve(process.env.AIUI_MCP) : path.join(ROOT, 'mcp.json');
const PROVIDERS_FILE = process.env.AIUI_PROVIDERS ? path.resolve(process.env.AIUI_PROVIDERS) : path.join(ROOT, 'providers.json');
const PROTOCOL = '2025-06-18';
const owner = createWorkspace(DATA_DIR);
const guestData = path.join(DATA_DIR, 'guest');
const guestAccountFile = path.join(DATA_DIR, 'guest-account.json');
const guestBaseUrl = new URL('http://localhost:8112/v1');

function loadGuest() {
  if (owner.local || !fs.existsSync(guestAccountFile)) return null;
  const { password } = JSON.parse(fs.readFileSync(guestAccountFile, 'utf8'));
  if (typeof password !== 'string' || !password || password.length > 4096 || owner.username === 'guest') {
    throw new Error('Invalid guest account configuration');
  }
  return createWorkspace(guestData, { username: 'guest', password });
}

function requireGuestProvider(target) {
  const allowed = ['/v1/models', '/v1/chat/completions', '/v1/chat/completions/input_tokens'];
  if (target.origin !== guestBaseUrl.origin || target.username || target.password || !allowed.includes(target.pathname)) {
    throw fail(403, 'Guest can only use the Local8112 provider');
  }
}

/* ------------------------------- helpers ------------------------------- */

/* Windows stdio MCP servers run under cmd.exe, where child.kill() would only
   take out the shell and leave the real server orphaned — so kill the tree. */
function killMcpChild(child) {
  try {
    if (process.platform === 'win32' && typeof child.pid === 'number') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else child.kill();
  } catch { /* already gone */ }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        reject(fail(413, 'Request body too large'));
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readJson(req, maxBytes = 70 * 1024 * 1024) {
  const raw = await readBody(req, maxBytes);
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw fail(400, 'Invalid JSON payload'); }
}

function createApplication(workspace, dataDir, restricted = false) {
  const liveChats = liveChat(workspace, () => publishLiveChats());
  const media = createMedia(dataDir, workspace.store);
  const canvasApi = createCanvas(workspace, media);
  const alarmsApi = createAlarms(workspace, callAlarmTool, () => providerStore, restricted);

  const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8',
  };

  /* --------------------------- provider passthrough --------------------------- */

  /* ------------------- background runs (keep generating while the phone is away) -------------------
     Locking a phone or switching apps kills the page's socket, which used to kill
     the provider request with it — the answer just stopped until the user came
     back and poked the page. A streaming request may instead carry an x-aiui-run
     id: the proxy then tees the provider stream into a replay buffer, so the
     generation finishes server-side with nobody listening, and the page catches
     up over GET /api/resume/<id> when it wakes. Buffers are memory-bounded and
     swept; the client deletes its run as soon as the turn is saved. */
  const RUN_MAX_BYTES = 12 << 20; // past this the run is dropped rather than eating memory
  const RUN_TTL_MS = 15 * 60 * 1000; // outlives any generation; normally the client deletes first
  const RUN_ID_OK = /^[A-Za-z0-9]{6,40}$/;
  const runs = new Map(); // id -> { id, up, parts, bytes, done, clientGone, big, at }
  // Stop can arrive while /api/generate is still building the saved prompt.
  const stoppedRuns = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [id, r] of runs) if (now - r.at > RUN_TTL_MS) {
      r.up?.destroy();
      runs.delete(id);
      if (r.live) liveChats.forget(r.live);
    }
    for (const live of liveChats.active.values()) {
      if (live.ended && now - live.ended > RUN_TTL_MS) liveChats.forget(live);
    }
    for (const [id, at] of stoppedRuns) if (now - at > RUN_TTL_MS) stoppedRuns.delete(id);
  }, 60 * 1000).unref();

  /* Picks the x-aiui-run header up off a proxy request; anything without a sane
     id streams exactly as before. */
  function startRun(id, clientGone) {
    const old = runs.get(id);
    if (old) old.up?.destroy(); // the id arriving twice means the first attempt is dead weight
    const run = { id, up: null, parts: [], bytes: 0, done: false, clientGone, big: false, at: Date.now() };
    runs.set(id, run);
    return run;
  }

  /* GET  /api/resume/<id>?from=N  -> { text, bytes, done } — everything the
     provider sent from byte N on, and whether it has finished. `gone: true` when
     there is nothing to resume (unknown id, swept, oversized, server restart).
     POST /api/resume/<id>/stop    -> kill the generation (the Stop button).
     DELETE /api/resume/<id>       -> drop the buffer (the turn was saved). */
  async function handleResume(req, res, url) {
    const id = decodeURIComponent(url.pathname.split('/')[3] || '');
    const run = RUN_ID_OK.test(id) ? runs.get(id) : null;
    if (req.method === 'POST' && url.pathname.endsWith('/detach')) {
      const live = run?.live || [...liveChats.active.values()].find((item) => item.id === id);
      if (live) {
        live.detached = true;
        live.disconnected = true;
        clearTimeout(live.timer);
        live.timer = null;
        liveChats.settle(live);
      }
      return sendJson(res, 200, { detached: !!live });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/stop')) {
      if (RUN_ID_OK.test(id)) stoppedRuns.set(id, Date.now());
      const live = [...liveChats.active.values()].find((item) => item.id === id);
      if (live?.managed) live.controller.abort();
      else if (live && url.searchParams.get('save') === '1') {
        // The browser may have dropped the completed stream buffer before
        // getting disconnected during its tool phase.
        live.detached = true;
        live.disconnected = true;
        live.complete = false;
        live.ended = Date.now();
        await liveChats.save(live);
      } else if (live) liveChats.forget(live);
      if (run) {
        run.up?.destroy();
        runs.delete(id);
      }
      return sendJson(res, 200, { stopped: !!run || !!live });
    }
    if (req.method === 'DELETE') {
      if (run) {
        if (run.live) {
          run.live.acknowledged = true;
          clearTimeout(run.live.timer);
        }
        run.up?.destroy();
        runs.delete(id);
      }
      return sendJson(res, 200, { deleted: !!run });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: { message: 'method not allowed' } });
    if (stoppedRuns.has(id)) return sendJson(res, 200, { stopped: true });
    if (!run || run.big) return sendJson(res, 200, { gone: true });
    if (run.live?.timer && !run.live.detached) {
      clearTimeout(run.live.timer);
      run.live.timer = null;
      liveChats.settle(run.live);
    }
    run.at = Date.now();
    const all = Buffer.concat(run.parts);
    let from = Math.floor(Number(url.searchParams.get('from')) || 0);
    if (!Number.isFinite(from) || from < 0) from = 0;
    if (from > all.length) from = all.length;
    // The page counts bytes as its reader delivered them; those boundaries can
    // cut a multi-byte UTF-8 character. Step back to a codepoint edge — at most
    // 3 bytes, always inside the one partial SSE line the page never parsed, so
    // replaying them cannot duplicate anything.
    while (from > 0 && from < all.length && (all[from] & 0xC0) === 0x80) from--;
    const text = all.slice(from).toString('utf8');
    sendJson(res, 200, { text, next: from + Buffer.byteLength(text), bytes: all.length, done: run.done });
  }

  async function handleProxy(req, res, url, payload, authorization, chatRound) {
    let rest = url.pathname.replace(/^\/proxy\//, '');
    const scheme = rest.startsWith('http/') ? 'http' : 'https';
    if (scheme === 'http') rest = rest.slice('http/'.length);
    let target;
    try { target = new URL(`${scheme}://${rest}${url.search}`); }
    catch { return sendJson(res, 502, { error: { message: `bad proxy target: ${scheme}://${rest}` } }); }

    if (restricted) {
      requireGuestProvider(target);
      const method = target.pathname === '/v1/models' ? 'GET' : 'POST';
      if (req.method !== method) throw fail(405, 'Method not allowed for this provider endpoint');
      const key = guestProvider.apiKey;
      authorization = key ? (/^bearer /i.test(key) ? key : 'Bearer ' + key) : '';
    }

    // The request body is streamed through to the upstream chunk by chunk, never
    // buffered: a chat holding tens of MB of inline media pushed the 64 MB
    // readBody cap, and its mid-POST socket kill surfaced to the browser as
    // ERR_CONNECTION_RESET — no status the client could read, so the retry loop
    // just resent the whole body. The backend answers oversized bodies with a
    // proper 413 (256 MiB, STRATA_MAX_BODY_MIB); piping keeps us at that limit
    // with no second cap of our own, and backpressure rides on pipe().
    const noBody = req.method === 'GET' || req.method === 'HEAD';

    // A raw node:http(s) request, not fetch(): undici caps any request at 300 s
    // of silence (headers or body chunks), which cuts a slow prefill or a quiet
    // reasoning stream mid-generation. Plain sockets have no such limit, so the
    // pipe below runs exactly as long as the provider keeps the connection open.
    // The only teardown is the browser hanging up below.
    const id = String(req.headers['x-aiui-run'] || '');
    if (stoppedRuns.has(id)) return sendJson(res, 409, { error: { message: 'Generation stopped' } });
    const run = RUN_ID_OK.test(id) ? startRun(id, res.destroyed) : null;
    if (run && chatRound) {
      run.live = liveChats.start(chatRound.chatId, chatRound.head, id, chatRound);
      if (run.live) run.live.disconnected = run.clientGone;
    }
    const endRun = () => {
      if (!run) return;
      run.done = true;
      if (!run.live || run.live.ended) return;
      run.live.ended = Date.now();
      liveChats.settle(run.live);
    };
    if (!run && res.destroyed) return;
    const headers = {};
    for (const k of ['authorization', 'content-type', 'accept']) if (req.headers[k]) headers[k] = req.headers[k];
    if (authorization !== undefined) {
      delete headers.authorization;
      if (authorization) headers.authorization = authorization;
    }
    headers.host = target.host;
    const up = (scheme === 'http' ? http : https).request(target, { method: req.method, headers }, (urs) => {
      if (!run) {
        if (urs.headers['mcp-session-id']) res.setHeader('mcp-session-id', urs.headers['mcp-session-id']);
        res.writeHead(urs.statusCode || 502, { 'content-type': urs.headers['content-type'] || 'application/json' });
        urs.pipe(res); // backpressure propagates through the pipe
        // A provider that dies mid-stream (restart, sleep, crash) closes its socket
        // without finishing the chunked body. Piping what arrived would leave the
        // browser waiting on a response that looks alive — destroy the client side
        // the moment the upstream ends prematurely, so the fetch rejects and the
        // client's dropped-connection retry can fire.
        urs.on('aborted', () => res.destroy());
        urs.on('error', () => { if (!res.writableEnded) res.destroy(); });
        urs.on('close', () => { if (!urs.complete && !res.writableEnded) res.destroy(); });
        return;
      }
      // A resumable run: tee every chunk into the replay buffer and write through
      // to whoever is still listening, but never stop consuming the provider —
      // the listener going away (phone locked) is the situation this exists for.
      if (!run.clientGone) res.writeHead(urs.statusCode || 502, { 'content-type': urs.headers['content-type'] || 'application/json' });
      res.on('error', () => {}); // writes racing a just-torn socket must not crash the server
      res.once('close', () => urs.resume()); // release downstream backpressure if the listener leaves
      urs.on('data', (buf) => {
        run.at = Date.now();
        if (!run.big) {
          run.parts.push(buf);
          run.bytes += buf.length;
          if (run.bytes > RUN_MAX_BYTES) { run.big = true; run.parts = []; } // stop buffering, keep streaming through
        }
        if (run.live && !run.big && urs.statusCode >= 200 && urs.statusCode < 300) liveChats.data(run.live, buf);
        if (run.clientGone) return;
        if (res.write(buf)) return;
        urs.pause(); // backpressure, same as pipe() gives
        res.once('drain', () => urs.resume());
      });
      const finish = () => {
        if (run.live && !run.big && urs.statusCode >= 200 && urs.statusCode < 300
          && !/text\/event-stream/i.test(urs.headers['content-type'] || '')) {
          liveChats.finishJson(run.live, Buffer.concat(run.parts));
        }
        endRun();
        if (!run.clientGone && !res.writableEnded) res.end();
      };
      urs.on('end', finish);
      // Provider died mid-stream: the buffer ends without [DONE], and the page's
      // own dropped-connection retry takes over once it has caught up.
      urs.on('aborted', () => { endRun(); if (!run.clientGone) res.destroy(); });
      urs.on('error', () => { endRun(); if (!run.clientGone && !res.writableEnded) res.destroy(); });
      urs.on('close', endRun);
    });
    if (run) run.up = up;
    up.on('error', (err) => {
      if (run) { endRun(); if (run.clientGone) return; }
      if (res.writableEnded) return;
      if (!res.headersSent) sendJson(res, 502, { error: { message: `Request to ${target.href} failed: ${err.message}` } });
      else res.destroy();
    });
    // The browser hanging up is a teardown order for a plain request (Stop
    // button, page reload) — but for a run it only means "nobody is watching":
    // the provider request keeps going into the replay buffer, and the page
    // catches up when it comes back. Note this must watch the *response*:
    // IncomingMessage emits 'close' as soon as the request body is consumed,
    // which is normal.
    res.on('close', () => {
      if (!run) { up.destroy(); return; }
      run.clientGone = true;
      if (run.live && !res.writableFinished) {
        run.live.disconnected = true;
        liveChats.settle(run.live);
      }
    });
    if (noBody) up.end();
    else if (payload != null) up.end(payload);
    else req.pipe(up); // backpressure: the browser's upload paces the upstream socket
  }

  /* ---------------------------------- MCP ---------------------------------- */

  const discoveredTools = new WeakMap();
  const servers = new Map(); // id -> { id, name, transport, command, args, env, url, headers, timeoutMs, conn }
  /* Per-request cap for MCP calls. A tool that legitimately runs long (big build,
     slow crawl) must not be killed at an arbitrary default — but a hung server
     must not hang the UI forever either. Override per server in the add form,
     or globally with AIUI_MCP_TIMEOUT (milliseconds). */
  const MCP_TIMEOUT_MS = Math.max(1000, Number(process.env.AIUI_MCP_TIMEOUT) || 300000);
  const mcpTimeout = (cfg) => Math.max(1000, Number(cfg?.timeoutMs) || MCP_TIMEOUT_MS);
  const timeoutError = (method, ms) => {
    const e = new Error(`MCP request "${method}" timed out after ${Math.round(ms / 1000)}s`);
    e.isTimeout = true;
    return e;
  };

  /* The alarm tools (alarm__*) live in the browser, next to the chats an alarm can
     answer into, so a fired alarm can reach a chat this browser owns. The entry is
     registered only to hold the name: it is never listed, and no MCP server may be
     called "alarm" (its tools would collide with the built-in ones). */
  const ALARM_RESERVED = 'alarm';
  const CANVAS_RESERVED = 'canvas';
  const RESERVED_NAMES = [ALARM_RESERVED, CANVAS_RESERVED];
  const reservedName = (v) => RESERVED_NAMES.includes(String(v || '').replace(/[^\w-]/g, '_'));

  function loadMcpConfig() {
    servers.set('alarm', { id: 'alarm', name: 'alarm', transport: 'builtin', conn: 'builtin', enabled: false }); // reserved name, not offered
    try {
      for (const cfg of JSON.parse(fs.readFileSync(MCP_FILE, 'utf8'))) {
        if (!cfg || !cfg.id) continue;
        if (servers.has(cfg.id) && servers.get(cfg.id).transport === 'builtin') { servers.get(cfg.id).enabled = cfg.enabled !== false; continue; }
        if (!servers.has(cfg.id)) servers.set(cfg.id, { enabled: true, ...cfg, conn: null });
      }
    } catch { /* no config yet */ }
  }

  function saveMcpConfig() {
    const list = [...servers.values()].map((s) => {
      const { conn, lastError, ...cfg } = s;
      if (cfg.transport === 'builtin') return { id: cfg.id, enabled: cfg.enabled !== false }; // only the toggle is worth keeping
      return cfg;
    });
    fs.writeFileSync(MCP_FILE, JSON.stringify(list, null, 2));
  }

  function nextId() { return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  /* Terminal-safe text. A stdio MCP server's stderr is piped straight into whatever
     terminal runs this server, and real servers are full of ANSI: colors, spinners,
     progress bars and OSC title sequences (ESC ]0;…BEL) that rename the terminal tab
     mid-session. Only the message is wanted here, so the escapes are dropped. */
  const plain = (v) => String(v)
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')            // OSC … BEL/ST (window title, hyperlinks)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')                  // CSI (colors, cursor moves)
    .replace(/\x1b[@-Z\\-_]/g, '')                            // remaining two-char escapes
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')         // stray control chars, keeps tab/newline
    .trimEnd();
  const mcpLog = (cfg, msg) => console.log(`[mcp:${plain(cfg.name)}] ${plain(msg)}`);

  /* HTTP-only extra request headers. Values come back through publicServer (like
     env, they are ordinary config the editor must round-trip) — hide a token in the
     access-key field instead if it must not be shown. Returns null when invalid. */
  function cleanHeaders(v) {
    if (v == null || v === '') return {};
    if (Array.isArray(v) || typeof v !== 'object') return null;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      const name = String(k).trim();
      if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(String(val))) return null;
      out[name] = String(val);
    }
    return out;
  }

  function connect(conn) {
    return conn.transport === 'http' ? httpConnect(conn) : stdioConnect(conn);
  }

  async function handshake(conn, send) {
    const init = await send('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'aiui-webui', version: '1.0' },
    });
    await send('notifications/initialized', undefined, true);
    return init;
  }

  /* stdio: newline-delimited JSON-RPC over the child process */

  /* On Windows, commands like npx are .cmd shims that child_process.spawn cannot
     launch directly (ENOENT), so stdio servers there run through cmd.exe with
     each argument quoted so values containing spaces survive the shell. */
  function spawnMcpProcess(cfg) {
    const args = (cfg.args || []).map(String);
    const env = { ...process.env };
    delete env.AIUI_PASSWORD;
    Object.assign(env, cfg.env || {});
    if (process.platform !== 'win32' || /\.exe$/i.test(cfg.command)) return spawn(String(cfg.command), args, { env, windowsHide: true });
    const quote = (a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
    return spawn([String(cfg.command), ...args].map(quote).join(' '), { env, shell: true, windowsHide: true });
  }

  function stdioConnect(cfg) {
    return new Promise((resolve, reject) => {
      const child = spawnMcpProcess(cfg);
      const conn = { kind: 'stdio', child, nextId: 1, pending: new Map(), buffer: '', sessionId: null };

      child.stdout.on('data', (d) => {
        conn.buffer += d.toString();
        let i;
        while ((i = conn.buffer.indexOf('\n')) >= 0) {
          const line = conn.buffer.slice(0, i).trim();
          conn.buffer = conn.buffer.slice(i + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === undefined) continue; // notifications from the server
          const p = conn.pending.get(msg.id);
          if (!p) continue;
          conn.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'MCP error'));
          else p.resolve(msg.result);
        }
      });
      // one prefixed log line per stderr line: a chunk with newlines inside would
      // otherwise print unprefixed (and forge-looking) lines
      child.stderr.on('data', (d) => { for (const line of plain(d).split('\n')) if (line.trim()) mcpLog(cfg, line); });
      child.on('error', (err) => { // e.g. command not found; without this the 'error' event crashes the server
        for (const p of conn.pending.values()) p.reject(err);
        conn.pending.clear();
        if (servers.get(cfg.id)?.conn === conn) servers.get(cfg.id).conn = null;
        mcpLog(cfg, `spawn error: ${err.message}`);
        reject(err); // no-op if the handshake already resolved
      });
      child.on('exit', (code) => {
        for (const p of conn.pending.values()) p.reject(new Error(`MCP server "${cfg.name}" exited (code ${code})`));
        conn.pending.clear();
        if (servers.get(cfg.id)?.conn === conn) servers.get(cfg.id).conn = null;
        mcpLog(cfg, `exited (code ${code})`);
      });

      const send = (method, params, notification) => new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.killed) return reject(new Error('MCP server process is not running'));
        const msg = { jsonrpc: '2.0', method };
        if (params !== undefined) msg.params = params;
        if (notification) {
          try { child.stdin.write(JSON.stringify(msg) + '\n'); resolve({}); }
          catch (err) { reject(err); }
          return;
        }
        const id = conn.nextId++;
        msg.id = id;
        const ms = mcpTimeout(cfg);
        const timer = setTimeout(() => {
          conn.pending.delete(id);
          reject(timeoutError(method, ms));
        }, ms);
        conn.pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        try { child.stdin.write(JSON.stringify(msg) + '\n'); }
        catch (err) { conn.pending.delete(id); clearTimeout(timer); reject(err); }
      });

      handshake(conn, send).then(() => resolve(conn), reject);
    });
  }

  /* streamable HTTP: one JSON-RPC POST per request, SSE or JSON replies */
  async function httpSend(cfg, conn, method, params, notification, signal) {
    signal?.throwIfAborted();
    const body = { jsonrpc: '2.0', method };
    if (params !== undefined) body.params = params;
    if (!notification) body.id = conn.nextId++;

    /* user headers come first, but the ones the protocol itself needs stay ours
       (checked case-insensitively, so a hand-typed Content-Type can't collide) */
    const reserved = /^(content-type|accept|mcp-protocol-version|mcp-session-id)$/i;
    const own = {};
    for (const [k, v] of Object.entries(cfg.headers || {})) if (!reserved.test(k)) own[k] = v;
    const headers = {
      ...own,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': conn.protocolVersion || PROTOCOL,
    };
    if (conn.sessionId) headers['mcp-session-id'] = conn.sessionId;
    if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;

    let r;
    const cancel = () => {
      if (!notification && body.id != null) void httpSend(cfg, conn, 'notifications/cancelled', { requestId: body.id, reason: 'Stopped by user' }, true).catch(() => {});
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      // total-duration cap for one JSON-RPC round trip — a hung remote MCP server
      // must fail eventually instead of holding the tool call forever
      const ms = mcpTimeout(cfg);
      r = await fetch(cfg.url, { method: 'POST', headers, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms) });
      const sid = r.headers.get('mcp-session-id');
      if (sid) conn.sessionId = sid;
      const text = await r.text();
      if (!r.ok) throw new Error(`MCP HTTP ${r.status}: ${text.slice(0, 300)}`);
      if (notification) return {};

      let payload = text.trim();
      if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
        const frames = [];
        for (const block of payload.split(/\r?\n\s*\n/)) {
          const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
          if (data) frames.push(data);
        }
        if (!frames.length) throw new Error(`MCP server "${cfg.name}" sent an empty SSE response`);
        payload = frames.find((f) => { try { return JSON.parse(f).id === body.id; } catch { return false; } }) || frames[frames.length - 1];
      }
      if (!payload) return {};
      const msg = JSON.parse(payload);
      if (msg.error) throw new Error(msg.error.message || 'MCP error');
      return msg.result;
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (err.name === 'TimeoutError' || err.name === 'AbortError') throw timeoutError(method, mcpTimeout(cfg));
      if (!r) throw new Error(`Cannot reach MCP server at ${cfg.url}: ${err.cause?.code || err.message}`);
      throw err;
    } finally { signal?.removeEventListener('abort', cancel); }
  }

  async function httpConnect(cfg) {
    const conn = { kind: 'http', nextId: 1, sessionId: null, protocolVersion: PROTOCOL };
    const init = await handshake(cfg, (m, p, n) => httpSend(cfg, conn, m, p, n));
    // Use whatever the server negotiated for the rest of the session.
    if (init?.protocolVersion) conn.protocolVersion = init.protocolVersion;
    return conn;
  }

  async function getConn(cfg) {
    if (!cfg.conn) {
      try {
        cfg.conn = await connect(cfg);
        cfg.lastError = null;
        mcpLog(cfg, `connected (${cfg.transport})`);
      } catch (err) {
        cfg.lastError = err.message;
        mcpLog(cfg, `connect failed: ${err.message}`);
        throw err;
      }
    }
    return cfg.conn;
  }

  async function handleMcp(req, res, url) {
    const parts = url.pathname.replace(/^\/api\/mcp\/?/, '').split('/').filter(Boolean);

    // GET /api/mcp | POST /api/mcp/add | POST /api/mcp/remove
    if (!parts.length) {
      if (req.method === 'GET') return sendJson(res, 200, { servers: [...servers.values()].filter((s) => !RESERVED_NAMES.includes(s.id)).map(publicServer) });
      return sendJson(res, 404, { error: { message: 'Unknown MCP route' } });
    }

    if (parts[0] === 'add' && req.method === 'POST') {
      const cfg = await readJson(req);
      if (!cfg.name) return sendJson(res, 400, { error: { message: 'name is required' } });
  if (reservedName(cfg.name)) return sendJson(res, 400, { error: { message: `"${cfg.name}" names the browser-side tools (the canvas and the alarms) -- an MCP server cannot take that name` } });
      cfg.id = nextId();
      cfg.transport = cfg.url ? 'http' : 'stdio';
      if (cfg.transport === 'stdio' && !cfg.command) return sendJson(res, 400, { error: { message: 'command is required for a stdio MCP server' } });
      if (cfg.transport === 'http' && !/^https?:\/\//.test(cfg.url)) return sendJson(res, 400, { error: { message: 'url must be http(s)' } });
      const headers = cleanHeaders(cfg.headers);
      if (!headers) return sendJson(res, 400, { error: { message: 'headers must be an object of Name: value' } });
      if (Object.keys(headers).length && cfg.transport === 'http') cfg.headers = headers;
      else delete cfg.headers;
      cfg.args = cfg.args || [];
      cfg.env = cfg.env || {};
      if (cfg.timeoutMs != null) {
        const n = Math.floor(Number(cfg.timeoutMs));
        if (!Number.isFinite(n) || n < 1000 || n > 3600000) return sendJson(res, 400, { error: { message: 'timeoutMs must be 1000–3600000 ms' } });
        cfg.timeoutMs = n;
      } else delete cfg.timeoutMs;
      servers.set(cfg.id, { ...cfg, conn: null });
      saveMcpConfig();
      return sendJson(res, 200, { ok: true, server: publicServer(cfg) });
    }

    if (parts[0] === 'update' && req.method === 'POST') {
      const body = await readJson(req);
      const srv = servers.get(body.id);
      if (!srv) return sendJson(res, 404, { error: { message: 'no such MCP server' } });
      if (srv.transport === 'builtin') return sendJson(res, 400, { error: { message: 'built-in servers cannot be edited' } });
      const name = String(body.name || '').trim();
      const command = String(body.command || '').trim();
      const url = String(body.url || '').trim();
      const transport = url ? 'http' : 'stdio';
      if (!name) return sendJson(res, 400, { error: { message: 'name is required' } });
      if (transport === 'stdio' && !command) return sendJson(res, 400, { error: { message: 'command is required for a stdio MCP server' } });
      if (transport === 'http' && !/^https?:\/\//.test(url)) return sendJson(res, 400, { error: { message: 'url must be http(s)' } });
      if (!Array.isArray(body.args || [])) return sendJson(res, 400, { error: { message: 'args must be a list' } });
      const env = body.env || {};
      if (Array.isArray(env) || typeof env !== 'object') return sendJson(res, 400, { error: { message: 'env must be an object' } });
      const headers = cleanHeaders(body.headers);
      if (!headers) return sendJson(res, 400, { error: { message: 'headers must be an object of Name: value' } });
      let timeoutMs;
      if (body.timeoutMs != null && body.timeoutMs !== '') {
        const n = Math.floor(Number(body.timeoutMs));
        if (!Number.isFinite(n) || n < 1000 || n > 3600000) return sendJson(res, 400, { error: { message: 'timeoutMs must be 1000–3600000 ms' } });
        timeoutMs = n;
      }
      /* Only the fields the editor owns are rewritten, and only those matching the
         chosen transport — so switching stdio↔http can never leave a stale command
         sitting behind a url (or the other way round). The access key never leaves
         the server, so an empty field means "keep what's stored". */
      if (srv.conn?.kind === 'stdio') killMcpChild(srv.conn.child);
      srv.name = name;
      srv.transport = transport;
      if (transport === 'http') {
        srv.url = url; delete srv.command; delete srv.args;
        // empty means "no extra headers" — unlike the key, headers are not secret
        if (Object.keys(headers).length) srv.headers = headers; else delete srv.headers;
      } else { srv.command = command; srv.args = (body.args || []).map(String); delete srv.url; delete srv.headers; }
      srv.env = env;
      if (timeoutMs) srv.timeoutMs = timeoutMs; else delete srv.timeoutMs;
      const apiKey = String(body.apiKey || '') || srv.apiKey;
      if (apiKey) srv.apiKey = apiKey; else delete srv.apiKey;
      srv.conn = null;
      discoveredTools.delete(srv);
      srv.lastError = null;
      saveMcpConfig();
      return sendJson(res, 200, { ok: true, server: publicServer(srv) });
    }

    if (parts[0] === 'remove' && req.method === 'POST') {
      const { id } = await readJson(req);
      const cfg = servers.get(id);
      if (!cfg) return sendJson(res, 404, { error: { message: 'no such MCP server' } });
      if (cfg.transport === 'builtin') return sendJson(res, 400, { error: { message: 'built-in servers cannot be removed' } });
      if (cfg.conn?.kind === 'stdio') killMcpChild(cfg.conn.child);
      servers.delete(id);
      saveMcpConfig();
      return sendJson(res, 200, { ok: true });
    }

    const cfg = servers.get(parts[0]);
    if (!cfg) return sendJson(res, 404, { error: { message: 'no such MCP server' } });

    const action = parts[1] || '';

    // enable/disable works for every server, built-in included
    if (req.method === 'POST' && action === 'toggle') {
      cfg.enabled = cfg.enabled === false;
      if (!cfg.enabled) {
        if (cfg.conn?.kind === 'stdio') killMcpChild(cfg.conn.child);
        cfg.conn = null;
      }
      saveMcpConfig();
      return sendJson(res, 200, { ok: true, enabled: cfg.enabled, server: publicServer(cfg) });
    }
    if (cfg.enabled === false) return sendJson(res, 409, { error: { message: `"${cfg.name}" is disabled` } });

    try {
      if (cfg.transport === 'builtin') {
        // the canvas and the alarm tools are answered in the browser (js/canvas-tools.js,
        // js/alarm-tools.js): there is nothing here to serve for them
        return sendJson(res, 404, { error: { message: `the ${cfg.id} tools run in the browser, not on the server` } });
      }
      if (req.method === 'GET' && action === 'tools') {
        const conn = await getConn(cfg);
        const result = await (conn.kind === 'stdio'
          ? stdioRequest(cfg, conn, 'tools/list', {})
          : httpSend(cfg, conn, 'tools/list', {}));
        const tools = result?.tools || [];
        discoveredTools.set(cfg, tools);
        return sendJson(res, 200, { tools });
      }
      if (req.method === 'POST' && action === 'call') {
        const { name, arguments: args, session } = await readJson(req);
        const controller = new AbortController();
        const disconnect = () => { if (!res.writableFinished) controller.abort(); };
        res.once('close', disconnect);
        try {
          if (res.destroyed) controller.abort();
          const result = await invokeTool(cfg, name, workspace.local ? args : media.expandArgs(args), controller.signal);
          controller.signal.throwIfAborted();
          return sendJson(res, 200, { result: workspace.local ? result : await media.toolResult(result, session, name) });
        } finally { res.removeListener('close', disconnect); }
      }
      if (req.method === 'POST' && action === 'reconnect') {
        if (cfg.conn?.kind === 'stdio') killMcpChild(cfg.conn.child);
        cfg.conn = null;
        discoveredTools.delete(cfg);
        await getConn(cfg);
        return sendJson(res, 200, { ok: true });
      }
      sendJson(res, 404, { error: { message: 'Unknown MCP route' } });
    } catch (err) {
      if (err.name === 'AbortError' && res.destroyed) return;
      /* A timed-out call leaves the connection perfectly usable — the tool may
         even still be running server-side — so resetting it here would orphan a
         live child process for no reason. Only a genuinely broken transport
         (crash, dead session) is worth reconnecting on the next call. */
      if (!err.isTimeout) cfg.conn = null;
      cfg.lastError = err.message;
      sendJson(res, 502, { error: { message: err.message } });
    }
  }

  function stdioRequest(cfg, conn, method, params, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const id = conn.nextId++;
      const ms = mcpTimeout(cfg);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => {
        conn.pending.delete(id); cleanup();
        try { conn.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Stopped by user' } }) + '\n'); } catch {}
        reject(signal.reason);
      };
      const timer = setTimeout(() => { conn.pending.delete(id); cleanup(); reject(timeoutError(method, ms)); }, ms);
      conn.pending.set(id, { resolve: (v) => { cleanup(); resolve(v); }, reject: (e) => { cleanup(); reject(e); } });
      signal?.addEventListener('abort', abort, { once: true });
      try { conn.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }
      catch (err) { conn.pending.delete(id); cleanup(); reject(err); }
    });
  }

  function publicServer(cfg) {
    const on = cfg.enabled !== false;
    return {
      id: cfg.id, name: cfg.name, transport: cfg.transport, builtin: cfg.transport === 'builtin',
      command: cfg.command, args: cfg.args, url: cfg.url, timeoutMs: cfg.timeoutMs || null,
      enabled: on,
      // the editor needs these back; the secret itself stays on the server
      env: cfg.env || {}, headers: cfg.transport === 'http' ? (cfg.headers || {}) : {}, hasApiKey: !!cfg.apiKey,
      connected: on && !!cfg.conn,
      lastError: cfg.lastError || null,
    };
  }

  /* ------------------------------- providers ------------------------------- */
  /* The UI keeps its provider list here (providers.json next to server.js) so it
     survives a browser data wipe and is shared across browsers on the machine. */

  let providerStore = { active: '', providers: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(PROVIDERS_FILE, 'utf8'));
    if (saved && Array.isArray(saved.providers)) providerStore = saved;
  } catch { /* no config yet */ }

  const guestProvider = restricted ? {
    ...(providerStore.providers.find((p) => String(p.baseUrl).replace(/\/+$/, '') === guestBaseUrl.href)
      || { id: 'local8112', name: 'Local8112', preset: 'custom', models: [] }),
    baseUrl: guestBaseUrl.href,
    useProxy: true,
  } : null;
  if (restricted) providerStore = { active: guestProvider.id, providers: [guestProvider] };

  async function getPrompt(source, countTarget, delegated) {
    const prompt = await storedPrompt(workspace, providerStore, source, countTarget, delegated);
    if (restricted) requireGuestProvider(prompt.target);
    return prompt;
  }

  function saveProviders() {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(providerStore, null, 2));
  }

  async function handleProviders(req, res, url) {
    if (url.pathname.replace(/\/$/, '') !== '/api/providers') {
      return sendJson(res, 404, { error: { message: 'Unknown providers route' } });
    }
    if (restricted) {
      if (req.method !== 'GET') throw fail(403, 'Guest provider settings are read-only');
      return sendJson(res, 200, {
        active: guestProvider.id,
        providers: [{ ...guestProvider, apiKey: '' }],
        locked: true,
      });
    }
    if (req.method === 'GET') return sendJson(res, 200, providerStore);
    if (req.method === 'PUT') {
      const body = await readJson(req);
      if (!Array.isArray(body.providers)) return sendJson(res, 400, { error: { message: 'providers must be an array' } });
      if (body.providers.some((p) => !p || typeof p !== 'object' || !p.id)) {
        return sendJson(res, 400, { error: { message: 'every provider needs an id' } });
      }
      providerStore = { active: typeof body.active === 'string' ? body.active : '', providers: body.providers, savedAt: Number(body.savedAt) || Date.now() };
      saveProviders();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 405, { error: { message: 'method not allowed' } });
  }

  async function invokeTool(cfg, name, args, signal) {
    const conn = await getConn(cfg);
    signal?.throwIfAborted();
    const params = { name, arguments: args || {} };
    return conn.kind === 'stdio' ? stdioRequest(cfg, conn, 'tools/call', params, signal) : httpSend(cfg, conn, 'tools/call', params, false, signal);
  }

  async function callAlarmTool(alarm, session) {
    const ref = alarm.tool.replace('/', '__');
    if (ref.startsWith('canvas__')) return canvasApi.tool(session, { name: ref, args: alarm.args });
    const candidates = [...servers.values()].filter((cfg) => !RESERVED_NAMES.includes(cfg.id));
    const cfg = alarm.serverId ? servers.get(alarm.serverId) : candidates
      .filter((server) => ref.startsWith(server.name.replace(/[^\w-]/g, '_') + '__'))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (!cfg) throw fail(404, 'Unknown MCP server for ' + ref);
    if (cfg.enabled === false) throw fail(409, cfg.name + ' is disabled');
    const prefix = cfg.name.replace(/[^\w-]/g, '_') + '__';
    const name = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
    const conn = await getConn(cfg);
    const list = await (conn.kind === 'stdio' ? stdioRequest(cfg, conn, 'tools/list', {}) : httpSend(cfg, conn, 'tools/list', {}));
    const tool = list?.tools?.find((item) => item.name === name || (prefix + String(item.name).replace(/[^\w-]/g, '_')).slice(0, 64) === ref);
    if (!tool) throw fail(404, 'Unknown tool ' + ref);
    const result = await invokeTool(cfg, tool.name, media.expandArgs(alarm.args));
    const output = (result?.content || []).map((part) => part.type === 'text' ? part.text
      : part.resource?.text || '[' + part.type + ']').filter(Boolean).join('\n');
    return { content: output || (result?.structuredContent ? JSON.stringify(result.structuredContent) : ''), isError: !!result?.isError };
  }

  function providerMessages(messages) {
    return messages.map((message) => {
      if (!Array.isArray(message?.content)) return message;
      const content = message.content.map((part) => {
        const id = /^aiui-media:\/\/([\w-]+)$/.exec(part?.image_url?.url || '')?.[1];
        if (part?.type !== 'image_url' || !id) return part;
        const prefs = workspace.store.get('config', 'settings');
        const variant = prefs?.imageStore === 'original' ? 'original' : 'model';
        const data = media.asData(id, variant) || (variant === 'original' ? media.asData(id, 'model') : null);
        if (!data) return { type: 'text', text: '[Stored image unavailable]' };
        return { ...part, image_url: { ...part.image_url, url: data } };
      });
      return { ...message, content };
    });
  }

  const serverTurns = createServerTurns({
    workspace, liveChats, providerMessages, media, providers: () => providerStore,
    getPrompt,
    getTools: (names, configured, all, requireSpeech, delegate) => promptTools(names, servers, discoveredTools, configured, { omitUnavailable: true, all, requireSpeech, delegate }),
    async invoke(spec, call, run, signal) {
      let args;
      try { args = JSON.parse(call.args); }
      catch { return { content: 'Invalid JSON arguments: ' + call.args, isError: true }; }
      if (spec.serverId === 'canvas') {
        return canvasApi.tool(run.chatId, { name: call.name, args, meta: {
          assistantId: run.assistant.id, callId: call.id, turn: run.round,
        } }, signal);
      }
      const cfg = servers.get(spec.serverId);
      if (!cfg || cfg.enabled === false) return { content: 'Tool ' + call.name + ' is unavailable.', isError: true };
      const result = await invokeTool(cfg, spec.mcpName, media.expandArgs(args, run.delegated?.ids), signal);
      signal.throwIfAborted();
      const stored = await media.toolResult(result, run.chatId, spec.mcpName);
      const { flattenMcpResult, serverToolMedia } = await import('./js/mcp-result.mjs');
      const { images, media: refs, lines } = serverToolMedia(stored);
      return { content: flattenMcpResult(stored, lines), isError: !!stored?.isError, images, media: refs, render: stored?.render };
    },
  });

  async function handleWorkspace(req, res, url) {
    const [, group, id, action] = url.pathname.split('/').filter(Boolean);
    const method = req.method;
    const send = (data) => sendJson(res, 200, data);
    const { store, record } = workspace;
    if (id && !validId(id)) throw fail(400, 'Invalid record id');

    if (group === 'settings' && !id) {
      if (method === 'GET') return send(store.get('config', 'settings'));
      if (method === 'PUT') {
        const { providers, active, apiKey, reasoningEffort, sendReasoningEffort, ...prefs } = await readJson(req);
        return send(store.put('config', 'settings', prefs));
      }
    }
    if (group === 'chats') {
      if (!id && method === 'GET') {
        const query = url.searchParams.get('q')?.trim().slice(0, 400).toLowerCase();
        const index = workspace.chatIndex();
        if (!query) return send({ chats: index });
        const matches = (value) => typeof value === 'string' && value.toLowerCase().includes(query);
        return send({ chats: index.filter(({ id }) => {
          const chat = record('chats', id).value;
          return matches(chat?.title) || chat?.messages.some(({ content }) => matches(content));
        }) });
      }
      if (id && !action && method === 'GET') {
        const current = record('chats', id);
        if (!current.value || url.searchParams.get('all') === '1') return send(current);
        const { chatWindowStart } = await import('./js/chat-window.mjs');
        const { messages } = current.value;
        let end = messages.length;
        if (url.searchParams.has('before')) {
          workspace.checkHead(current, url.searchParams.get('head'));
          end = Number(url.searchParams.get('before'));
        }
        const from = url.searchParams.get('from');
        const offset = from != null ? Math.min(Number(from), end) : Number.isInteger(end) && end >= 0 && end <= messages.length ? chatWindowStart(messages, end) : -1;
        if (!Number.isInteger(offset) || !Number.isInteger(end) || offset < 0 || offset > end || end > messages.length) {
          throw fail(400, 'Invalid chat history range');
        }
        return send({ head: current.head, offset,
          value: { ...current.value, messages: messages.slice(offset, end) } });
      }
      if (id && action === 'context-summary' && method === 'POST') return send(await updateContextSummary(workspace, liveChats, id, await readJson(req)));
      if (id && action === 'compact-earlier' && method === 'POST') return send(await compactEarlier(workspace, id, await readJson(req)));
      if (id && !action && method === 'PATCH') {
        const body = await readJson(req);
        const managed = liveChats.active.get(id);
        if (managed?.managed && !body.delta?.deleted && body.delta?.keep != null) {
          throw fail(409, 'The server is still writing this reply');
        }
        const result = workspace.chatDelta(id, body);
        if (body.delta.deleted) {
          const live = liveChats.active.get(id);
          if (live) {
            liveChats.forget(live);
            live.controller?.abort();
            runs.get(live.id)?.up?.destroy();
          }
          media.dropChat(id);
        }
        return send(result);
      }
    }
    if (group === 'live-chats') {
      if (id && action === 'agent' && (method === 'GET' || method === 'POST')) {
        if (method === 'POST' && (await readJson(req)).stop !== true) throw fail(400, 'Expected stop');
        return send(serverTurns.inspect(id, url.searchParams.get('key'), method === 'POST'));
      }
      if (id === 'status' && !action && method === 'GET') {
        const watch = url.searchParams.get('watch');
        return send({ watch: validId(watch) ? watch : '', runs: [...liveChats.active.values()].map((run) =>
          run.chatId === watch ? liveChats.snapshot(run) : { chatId: run.chatId, id: run.id, managed: run.managed }) });
      }
      if (!id && method === 'GET') {
        res.setHeader('Upgrade', 'websocket');
        throw fail(426, 'WebSocket upgrade required');
      }
      if (id && action === 'status' && method === 'GET') return send(serverTurns.status(id, url.searchParams.get('run')));
      if (id && action === 'action' && method === 'POST') return send(serverTurns.action(id, await readJson(req, 1024 * 1024)));
      if (id && action === 'finish' && method === 'POST') {
        const { runId } = await readJson(req);
        const run = liveChats.active.get(id);
        if (run?.id === runId && !run.managed) liveChats.forget(run);
        return send({ ok: true });
      }
    }
    if (group === 'canvas' && id) return send(await canvasApi.route(req, id, action, url, readJson));
    if (group === 'alarms') {
      if (!id && method === 'GET') return send(alarmsApi.list());
      if (!id && method === 'PUT') return send(alarmsApi.auto((await readJson(req)).auto));
      if (id && !action && method === 'PUT') return send(alarmsApi.save(id, await readJson(req)));
      if (id && action === 'run' && method === 'POST') return send(await alarmsApi.run(id, (await readJson(req)).dry === true));
    }
    if (group === 'media') {
      if (!id && method === 'GET') return send(store.ids('media').map((key) => store.get('media', key)).filter(Boolean).sort((a, b) => b.ts - a.ts));
      if (!id && method === 'POST') return send(await media.put(await readJson(req)));
      if (!id && method === 'DELETE') {
        for (const key of store.ids('media')) media.drop(key);
        return send({ ok: true });
      }
      if (id && action === 'meta' && method === 'GET') return send(store.get('media', id));
      if (id && !action && method === 'DELETE') { media.drop(id); return send({ ok: true }); }
      if (id && action === 'data' && method === 'GET') {
        const variant = url.searchParams.get('preview') === '1' ? 'preview' : 'original';
        const dataUrl = media.asData(id, variant);
        return send(dataUrl ? { ...store.get('media', id), dataUrl } : null);
      }
      if (id && ['original', 'preview'].includes(action) && ['GET', 'HEAD'].includes(method)) {
        return media.serve(req, res, id, action);
      }
    }
    if (group === 'generate' && method === 'POST') {
      const { request, source, countTarget, toolNames, estimate, turn } = await readJson(req);
      if (!source || !request || typeof request !== 'object' || Array.isArray(request)) throw fail(400, 'Invalid saved prompt request');
      if (turn) {
        const id = req.headers['x-aiui-run'];
        if (typeof id !== 'string' || !RUN_ID_OK.test(id) || source.delta?.kind !== 'chat' || countTarget || request.stream !== true
          || (toolNames != null && (!Array.isArray(toolNames) || toolNames.some((name) => !validId(name))))) throw fail(400, 'Invalid server turn');
        if (stoppedRuns.has(id)) return send({ id, stopped: true });
        return send(await serverTurns.start(id, { ...turn, source, request, toolNames, stopped: () => stoppedRuns.has(id) }));
      }
      const prompt = await getPrompt(source, countTarget);
      if (prompt.target.username || prompt.target.password) throw fail(400, 'Provider URL must not contain credentials');
      const proxyPath = '/proxy/' + (prompt.target.protocol === 'http:' ? 'http/' : '') + prompt.target.host + prompt.target.pathname;
      const tools = await promptTools(toolNames, servers, discoveredTools, prompt.configuredTools, { requireSpeech: prompt.requireSpeech, delegate: prompt.delegate });
      if (estimate === true) {
        const { estimatePrompt } = await import('./js/prompt-estimate.mjs');
        return send({ tokens: estimatePrompt(prompt.messages, tools) });
      }
      const chatRound = source.delta.kind === 'chat' && request.stream === true && !countTarget ? {
        chatId: source.chatId, head: source.head,
        noReasoning: workspace.store.get('config', 'settings')?.noReasoning,
        defaultReasoningEffort: prompt.defaultReasoningEffort,
        submit: toolNames?.includes('submit_answer'),
        requireSpeech: prompt.requireSpeech,
      } : null;
      return handleProxy(req, res, { pathname: proxyPath, search: prompt.target.search }, JSON.stringify({
        ...prompt.generation, stream: countTarget ? undefined : request.stream, stream_options: request.stream_options,
        messages: providerMessages(prompt.messages), tools,
      }), prompt.authorization, chatRound);
    }
    throw fail(404, 'Unknown API route');
  }


  /* --------------------------------- router --------------------------------- */

  const app = http.createServer(async (req, res) => {
    // A malformed request line kills the URL parser ("GET //" throws), so answer 400
    // rather than letting an uncaught exception take the whole app down.
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('bad request');
    }
    try {
      if (url.pathname.startsWith('/api/auth/')) return await workspace.auth(req, res, url.pathname.slice(10), readJson, sendJson);
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/proxy/')) {
        if (!workspace.authenticated(req)) throw fail(401, 'Sign in required');
      const account = req.headers['x-aiui-account'];
      if (account && account !== (restricted ? 'guest' : 'owner')) throw fail(401, 'The active account changed');
        if (!['GET', 'HEAD'].includes(req.method)) workspace.requireSameOrigin(req);
      }
      if (restricted && url.pathname.startsWith('/api/mcp')) {
        if (url.pathname === '/api/mcp' && req.method === 'GET') return sendJson(res, 200, { servers: [] });
        throw fail(403, 'MCP is unavailable for guest accounts');
      }
      if (['/api/tts', '/api/tts/discover'].includes(url.pathname) && req.method === 'POST') {
        if (restricted) throw fail(403, 'TTS is unavailable for guest accounts');
        const payload = await readJson(req, 160 * 1024);
        if (!payload || typeof payload !== 'object') throw fail(400, 'Invalid TTS request');
        const tts = require('./server-tts');
        if (url.pathname === '/api/tts/discover') return sendJson(res, 200, await tts.discover(payload));
        return await tts.synthesize(res, payload);
      }
      if (!workspace.local && url.pathname.startsWith('/api/')
        && !/^\/api\/(?:resume\/|providers(?:\/|$)|mcp(?:\/|$))/.test(url.pathname)) {
        return await handleWorkspace(req, res, url);
      }
      if (url.pathname.startsWith('/proxy/')) return await handleProxy(req, res, url);
      if (url.pathname.startsWith('/api/resume/')) return await handleResume(req, res, url);
      if (url.pathname.startsWith('/api/providers')) return await handleProviders(req, res, url);
      if (url.pathname.startsWith('/api/mcp')) return await handleMcp(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: { message: 'method not allowed' } });

      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      if (!/^\/(?:index\.html|favicon\.ico|(?:css|js)\/[a-z0-9_-]+\.(?:css|m?js))$/i.test(rel)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      const file = path.join(ROOT, rel);
      if (file !== ROOT && !file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
        res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' });
        res.end(data);
      });
    } catch (err) {
      if (!res.headersSent) {
        if (err.promptStale) res.setHeader('x-aiui-prompt-stale', '1');
        sendJson(res, err.status || 500, { error: { message: err.message } });
      }
      else res.destroy();
    }
  });

  const publishLiveChats = attachLiveSocket(app, workspace, liveChats);
  if (!restricted) loadMcpConfig();
  alarmsApi.start();
  return { app, mcpNames: () => [...servers.values()].map((s) => plain(s.name)) };
}

const guest = loadGuest();
const ownerApp = createApplication(owner, DATA_DIR);
const guestApp = guest && createApplication(guest, guestData, true);
const appFor = (req) => guest?.authenticated(req) ? guestApp.app : ownerApp.app;
const server = http.createServer(async (req, res) => {
  // Both accounts share login rate limits and use the same login form.
  if (guest && req.url?.split('?')[0] === '/api/auth/login') {
    try {
      return await owner.auth(req, res, 'login', readJson, sendJson, guest);
    } catch (err) {
      return sendJson(res, err.status || 500, { error: { message: err.message } });
    }
  }
  appFor(req).emit('request', req, res);
});
server.on('upgrade', (req, socket, head) => appFor(req).emit('upgrade', req, socket, head));
server.on('close', () => {
  ownerApp.app.emit('close');
  guestApp?.app.emit('close');
});

server.listen(PORT, HOST, () => {
  const { port } = server.address();
  console.log(`AIUI WebUI  ->  http://${HOST}:${port}`);
  console.log(`AIUI WebUI  ->  http://localhost:${port}`);
  console.log(`MCP servers ->  ${ownerApp.mcpNames().join(', ') || '(none, add one in Settings)'}`);
  if (owner.generatedPassword) console.log('Sign in as ' + owner.username + ' with password ' + owner.generatedPassword);
});

