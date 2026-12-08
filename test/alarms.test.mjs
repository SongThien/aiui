/* Alarms, the browser-side way: the server keeps exactly one stateless route
   (POST /api/alarms/check) that runs a due alarm's tool and weighs its
   condition; the store, the counter and the delivery live in the browser.
   Part 1 (plain HTTP) pins that route's contract plus the reserved "alarm"
   name. Part 2 (Playwright) loads the real page and drives the actual client
   modules: the localStorage store, the model-facing alarm__* tools, the
   pseudo-server row in mcp.js, and one real fire end to end — an alarm whose
   tool result is injected into a new chat as a tool result, then answered by
   an inline SSE provider that echoes every tool message back, which proves the
   delivery reaches the request in the same shape a normal tool call would.
   Run: node test/alarms.test.mjs   (spawns its own server and browser) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.ALARM_PORT || 5197);
const BASE = 'http://127.0.0.1:' + PORT;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-alarms-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

/* the tester stdio server (echo_upper {text} -> TEXT / echo_lower), the only
   tool an alarm is pointed at */
const MCP_FILE = join(TMP, 'mcp.json');
writeFileSync(MCP_FILE, JSON.stringify([{ id: 'tester', name: 'tester', command: process.execPath, args: [join(ROOT, 'test', 'mcp-test-server.js')], transport: 'stdio', enabled: true }]));

/* the provider the fired alarm's turn goes to: it answers with the tool
   messages it was handed, so the test can see exactly what the model received */
let seenBodies = [];
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const mock = createServer(async (req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const j = body ? JSON.parse(body) : {};
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-mini' }] }));
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    seenBodies.push(j);
    const tools = (j.messages || []).filter((m) => m.role === 'tool');
    const reply = tools.length
      ? `Tools (${tools.length}) returned: ${tools.map((m) => m.content).join(' | ')}.`
      : 'Hello, no tool results with me.';
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const w of reply.split(' ')) {
      sse(res, { choices: [{ delta: { content: w + ' ' } }] });
      setTimeout(() => {}, 0);
    }
    sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.end('data: [DONE]\n\n');
  });
});

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: MCP_FILE, AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', (c) => (slog += c));
srv.stderr.on('data', (c) => (slog += c));

const waitUp = async (url, proc, what, l) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (proc.exitCode != null) throw new Error(`${what} died:\n${l()}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} never came up:\n${l()}`);
};

const api = async (path, opts) => {
  const r = await fetch(BASE + path, opts);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
};
const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

try {
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);
  await new Promise((r) => setTimeout(r, 400)); // let the stdio child finish its handshake

  /* --------------- the server keeps no alarms: name and route only --------------- */
  const listed = (await api('/api/mcp')).json.servers;
  ok('the reserved alarm name is not listed', !listed.some((s) => s.id === 'alarm' || s.name === 'alarm'));
  ok('the tester server is listed', listed.some((s) => s.id === 'tester'));
  ok('a server named "alarm" is refused', (await post('/api/mcp/add', { name: 'alarm', command: 'x' })).status === 400);
  ok('no /api/alarms route exists any more', (await api('/api/alarms')).status === 404);
  ok('no /api/alarms/check route exists any more', (await post('/api/alarms/check', {})).status === 405
    && /method not allowed/.test(String((await post('/api/alarms/check', {})).json?.error?.message || '')),
    'POST falls through to the static-file 405, i.e. no alarm handler');

  /* --------------------------- the browser-side modules --------------------------- */
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const MOCK = mock.address().port;
  await fetch(`${BASE}/api/providers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'p1', providers: [{ id: 'p1', name: 'mock', baseUrl: `http://127.0.0.1:${MOCK}/v1`, apiKey: 'k', useProxy: true, model: 'mock-mini', models: [] }] }),
  });

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('btnSend'), null, { timeout: 15000 });

  /* the store: validation mirrors what a legal alarm is, for this browser */
  const storeChecks = await page.evaluate(async () => {
    const s = await import('/js/alarm-store.js');
    const out = [];
    const t = (n, c) => out.push([n, !!c]);
    t('bare tool name refused', !!s.saveAlarm({ name: 'a', tool: 'echo_upper', everyMs: 60000, condition: 'always' }).error);
    t('"server__tool" accepted', !s.saveAlarm({ name: 'ns', tool: 'tester__echo_upper', everyMs: 60000, condition: 'always' }).error);
    t('"server/tool" accepted', !s.saveAlarm({ name: 'sl', tool: 'tester/echo_upper', everyMs: 60000, condition: 'always' }).error);
    t('reserved name "alarm" refused', !!s.saveAlarm({ name: 'alarm', tool: 'tester__echo_upper', everyMs: 60000, condition: 'always' }).error);
    t('unknown placeholder refused', !!s.saveAlarm({ name: 'p', tool: 'tester__echo_upper', everyMs: 60000, condition: 'always', message: 'x {oops}' }).error);
    /* a message with NO placeholder is the common case — match() returns null
       there and the check used to crash on .filter(null) */
    t('a message without placeholders is fine', !s.saveAlarm({ name: 'plain', tool: 'tester__echo_upper', everyMs: 60000, condition: 'always', message: 'Đến lúc đứng dậy thôi! 🚶' }).error);
    s.removeAlarm('plain');
    t('sub-second interval refused', !!s.saveAlarm({ name: 'f', tool: 'tester__echo_upper', everyMs: 10, condition: 'always' }).error);
    /* durations: the human spellings and the limits around them */
    t('every "2h 30m" is 9000000ms', !s.saveAlarm({ name: 'd1', tool: 'tester__echo_upper', every: '2h 30m', condition: 'always' }).error && s.getAlarm('d1').everyMs === 9000000);
    t('every "90" (bare number) means 90 seconds', !s.saveAlarm({ name: 'd2', tool: 'tester__echo_upper', every: '90', condition: 'always' }).error && s.getAlarm('d2').everyMs === 90000);
    t('every "1d" works', !s.saveAlarm({ name: 'd3', tool: 'tester__echo_upper', every: '1d', condition: 'always' }).error && s.getAlarm('d3').everyMs === 86400000);
    t('every "nonsense" refused', !!s.saveAlarm({ name: 'd4', tool: 'tester__echo_upper', every: 'nonsense', condition: 'always' }).error);
    t('every beyond 30d refused', !!s.saveAlarm({ name: 'd5', tool: 'tester__echo_upper', every: '40d', condition: 'always' }).error);
    /* start_after: the wait before the first check, anchored at creation */
    const st = s.saveAlarm({ name: 'wait', tool: 'tester__echo_upper', every: '5m', start_after: '2h', condition: 'always' });
    t('start_after "2h" stores the delay', !st.error && st.alarm.startAfterMs === 7200000);
    t('startAt is now + delay, in the future', st.alarm.startAt > Date.now() + 7100000);
    t('an alarm without start_after is anchored for an immediate first check', s.saveAlarm({ name: 'now', tool: 'tester__echo_upper', every: '5m', condition: 'always' }).alarm.startAt <= Date.now());
    t('fmtDuration round-trips for labels', s.fmtDuration(3725000) === '1h 2m' && s.fmtDuration(90000) === '1m 30s');
    t('target "this chat" resolves to the session id', s.resolveTarget('this chat', 'c1') === 'c1');
    t('target "current" resolves the same way', s.resolveTarget('current', 'c1') === 'c1');
    t('target "this chat" with no session starts a new chat', s.resolveTarget('this chat', '') === 'new');
    t('a vanished target chat parks the alarm', s.parkedBecause({ target: 'gone' }, false) !== '' && s.parkedBecause({ target: 'new' }, false) === '');
    const cl = s.claimSlot('ns', 1111);
    t('a claim wins its own slot and stamps lastRun', cl === true && s.getAlarm('ns').lastRun === 1111);
    for (const n of ['d1', 'd2', 'd3', 'wait', 'now', 'ns', 'sl']) s.removeAlarm(n);
    const r = s.saveAlarm({ name: 'cap', tool: 'tester__echo_upper', everyMs: 60000, condition: 'always', repeat: 1 });
    const capped = s.patchAlarm(r.alarm.id, { fireCount: 1 });
    t('hitting the repeat limit pauses the alarm', capped.enabled === false && capped.note === s.ALARM_TOO);
    s.removeAlarm('ns'); s.removeAlarm('sl'); s.removeAlarm('cap');
    return out;
  });
  for (const [n, v] of storeChecks) ok('store: ' + n, v);

  /* the check itself now runs in the browser too: the condition matrix, through
     the real checkAlarm -> mcp.js callTool -> /api/mcp/<id>/call path */
  const checkChecks = await page.evaluate(async () => {
    const m = await import('/js/mcp.js');
    await m.loadMcp();
    const { checkAlarm } = await import('/js/alarm-check.js');
    const out = [];
    const p = (n, v, x) => out.push([n, !!v, x]);
    const base = { name: 'watcher', tool: 'tester__echo_upper', args: { text: 'build failed at 42' }, everyMs: 600000, condition: 'contains', value: 'FAILED', target: 'new', message: 'look at the output above' };
    const hit = await checkAlarm(base);
    p('a matching contains check fires', hit.matched === true && hit.status === 'ok' && hit.ok === true, JSON.stringify(hit).slice(0, 90));
    p('the tool output comes back uppercased', hit.output === 'BUILD FAILED AT 42');
    const ns = await checkAlarm({ ...base, tool: 'tester/echo_upper', condition: 'always' });
    p('the "server/tool" spelling works too', ns.matched === true && ns.output === 'BUILD FAILED AT 42');
    p('never does not fire', (await checkAlarm({ ...base, condition: 'never' })).matched === false);
    const same = await checkAlarm({ ...base, condition: 'changed' }, 'BUILD FAILED AT 42');
    const diff = await checkAlarm({ ...base, condition: 'changed' }, 'nothing yet');
    p('changed fires only on a differing output', same.matched === false && diff.matched === true);
    p('gt reads the first number in the output', (await checkAlarm({ ...base, condition: 'gt', value: '10' })).matched === true);
    const noNum = await checkAlarm({ ...base, condition: 'lt', value: '10', args: { text: 'no digits here' } });
    p('a number condition on numberless output is a broken condition', noNum.status === 'badcond' && noNum.fatal === true);
    const badRe = await checkAlarm({ ...base, condition: 'regex', value: '(' });
    p('an invalid regex is a broken condition too', badRe.status === 'badcond' && badRe.fatal === true);
    const gone = await checkAlarm({ ...base, tool: 'nope__echo' });
    p('an unknown server is a fatal error', gone.status === 'error' && gone.fatal === true, JSON.stringify(gone).slice(0, 90));
    const colliding = await checkAlarm({ ...base, tool: 'alarm__list' });
    p('the alarm tools are answered in the browser, never as a watched tool', colliding.ok === true && colliding.matched === false && /no alarms/.test(colliding.output),
      'the alarm__list intercept answered it — a watched tool cannot point at the alarm tools');
    return out;
  });
  for (const [n, v, x] of checkChecks) ok('check: ' + n, v, x || '');

  /* the model-facing tools: run in the browser, against that same store */
  const toolChecks = await page.evaluate(async () => {
    const s = await import('/js/alarm-store.js');
    const t = await import('/js/alarm-tools.js');
    const ctx = { sessionId: 'probe-chat', servers: [{ id: 'tester', name: 'tester', tools: [{ name: 'echo_upper' }, { name: 'echo_lower' }] }] };
    const out = [];
    const p = (n, v) => out.push([n, !!v]);
    const made = await t.alarmToolsCall('alarm__create', {
      name: 'model-made',
      schedule: { start_after: '2h 30m', interval: '10m', repeat_count: 3 },
      action: { tool: 'tester__echo_upper', args: { text: 'watch me' } },
      condition: { type: 'contains', value: 'ERROR 500' },
      delivery: { target: 'this_chat', message: 'act on {output}' },
    }, ctx);
    p('alarm__create stores the alarm (nested form)', !made.isError && s.getAlarm('model-made'));
    // a message with no placeholders — the crash the stand_up_30s payload found
    const plain = await t.alarmToolsCall('alarm__create', { name: 'plain-msg', tool: 'tester__echo_upper', every: '1m', condition: 'always', message: 'Đến lúc đứng dậy thôi! 🚶', enabled: false }, ctx);
    p('alarm__create takes a message with no placeholders', !plain.isError && s.getAlarm('plain-msg'));
    s.removeAlarm('plain-msg');
    p('schedule.interval "10m" settled into 600000ms', s.getAlarm('model-made').everyMs === 600000);
    p('schedule.start_after "2h 30m" settled into 9000000ms', s.getAlarm('model-made').startAfterMs === 9000000 && s.getAlarm('model-made').startAt > Date.now());
    p('schedule.repeat_count landed', s.getAlarm('model-made').repeat === 3);
    p('action.args is the tool payload, untouched', JSON.stringify(s.getAlarm('model-made').args) === JSON.stringify({ text: 'watch me' }));
    p('delivery.target "this_chat" became the concrete chat id', s.getAlarm('model-made').target === 'probe-chat');
    p('delivery.message landed, apart from action.args', s.getAlarm('model-made').message === 'act on {output}');
    p('the create result explains the delivery', /model-made/.test(made.content));
    const flat = await t.alarmToolsCall('alarm__create', { name: 'flat-form', tool: 'tester__echo_upper', every: '5m', condition: 'always', repeat: 2, enabled: false }, ctx);
    p('the flat spelling still works', !flat.isError && s.getAlarm('flat-form').everyMs === 300000 && s.getAlarm('flat-form').repeat === 2);
    s.removeAlarm('flat-form');
    const legacy = await t.alarmToolsCall('alarm__create', { name: 'legacy-made', tool: 'tester__echo_upper', everySeconds: 300, condition: 'always', enabled: false }, ctx);
    p('the old everySeconds spelling still works', !legacy.isError && s.getAlarm('legacy-made').everyMs === 300000);
    s.removeAlarm('legacy-made');
    const lst = await t.alarmToolsCall('alarm__list', {}, ctx);
    p('alarm__list shows it with its tool', /model-made/.test(lst.content) && /tester__echo_upper/.test(lst.content));
    p('alarm__list shows the wait', /starts in/.test(lst.content));
    const upd = await t.alarmToolsCall('alarm__update', { alarm: 'model-made', schedule: { interval: '1h', repeat_count: 2 }, condition: { type: 'always' } }, ctx);
    p('alarm__update changes fields (nested form)', !upd.isError && s.getAlarm('model-made').condition === 'always' && s.getAlarm('model-made').repeat === 2);
    p('alarm__update takes a duration interval', s.getAlarm('model-made').everyMs === 3600000);
    p('untouched sections keep their values', s.getAlarm('model-made').message === 'act on {output}' && JSON.stringify(s.getAlarm('model-made').args) === JSON.stringify({ text: 'watch me' }));
    const updStart = await t.alarmToolsCall('alarm__update', { alarm: 'model-made', start_after: '5m' }, ctx);
    p('alarm__update start_after re-anchors from now', !updStart.isError && s.getAlarm('model-made').startAfterMs === 300000 && s.getAlarm('model-made').startAt > Date.now() + 290000);
    const bad = await t.alarmToolsCall('alarm__create', { name: 'x', tool: 'nope__echo', everySeconds: 600 }, ctx);
    p('alarm__create rejects an unknown server', bad.isError === true);
    const paused = await t.alarmToolsCall('alarm__pause', { alarm: 'model-made', enabled: false }, ctx);
    p('alarm__pause stops it', !paused.isError && s.getAlarm('model-made').enabled === false);
    const rm = await t.alarmToolsCall('alarm__remove', { alarm: 'model-made' }, ctx);
    p('alarm__remove deletes it', !rm.isError && !s.getAlarm('model-made'));
    p('toolRefFor keeps an already-qualified ref', t.toolRefFor({ name: 'My MCP' }, 'other__tool') === 'other__tool');
    p('toolRefFor qualifies a bare name', t.toolRefFor({ name: 'My MCP' }, 'tool') === 'My_MCP__tool');
    p('fillAlarmMessage fills the placeholders', /the output was YES/.test(t.fillAlarmMessage({ message: 'the output was {output}', tool: 'srv__tool' }, 'YES')));
    p('the defs carry the alarm management tools', ['alarm__list', 'alarm__create', 'alarm__create_reminder', 'alarm__preview', 'alarm__update', 'alarm__run', 'alarm__pause', 'alarm__remove', 'alarm__servers'].every((n) => t.alarmToolDefs().some((d) => d.name === n)));
    return out;
  });
  for (const [n, v] of toolChecks) ok('tools: ' + n, v);

  /* mcp.js: the alarm tools ride along as a browser-resident pseudo-server */
  const mcpChecks = await page.evaluate(async () => {
    const m = await import('/js/mcp.js');
    const t = await import('/js/alarm-tools.js');
    const out = [];
    const p = (n, v) => out.push([n, !!v]);
    await m.loadMcp();
    p('the alarm pseudo-server is in the list', m.mcpServers.some((s) => s.id === 'alarm' && s.client === true));
    p('its tools are in the tool list', t.alarmToolDefs().every((d) => m.mcpTools.some((x) => x.function.name === d.name)));
    p('the real tester is there too', m.mcpServers.some((s) => s.id === 'tester'));
    // a second pass (the MCP modal and the Alarms tab both re-list) must not
    // duplicate the row or its tools
    await m.loadMcp();
    await m.loadMcpList();
    p('re-listing keeps exactly one alarm row', m.mcpServers.filter((s) => s.id === 'alarm').length === 1);
    p('re-listing keeps exactly one set of alarm tools', m.mcpTools.filter((x) => x.serverId === 'alarm').length === t.alarmToolDefs().length);
    const r = await m.callTool({ id: 'probe', name: 'alarm__list', args: '{}' });
    p('callTool answers alarm__list in the browser', !r.isError && typeof r.content === 'string');
    return out;
  });
  for (const [n, v] of mcpChecks) ok('mcp: ' + n, v);

  /* ---------------------------- one real fire, end to end ---------------------------- */
  await page.evaluate(async () => {
    const { saveAlarm } = await import('/js/alarm-store.js');
    saveAlarm({ name: 'e2e', tool: 'tester__echo_upper', args: { text: 'alarm fired ok' }, everyMs: 1000, condition: 'contains', value: 'ALARM', message: 'E2E {name} saw {output}', target: 'new', repeat: 1, enabled: true });
  });

  // the alarm fires on its own clock, into a chat created for it, and the model
  // answers the injected tool results — the mock echoes them back, which is how
  // we know they reached the request in tool-result shape
  await page.evaluate(async () => {
    const s = await import('/js/state.js');
    window.__alarmChats = () => s.chats.find((c) => c.messages?.some((m) => m.alarm === 'e2e')) || null;
  });
  const firedChat = await page.waitForFunction(
    () => (window.__alarmChats && window.__alarmChats()) || null,
    null, { timeout: 20000 },
  ).catch(() => null);
  ok('the alarm fired into its own new chat', !!firedChat, firedChat ? '' : 'no chat with an injected alarm turn appeared');

  const shape = await page.evaluate(async () => {
    const s = await import('/js/state.js');
    const c = s.chats.find((x) => x.messages?.some((m) => m.alarm === 'e2e'));
    if (!c) return null;
    const first = c.messages[0];
    return {
      id: c.id, title: c.title,
      firstRole: first.role, alarm: first.alarm,
      calls: (first.toolCalls || []).map((tc) => ({ name: tc.name, result: String(tc.result || '') })),
      count: c.messages.length,
      last: String(c.messages[c.messages.length - 1]?.content || ''),
    };
  });
  if (shape) {
    ok('the injected turn is an assistant tool row, with no user message before it', shape.firstRole === 'assistant' && shape.alarm === 'e2e');
    ok('it carries the watched tool call and the alarm__fired call', shape.calls.length === 2
      && shape.calls[0].name === 'tester__echo_upper' && shape.calls[0].result === 'ALARM FIRED OK'
      && shape.calls[1].name === 'alarm__fired', JSON.stringify(shape.calls));
    ok('the alarm__fired result is the filled message', shape.calls[1].result === 'E2E e2e saw ALARM FIRED OK', shape.calls[1].result);
  }
  const answered = await page.waitForFunction(
    () => {
      const c = window.__alarmChats();
      return c && c.messages.length >= 2 ? c.messages[c.messages.length - 1].content : false;
    },
    null, { timeout: 30000 },
  ).catch(() => '');
  ok('the model answered the injected tool results', /Tools \(2\) returned/.test(String(answered)), String(answered).slice(0, 160));
  ok('the provider saw both tool results — the tool output and the message',
    /ALARM FIRED OK/.test(String(answered)) && /E2E e2e saw/.test(String(answered)), String(answered).slice(0, 200));
  ok('what the provider received matches the normal tool-call shape', seenBodies.some((b) => {
    const tools = (b.messages || []).filter((m) => m.role === 'tool');
    const calls = (b.messages || []).filter((m) => m.role === 'assistant' && m.tool_calls?.length).flatMap((m) => m.tool_calls);
    return tools.length === 2 && calls.length >= 2
      && tools.some((m) => String(m.content).includes('ALARM FIRED OK'))
      && tools.some((m) => String(m.content).includes('E2E e2e saw'))
      && calls.some((c) => c.function?.name === 'alarm__fired');
  }), JSON.stringify((seenBodies[0]?.messages || []).map((m) => ({ role: m.role, name: m.name, content: String(m.content || '').slice(0, 60), calls: m.tool_calls?.length }))));

  const row = await page.evaluate(async () => {
    const { getAlarm } = await import('/js/alarm-store.js');
    const a = getAlarm('e2e');
    const raw = JSON.parse(localStorage.getItem('aiui.alarms') || '[]').find((x) => x.name === 'e2e');
    return a && { fireCount: a.fireCount, lastOutput: a.lastOutput, enabled: a.enabled, note: a.note, inLocalStorage: !!raw, target: a.target };
  });
  ok('the fire was counted and the output kept', !!row && row.fireCount === 1 && row.lastOutput === 'ALARM FIRED OK', JSON.stringify(row));
  ok('the repeat limit paused it after one fire', !!row && row.enabled === false && /too many times/i.test(row.note || ''), row?.note);
  ok('the alarm lives in localStorage, not on the server', !!row && row.inLocalStorage
    && !(await api('/api/alarms')).json.alarms && (await api('/api/alarms')).status === 404);

  /* the panel renders the store it is given */
  const panel = await page.evaluate(async () => {
    const { openAlarms } = await import('/js/alarms.js');
    await openAlarms();
    return document.getElementById('alarmList').textContent;
  });
  ok('the Alarms panel lists the fired alarm', /e2e/.test(panel) && /repeat limit reached|finished/.test(panel));

  const reminder = await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { alarmToolsCall } = await import('/js/alarm-tools.js');
    return alarmToolsCall('alarm__create_reminder', { name: 'stand-local', message: 'Time to stretch',
      schedule: { start_after: 1 } }, { sessionId: chat().id });
  });
  ok('local reminder creation succeeds', reminder.isError === false, reminder.content);
  const localReminder = await page.waitForFunction(async () => {
    const { chat } = await import('/js/state.js');
    const { getAlarm } = await import('/js/alarm-store.js');
    return chat().messages.some((message) => message.alarm === 'stand-local' && message.content === 'Time to stretch')
      && getAlarm('stand-local')?.enabled === false;
  }, null, { timeout: 8000 });
  ok('local reminder goes directly into the target chat once', !!localReminder
    && !seenBodies.some((body) => body.messages.some(({ content }) => JSON.stringify(content)?.includes('Time to stretch'))));

  await browser.close();
} catch (err) {
  ok('probe ran', false, String(err?.message || err));
  console.log(slog);
} finally {
  srv.kill(); mock.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(TMP, { recursive: true, force: true });
}
console.log(failures ? `${failures} alarm check(s) failed` : 'all alarm checks passed');
process.exit(failures ? 1 : 0);
