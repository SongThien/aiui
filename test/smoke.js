/* Smoke test: static, MCP add/list/tools/call/remove, and /proxy passthrough —
   all of it the server's own surface. The canvas is not part of that: its
   document and its tools live in the browser, and its tests drive a real page.
   It starts its own server on a throwaway data dir, so a test run can never
   rewrite the real providers.json / mcp.json.
   Set SMOKE_BASE to point at an already-running server instead (that server's
   own data is then fair game — not recommended). */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 5173);
const SELF = !process.env.SMOKE_BASE;
const BASE = process.env.SMOKE_BASE || `http://localhost:${PORT}`;
const TMP = SELF && fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-smoke-'));
const MCP_FILE = (SELF && path.join(TMP, 'mcp.json')) || path.join(ROOT, 'mcp.json');
let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const jfetch = async (path, init) => {
  const r = await fetch(BASE + path, init);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};

(async () => {
  // server under test: its own port, its own data dir, its own providers/mcp files
  let srv;
  let log = '';
  if (SELF) {
    srv = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env, PORT,
        AIUI_DATA: TMP,
        AIUI_MCP: path.join(TMP, 'mcp.json'),
        AIUI_PROVIDERS: path.join(TMP, 'providers.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    srv.stdout.on('data', (c) => (log += c));
    srv.stderr.on('data', (c) => (log += c));
    let up = false;
    for (let i = 0; i < 80 && !up; i++) {
      try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not listening yet */ }
      if (up) break;
      if (srv.exitCode != null) { console.log('server died:\n' + log); process.exit(1); }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!up) { console.log('server never came up:\n' + log); srv.kill(); process.exit(1); }
  }

  // echo target for the proxy test
  const echo = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: req.url, body: b })); });
  }).listen(5199);

  const idx = await fetch(BASE + '/');
  ok('GET / serves index.html', idx.ok && (await idx.text()).includes('<title>AIUI'));
  ok('GET /js/main.js served', (await fetch(BASE + '/js/main.js')).ok);
  for (const m of ['tokens', 'base', 'shell', 'thread', 'composer', 'modal', 'canvas', 'notify', 'responsive']) {
    ok(`GET /css/${m}.css served`, (await fetch(BASE + `/css/${m}.css`)).ok);
  }
  ok('path traversal blocked', (await fetch(BASE + '/../../windows/win.ini')).status === 404 || (await fetch(BASE + '/%2e%2e%2f%2e%2e%2fwin.ini')).status === 404);

  const add = await jfetch('/api/mcp/add', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'tester', command: process.execPath, args: ['test/mcp-test-server.js'] }),
  });
  ok('POST /api/mcp/add', add.status === 200 && add.body.server?.id, JSON.stringify(add.body).slice(0, 160));
  const id = add.body.server?.id;

  const list = await jfetch('/api/mcp');
  ok('GET /api/mcp lists servers', Array.isArray(list.body.servers) && list.body.servers.length >= 1);

  const tools = await jfetch(`/api/mcp/${id}/tools`);
  ok('tools/list works', tools.status === 200 && tools.body.tools?.[0]?.name === 'echo_upper', JSON.stringify(tools.body).slice(0, 160));

  const call = await jfetch(`/api/mcp/${id}/call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'echo_upper', arguments: { text: 'hello mcp' } }),
  });
  const text = call.body.result?.content?.[0]?.text;
  ok('tools/call works', text === 'HELLO MCP', JSON.stringify(call.body).slice(0, 160));

  // parallel tool calls: several in-flight requests over the same stdio child must
  // each get the reply matching their own JSON-RPC id, not just whichever arrives first
  const para = await Promise.all([1, 2, 3, 4].map(async (n) => {
    const r = await jfetch(`/api/mcp/${id}/call`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: n % 2 ? 'echo_upper' : 'echo_lower', arguments: { text: `ping ${n}` } }),
    });
    return r.body.result?.content?.[0]?.text;
  }));
  ok('concurrent tools/call (4 at once)', JSON.stringify(para) === JSON.stringify(['PING 1', 'ping 2', 'PING 3', 'ping 4']), JSON.stringify(para));

  const rc = await jfetch(`/api/mcp/${id}/reconnect`, { method: 'POST' });
  ok('reconnect works', rc.status === 200 && rc.body.ok);

  // enable/disable toggle: disabled servers refuse tools/calls and report enabled:false
  const togOff = await jfetch(`/api/mcp/${id}/toggle`, { method: 'POST' });
  ok('toggle disables a server', togOff.status === 200 && togOff.body.ok && togOff.body.enabled === false && togOff.body.server?.enabled === false, JSON.stringify(togOff.body).slice(0, 120));
  const togTools = await jfetch(`/api/mcp/${id}/tools`);
  ok('disabled server refuses tools/list', togTools.status === 409, JSON.stringify(togTools.body).slice(0, 120));
  const togCall = await jfetch(`/api/mcp/${id}/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'echo_upper', arguments: { text: 'x' } }) });
  ok('disabled server refuses tools/call', togCall.status === 409);
  const togOn = await jfetch(`/api/mcp/${id}/toggle`, { method: 'POST' });
  ok('toggle re-enables a server', togOn.status === 200 && togOn.body.enabled === true);
  const backOn = await jfetch(`/api/mcp/${id}/tools`);
  ok('re-enabled server lists tools again', backOn.status === 200 && (backOn.body.tools || []).length > 0);

  const rm = await jfetch('/api/mcp/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
  ok('remove works', rm.status === 200 && rm.body.ok);

  const px = await jfetch('/proxy/http/localhost:5199/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
    body: JSON.stringify({ model: 'm', stream: true }),
  });
  ok('proxy passthrough (http)', px.status === 200 && px.body.path === '/v1/chat/completions' && String(px.body.body).includes('"stream":true'), JSON.stringify(px.body).slice(0, 160));

  const bad = await jfetch('/api/mcp/nope/tools');
  ok('unknown MCP id -> 404', bad.status === 404);

  // providers persistence — snapshot, round-trip, restore (never clobber a real providers.json)
  const snap = (await jfetch('/api/providers')).body;
  const put = await jfetch('/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: 'http://localhost:5198/v1', apiKey: 'k', useProxy: true, models: [], model: '' }] }),
  });
  ok('PUT /api/providers', put.status === 200 && put.body.ok);
  const got = await jfetch('/api/providers');
  ok('GET /api/providers round-trips', got.status === 200 && got.body.providers?.[0]?.id === 'p1' && got.body.active === 'p1', JSON.stringify(got.body).slice(0, 120));
  const badPut = await jfetch('/api/providers', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ providers: 'nope' }) });
  ok('PUT /api/providers validates', badPut.status === 400);
  await jfetch('/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: snap.active || '', providers: Array.isArray(snap.providers) ? snap.providers : [] }),
  });

  /* The canvas is the browser's own: the document, its history and its pinned
     copies live in this browser's record (js/canvas-store.js), and the canvas
     tools are answered in the page (js/canvas-tools.js). So the server keeps
     nothing of it — no canvas MCP server, no canvas routes, no folder on disk.
     What a model gets from a canvas__* call is pinned by
     test/canvas-contract.test.mjs, the record by test/canvas-store.test.mjs and
     test/canvas-pins.test.mjs, in a real browser. */
  const ctGone = await jfetch('/api/mcp/canvas/tools');
  ok('no canvas MCP server to list tools of', ctGone.status === 404, JSON.stringify(ctGone.body).slice(0, 80));
  const ccGone = await jfetch('/api/mcp/canvas/call', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'read', arguments: {}, session: 's1' }),
  });
  ok('no canvas tool call route', [404, 405].includes(ccGone.status), String(ccGone.status));
  const cvGet = await jfetch('/api/canvas?session=s1');
  ok('GET /api/canvas is gone', cvGet.status === 404, JSON.stringify(cvGet.body).slice(0, 80));
  const cvPut = await jfetch('/api/canvas', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 's1', content: '<b>by hand</b>' }),
  });
  ok('PUT /api/canvas is gone', [404, 405].includes(cvPut.status), String(cvPut.status));
  ok('POST /api/canvas/snapshot is gone', (await jfetch('/api/canvas/snapshot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'rw', key: 'm1' }) })).status === 405);
  ok('POST /api/canvas/revert is gone', (await jfetch('/api/canvas/revert', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'rw', key: 'm1' }) })).status === 405);
  ok('the canvas API answers no other method', (await jfetch('/api/canvas', { method: 'PATCH' })).status === 405);

  const mcpList = await jfetch('/api/mcp');
  ok('the MCP list carries no canvas server',
    Array.isArray(mcpList.body.servers) && !mcpList.body.servers.some((s) => s.id === 'canvas' || s.name === 'canvas'),
    (mcpList.body.servers || []).map((s) => s.id || s.name).join(','));
  const rmCanvas = await jfetch('/api/mcp/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'canvas' }) });
  ok('canvas is not an MCP server the settings can remove', [400, 404].includes(rmCanvas.status), String(rmCanvas.status));
  const mcpRaw = JSON.parse(fs.readFileSync(MCP_FILE, 'utf8'));
  ok('mcp.json holds no canvas entry', !mcpRaw.find((s) => s.id === 'canvas'), JSON.stringify(mcpRaw.find((s) => s.id === 'canvas')));
  if (TMP) ok('the server keeps no canvas folder on disk', !fs.existsSync(path.join(TMP, 'canvases')));

  echo.close();
  if (srv) srv.kill();
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
  if (failures && log) console.log('\n--- server log ---\n' + log);
  console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})();

