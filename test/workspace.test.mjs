import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const temp = mkdtempSync(join(tmpdir(), 'aiui-workspace-'));
const password = 'integration-test-password';
const ffmpeg = process.env.AIUI_FFMPEG || 'ffmpeg';
const png = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
  'testsrc=size=1600x900:rate=1', '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
const upstream = [];
const speechRequests = [];
let finishSpeech;
const holdSpeech = new Promise((resolve) => { finishSpeech = resolve; });
const invoked = [];
const heldReplies = new Map();
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const input = Buffer.concat(chunks).toString();
  const body = input ? JSON.parse(input) : {};
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/models' || req.url === '/v1/voices') {
    if (req.headers.authorization !== 'Bearer test-tts-key') { res.writeHead(401); res.end(); return; }
    const data = req.url === '/v1/models' ? [{ id: 'test-model' }] : [{ id: 'test-voice' }, { voice_id: 'other-voice' }];
    res.end(JSON.stringify({ data }));
    return;
  }
  if (req.url === '/v1/audio/speech') {
    speechRequests.push({ body, authorization: req.headers.authorization });
    await holdSpeech;
    const wav = Buffer.alloc(44 + 3200);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(3200, 40);
    res.setHeader('content-type', 'audio/wav');
    res.end(wav);
    return;
  }
  if (req.url === '/mcp') {
    if (body.id == null) { res.writeHead(202); res.end(); return; }
    if (body.method === 'tools/call') invoked.push(body.params.arguments?.label);
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
      : body.method === 'tools/list'
        ? { tools: [{ name: 'image', inputSchema: { type: 'object' } },
          { name: 'file_storage_command', inputSchema: { type: 'object' } }, { name: 'check',
          inputSchema: { type: 'object', properties: { label: { type: 'string' } } } }] }
        : { content: body.params.name === 'image'
          ? [{ type: 'image', mimeType: 'image/png', data: png.toString('base64'), name: 'large.png' }]
          : [{ type: 'text', text: body.params.arguments?.label?.startsWith('long-')
            ? `Browser finding ${body.params.arguments.label}: ` + 'x'.repeat(14_000) : 'READY' }] };
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  }
  if (/^\/(v1|alt)\/chat\/completions\/input_tokens$/.test(req.url)) {
    upstream.push({ ...body, countsPrompt: true });
    const findings = body.messages.filter(({ content }) => typeof content === 'string' && content.startsWith('Browser finding'));
    const input_tokens = 160 + findings.reduce((tokens, { content }) => tokens + Math.ceil(content.length / 4), 0);
    return res.end(JSON.stringify({ input_tokens }));
  }
  if (/^\/(v1|alt)\/chat\/completions$/.test(req.url)) {
    upstream.push({ ...body, upstreamAuthorization: req.headers.authorization, upstreamPath: req.url });
    if (body.stream) {
      res.setHeader('content-type', 'text/event-stream');
      const user = body.messages.findLast(({ role }) => role === 'user')?.content;
      if (user === 'Use storage after Stop' && !body.tools?.some((tool) => tool.function.name === 'demo__file_storage_command')) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Checking tools…' } }] }) + '\n\n');
        return;
      }
      const toolReplayed = body.messages.some(({ tool_call_id }) => tool_call_id === 'browser-check');
      if (heldReplies.has(user)) {
        await new Promise((resolve) => heldReplies.set(user, resolve));
        heldReplies.delete(user);
      }
      const agentToolReplayed = body.messages.some(({ tool_call_id }) => tool_call_id === 'agent-tool');
      const approvalAction = typeof user === 'string' ? /^(Approve|Deny|Stop|Update|Allow|Reuse|Isolate|Reload) an agent tool$/.exec(user)?.[1] : undefined;
      const approvalId = `approval-${approvalAction}`;
      const approvalReplayed = body.messages.some(({ tool_call_id }) => tool_call_id === approvalId);
      const hasReminder = body.messages.at(-2)?.tool_calls?.some(({ function: spec }) => spec.name === 'system_request');
      const latestWork = body.messages.findLast(({ tool_call_id }) => tool_call_id?.startsWith('browser-long-'));
      const nextWork = latestWork ? 2 : 1;
      const choice = user === 'Browser compacts' && latestWork?.tool_call_id !== 'browser-long-2' ? {
        delta: { tool_calls: [{ index: 0, id: `browser-long-${nextWork}`, function: {
          name: 'demo__check', arguments: JSON.stringify({ label: `long-${nextWork}` }),
        } }] },
        finish_reason: 'tool_calls',
      } : user === 'Browser compacts' ? {
        delta: { tool_calls: [{ index: 0, id: 'submit-compacted', function: { name: 'submit_answer', arguments: '{"answer":"Compacted submission","turn_summary":"Completed both checks"}' } }] },
        finish_reason: 'tool_calls',
      } : user === 'Browser tool' && !toolReplayed ? {
        delta: { tool_calls: [{ index: 0, id: 'browser-check', function: { name: 'demo__check', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      } : user === 'Try a tool outside the agent' && !agentToolReplayed ? {
        delta: { tool_calls: [{ index: 0, id: 'agent-tool', function: { name: 'demo__image', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      } : approvalAction && !approvalReplayed ? {
        delta: { tool_calls: (approvalAction === 'Allow' ? [approvalId, `${approvalId}-parallel`] : [approvalId]).map((id, index) => ({
          index, id, function: { name: 'demo__check', arguments: JSON.stringify({ label: id }) },
        })) },
        finish_reason: 'tool_calls',
      } : user === 'Browser submits' && hasReminder ? {
        delta: { tool_calls: [{ index: 0, id: 'submit-browser', function: { name: 'submit_answer', arguments: '{"answer":"Saved submission","turn_summary":"Saved handoff","speech":"Spoken reply"}' } }] },
        finish_reason: 'tool_calls',
      } : user === 'Browser submits' ? {
        delta: { content: 'Internal draft', reasoning_content: 'Hosted thinking before the submit retry',
          tool_calls: [{ index: 0, id: 'missing-speech', function: { name: 'submit_answer', arguments: '{"answer":"Missing speech"}' } }] },
        finish_reason: 'tool_calls',
      } : {
        delta: { content: user === 'Browser tool' ? 'Tool reply' : user === 'Browser submits' ? 'Internal draft' : 'Server reply',
          ...(user === 'Brand new chat' ? { reasoning_content: 'Thinking from the provider' } : {}) },
        finish_reason: 'stop',
      };
      res.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
    } else {
      const content = body.messages.some(({ tool_call_id }) => tool_call_id === 'browser-long-1') ? 'First check finished' : 'Alarm reply';
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    }
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
const target = 'http://127.0.0.1:' + mock.address().port;
const mcpFile = join(temp, 'mcp.json');
const providersFile = join(temp, 'providers.json');
writeFileSync(mcpFile, JSON.stringify([{ id: 'demo', name: 'demo', transport: 'http', url: target + '/mcp' }]));
writeFileSync(providersFile, JSON.stringify({ active: 'p', providers: [
  { id: 'p', preset: 'custom', name: 'Mock', baseUrl: target + '/v1', model: 'mock', apiKey: 'upstream-only-secret',
    models: [{ id: 'mock', manual: true, tools: true, think: true, meta: { supported_reasoning_efforts: ['low', 'medium'], default_reasoning_effort: 'medium' } }] },
  { id: 'alt', preset: 'custom', name: 'Alternate', baseUrl: target + '/alt', model: 'alt-default', apiKey: 'alt-key', models: [{ id: 'long-model' }, { id: 'video-model', manual: true, video: true, vision: true }] },
] }));

let server;
let browser;
async function eventually(fn) {
  for (let i = 0; i < 60; i++) {
    const result = await fn().catch(() => null);
    if (result) return result;
    await delay(150);
  }
  throw new Error('Condition timed out');
}

try {
  const port = 5329;
  const base = 'http://127.0.0.1:' + port;
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, AIUI_LEGACY_LOCAL: '0', AIUI_USERNAME: 'admin', AIUI_PASSWORD: password,
      AIUI_DATA: temp, AIUI_MCP: mcpFile, AIUI_PROVIDERS: providersFile, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await eventually(async () => (await fetch(base + '/api/auth/session')).ok);
  for (const route of ['chats', 'media', 'canvas/test', 'providers', 'mcp', 'resume/foobar']) {
    assert.equal((await fetch(base + '/api/' + route)).status, 401, route);
  }
  assert.equal((await fetch(base + '/providers.json')).status, 404);
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  async function api(route, method = 'GET', body, expected = 200) {
    const response = await fetch(base + '/api/' + route, {
      method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, route + ' ' + method + ' ' + await response.clone().text().then((text) => text.slice(0, 200)));
    return response;
  }
  const first = { id: 'u1', role: 'user', content: 'First message' };
  await api('settings', 'PUT', { systemPrompt: 'Prompt stored on server', contextWindow: 8192,
    samplingMode: 'custom', temperature: 0.34, customJson: '{"top_p":0.73,"reasoning_effort":"high","model":"old-global-model"}' });
  const saved = await (await api('chats/test', 'PATCH', { head: null, delta: { meta: { title: 'Sync test', created: 1,
    providerId: 'old-provider', modelId: 'old-model', requestSettings: { systemPrompt: 'Ignored legacy prompt' }, reasoningEffort: 'low' },
    keep: 0, messages: [first] } })).json();
  await api('chats/test', 'PATCH', { head: null, delta: { keep: 0, messages: [] } }, 409);
  await api('chats/test', 'PATCH', { head: saved.head, delta: { keep: 1, messages: [{ id: 'a1', role: 'assistant', content: 'Second message' }] } });
  assert.equal((await (await api('chats/test')).json()).value.messages[0].content, first.content);
  await api('canvas/test/tool', 'POST', { name: 'canvas__create', args: { content: '<h1>On server</h1>' } });
  const pin = await (await api('canvas/test/tool', 'POST', { name: 'canvas__pin_version', args: { label: 'first' }, meta: { assistantId: 'a1' } })).json();
  assert.match(pin.content, /Pinned/);
  await api('canvas/test/tool', 'POST', { name: 'canvas__edit', args: { find: 'On server', replace: 'Edited' }, meta: { assistantId: 'a1' } });
  await api('canvas/test/revert', 'POST', { key: 'a1' });
  const canvas = await (await api('canvas/test')).json();
  assert.equal(canvas.value.content, '<h1>On server</h1>');
  assert.deepEqual(await (await api('canvas/test?head=' + canvas.head)).json(), { head: canvas.head });

  const { result } = await (await api('mcp/demo/call', 'POST', { name: 'image', session: 'test' })).json();
  const image = result.content[0];
  assert.equal(image.data, undefined);
  assert.equal(image.media.preview, true);
  const id = image.media.id;
  const preview = await fetch(base + '/api/media/' + id + '/preview', { headers: { cookie } });
  assert.equal(preview.headers.get('content-type'), 'image/webp');
  assert.ok((await preview.arrayBuffer()).byteLength < png.length);
  const full = await fetch(base + '/api/media/' + id + '/original', { headers: { cookie } });
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), png);

  const alarm = { name: 'Readiness', tool: 'demo__check', condition: 'contains', value: 'READY', args: {},
    everyMs: 60000, target: 'test', repeat: 1, enabled: false };
  const pausedAlarm = await (await api('alarms/check', 'PUT', { alarm })).json();
  const previewCheck = await (await api('alarms/check/run', 'POST', { dry: true })).json();
  assert.equal(previewCheck.matched, true);
  assert.equal(previewCheck.fired, false);
  assert.equal(previewCheck.output, 'READY');
  assert.deepEqual((await (await api('alarms')).json()).rows[0], pausedAlarm);
  assert.equal((await (await api('chats/test')).json()).value.messages.length, 2);
  await api('alarms/check', 'PUT', { stamp: pausedAlarm.stamp,
    alarm: { ...alarm, enabled: true, startAt: Date.now() + 1000 } });
  await eventually(async () => (await (await api('alarms')).json()).rows[0]?.fireCount === 1);
  const withAlarm = await (await api('chats/test')).json();
  assert.equal(withAlarm.value.messages[2].toolCalls[0].result, 'READY');
  await eventually(async () => upstream.some((request) => !request.stream && request.messages.at(-1).content.includes('READY')));

  const entireHistory = Array.from({ length: 35 }, (_, index) => [
    { id: 'long-u' + index, role: 'user', content: 'Long user ' + (index + 1) },
    { id: 'long-a' + index, role: 'assistant', content: 'Long answer ' + (index + 1) },
  ]).flat();
  const longRecord = await (await api('chats/long', 'PATCH', { head: null, delta: {
    meta: { title: 'Long thread', created: 2, providerId: 'alt', modelId: 'long-model', requestSettings: { contextWindow: 8192 } }, keep: 0, messages: entireHistory,
  } })).json();
  const latest = await (await api('chats/long')).json();
  assert.equal(latest.offset, 40);
  assert.deepEqual(latest.value.messages, entireHistory.slice(40));
  const estimate = await (await api('generate', 'POST', {
    source: { chatId: 'long', head: latest.head, delta: { kind: 'chat' } }, request: {}, estimate: true,
  })).json();
  assert.ok(estimate.tokens > 400);
  await api('generate', 'POST', { source: { chatId: 'long', head: latest.head, delta: { kind: 'chat' } }, request: { stream: false } });
  assert.equal(upstream.at(-1).upstreamPath, '/alt/chat/completions');
  assert.equal(upstream.at(-1).upstreamAuthorization, 'Bearer alt-key');
  assert.equal(upstream.at(-1).model, 'long-model');

  const originalVideo = 'data:video/mp4;base64,AAEC';
  const sampledFrame = 'data:image/jpeg;base64,AwQF';
  const videoFile = { kind: 'video', name: 'clip.mp4', dataUrl: originalVideo, frames: [sampledFrame], frameTimes: [0] };
  const videoChat = await (await api('chats/video', 'PATCH', { head: null, delta: {
    meta: { title: 'Video upload', created: 3, providerId: 'alt', modelId: 'long-model' }, keep: 0,
    messages: [{ id: 'video-input', role: 'user', files: [videoFile] }],
  } })).json();
  for (const [caps, sendOriginalVideo, expected] of [
    [{ video: true }, true, { type: 'video_url', video_url: { url: originalVideo } }],
    [{ vision: true }, true, { type: 'image_url', image_url: { url: sampledFrame } }],
    [{ video: true, vision: true }, false, { type: 'image_url', image_url: { url: sampledFrame } }],
  ]) {
    await api('generate', 'POST', {
      source: { chatId: 'video', head: videoChat.head, delta: { kind: 'chat', caps, sendOriginalVideo } },
      request: { stream: false },
    });
    assert.deepEqual(upstream.at(-1).messages.at(-1).content.filter(({ type }) => type !== 'text'), [expected]);
  }

  const steeredChat = await (await api('chats/steered', 'PATCH', { head: null, delta: {
    meta: { title: 'Steered chat', created: 3, providerId: 'alt', modelId: 'long-model' }, keep: 0,
    messages: [
      { id: 'original', role: 'user', content: 'Original prompt' },
      { id: 'thinking', role: 'assistant', rounds: [{ text: '', think: 'Keep this reasoning', calls: [] }] },
      { id: 'directive', role: 'tool', steering: true, content: 'Change direction' },
    ],
  } })).json();
  await api('generate', 'POST', {
    source: { chatId: 'steered', head: steeredChat.head, delta: { kind: 'chat', caps: { think: true } } },
    request: { stream: false },
  });
  const steeredPrompt = upstream.at(-1).messages;
  const [owner, steeringResult] = steeredPrompt.slice(-2);
  assert.equal(owner.reasoning_content, 'Keep this reasoning');
  assert.equal(steeringResult.role, 'tool');
  assert.equal(steeringResult.tool_call_id, owner.tool_calls[0].id);
  assert.equal(JSON.parse(steeringResult.content).request, 'Change direction');
  assert.deepEqual(steeredPrompt.filter(({ role }) => role === 'user').map(({ content }) => content), ['Original prompt']);
  const earlier = await (await api('chats/long?before=40&head=' + longRecord.head)).json();
  assert.equal(earlier.offset, 10);
  assert.deepEqual(earlier.value.messages, entireHistory.slice(10, 40));
  const matches = await (await api('chats?q=Long%20answer%201')).json();
  assert.ok(matches.chats.some(({ id }) => id === 'long'));
  browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  const blobs = [];
  const deltas = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (req) => {
    if (req.url().includes('/api/media/' + id + '/')) blobs.push(new URL(req.url()).pathname);
    if (req.url() === base + '/api/generate') {
      const data = req.postDataJSON();
      if (data.request.stream) deltas.push({ data, authorization: req.headers().authorization });
    }
  });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.playedNotes = [];
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args) {
      window.playedNotes.push(this.frequency.value);
      return start.apply(this, args);
    };
    localStorage.setItem('aiui.chats', JSON.stringify([{ id: 'legacy', title: 'Legacy chat', created: 1, messages: [] }]));
    localStorage.setItem('aiui-canvas-legacy', JSON.stringify({ content: 'Legacy canvas', type: 'plaintext' }));
  });
  await page.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  await page.goto(base + '/#c=test', { waitUntil: 'domcontentloaded' });
  await page.locator('#loginForm [name=username]').fill('admin');
  await page.locator('#loginForm [name=password]').fill(password);
  await page.locator('#loginForm button').click();
  await page.waitForFunction(() => document.getElementById('chatTitle').value === 'Sync test');
  await page.locator('#thread').getByText('First message').waitFor();
  assert.equal((await (await api('chats/legacy')).json()).value, null);
  assert.equal((await (await api('canvas/legacy')).json()).value, null);
  assert.equal(await page.locator('#chatList').getByText('Legacy chat').count(), 0);
  const url = await page.evaluate(async (imageId) => {
    const { md } = await import('/js/util.js');
    const node = document.createElement('div');
    node.id = 'inline-test';
    node.innerHTML = md('![large](aiui-media://' + imageId + ')');
    document.body.prepend(node);
    return imageId;
  }, id);
  await page.waitForFunction(() => document.querySelector('#inline-test img')?.naturalWidth === 640);
  assert.ok(!blobs.includes('/api/media/' + url + '/original'));
  await page.locator('#inline-test img').click();
  await page.waitForFunction(() => document.getElementById('lbImg')?.naturalWidth === 1600);
  assert.ok(blobs.includes('/api/media/' + url + '/original'));
  await page.keyboard.press('Escape');

  for (const message of ['Browser first', 'Browser second']) {
    await page.locator('#input').fill(message);
    await page.locator('#input').press('Enter');
    await page.waitForFunction((text) => document.getElementById('thread').textContent.includes(text), message);
    await eventually(async () => (await (await api('chats/test')).json()).value.messages
      .some((entry, index, messages) => entry.content === message && messages[index + 1]?.content === 'Server reply'));
    await page.locator('#btnSend').waitFor();
  }
  assert.equal(deltas.length, 2);
  for (const { data, authorization } of deltas) {
    assert.equal(data.source.chatId, 'test');
    assert.equal(data.source.delta.kind, 'chat');
    assert.ok(data.source.head);
    assert.equal(data.transcript, undefined);
    assert.equal(data.request.messages, undefined);
    assert.equal(data.request.temperature, undefined);
    assert.equal(data.request.tools, undefined);
    assert.equal(authorization, undefined);
    assert.doesNotMatch(JSON.stringify(data), /Browser (first|second)|Prompt stored on server|upstream-only-secret/);
  }
  assert.notEqual(deltas[0].data.source.head, deltas[1].data.source.head);
  const lastCompletion = upstream.filter((request) => request.stream).at(-1);
  assert.equal(lastCompletion.messages[0].content, 'Prompt stored on server');
  assert.equal(lastCompletion.upstreamAuthorization, 'Bearer upstream-only-secret');
  assert.equal(lastCompletion.temperature, 0.34);
  assert.equal(lastCompletion.top_p, 0.73);
  assert.equal(lastCompletion.reasoning_effort, 'low');
  assert.equal(lastCompletion.model, 'mock');
  assert.ok(upstream.some((request) => request.countsPrompt && request.messages[0]?.content === 'Prompt stored on server'));
  assert.ok(lastCompletion.messages.some((message) => message.content === 'Browser first'));
  const current = await (await api('chats/test')).json();
  const titleSource = { chatId: 'test', head: current.head, delta: { kind: 'title' } };
  await api('generate', 'POST', { source: titleSource, request: { stream: false } });
  assert.match(upstream.at(-1).messages.at(-1).content, /Write a short title/);
  const assistantId = current.value.messages.find((entry) => entry.alarm === 'Readiness').id;
  const summarySource = { chatId: 'test', head: current.head, delta: { kind: 'summary', assistantId, from: 0, upto: 1 } };
  await api('generate', 'POST', { source: summarySource, request: { stream: false } });
  assert.ok(upstream.at(-1).messages.some((message) => message.role === 'tool' && message.content === 'READY'));
  const source = { chatId: 'test', head: current.head, delta: { kind: 'chat', passes: [['answers', 400]] } };
  await api('generate', 'POST', { source, request: { stream: false }, toolNames: ['canvas__read', 'submit_answer'] });
  assert.deepEqual(upstream.at(-1).tools.map((tool) => tool.function.name), ['canvas__read', 'submit_answer']);
  const originalMessages = upstream.at(-1).messages;
  await api('generate', 'POST', { source: { ...source, delta: { ...source.delta, continuation: true } }, request: { stream: false } });
  assert.deepEqual(upstream.at(-1).messages, originalMessages);
  await api('generate', 'POST', { source: { ...source, head: saved.head }, request: { stream: false } }, 409);

  await page.waitForFunction(async () => (await import('/js/mcp.js')).mcpTools.some((tool) => tool.function.name === 'demo__check'));
  await page.locator('#input').fill('Browser tool');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Tool reply', { exact: true }).waitFor();
  assert.ok(upstream.some((request) => request.stream && request.messages.some((message) => message.tool_call_id === 'browser-check' && message.content === 'READY')));
  assert.ok(deltas.at(-1).data.toolNames.includes('demo__check'));
  assert.doesNotMatch(JSON.stringify(deltas.at(-1).data), /Browser tool|READY|inputSchema/);
  await page.locator('#btnSend').waitFor();
  const selectCompaction = async (mode) => {
    await page.locator('#openSettings').click();
    await page.locator('#compactMode').selectOption(mode);
    await page.locator('#closeSettings').click();
  };
  await selectCompaction('submit');
  await page.locator('#openSettings').click();
  await page.locator('#ttsSettingsTab').click();
  await page.locator('#ttsProviderName').fill('Hosted TTS');
  await page.locator('#ttsProviderEndpoint').fill(target + '/docs');
  await page.locator('#ttsProviderKey').fill('test-tts-key');
  await page.locator('#fetchTtsProvider').click();
  await page.getByText('1 model found. 2 voices found.', { exact: true }).waitFor();
  assert.equal(await page.locator('#ttsProviderModel').inputValue(), 'test-model');
  assert.equal(await page.locator('#ttsProviderVoices').inputValue(), 'test-voice\nother-voice');
  await page.locator('#saveTtsProvider').click();
  await page.getByText('Provider saved.', { exact: true }).waitFor();
  assert.equal(await page.locator('#ttsProviderEndpoint').inputValue(), target + '/v1/audio/speech');
  await page.locator('#settings [data-tab=agent]').click();
  await page.locator('#agentTtsProvider').selectOption({ label: 'Hosted TTS' });
  await page.locator('#agentTtsVoice').selectOption('test-voice');
  await page.locator('#agentTtsEnabled').check();
  await page.locator('#agentTtsRequired').check();
  await page.locator('#saveAllSettings').click();
  await page.getByText('Settings saved.', { exact: true }).waitFor();
  await page.locator('#closeSettings').click();
  const beforeSubmit = upstream.length;
  const savedSpeech = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/media'
    && response.request().method() === 'POST' && response.request().postDataJSON().src === 'tts');
  await page.locator('#input').fill('Browser submits');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Saved submission', { exact: true }).waitFor();
  assert.equal(deltas.at(-1).data.source.delta.recovery, undefined);
  const [firstSubmit, retrySubmit] = upstream.slice(beforeSubmit).filter(({ stream }) => stream);
  assert.ok(firstSubmit.tools.some((tool) => tool.function.name === 'demo__check'));
  assert.ok(firstSubmit.tools.find((tool) => tool.function.name === 'submit_answer').function.parameters.required.includes('speech'));
  assert.deepEqual(retrySubmit.tools, firstSubmit.tools);
  assert.deepEqual(retrySubmit.messages.slice(0, -2), firstSubmit.messages);
  assert.equal(retrySubmit.messages.at(-2).content, 'Internal draft');
  assert.equal(retrySubmit.messages.at(-2).reasoning_content, 'Hosted thinking before the submit retry');
  assert.match(retrySubmit.messages.at(-1).content, /Include non-empty plain text in speech/);
  assert.equal(await page.locator('#thread').getByText(/Internal draft|system_request|submit_answer/).count(), 0);
  await page.locator('#btnSend').waitFor();
  await page.getByRole('button', { name: 'Read aloud' }).waitFor({ state: 'attached' });
  for (let attempt = 0; !speechRequests.length && attempt < 30; attempt++) await delay(100);
  assert.deepEqual(speechRequests[0], {
    body: { input: 'Spoken reply', model: 'test-model', voice: 'test-voice', response_format: 'wav' },
    authorization: 'Bearer test-tts-key',
  });
  await page.getByRole('button', { name: 'Read aloud' }).click();
  finishSpeech();
  assert.ok((await savedSpeech).ok());
  assert.equal(speechRequests.length, 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#thread').getByText('Saved submission', { exact: true }).waitFor();
  await page.locator('#thread .thinking .tval').getByText('Hosted thinking before the submit retry', { exact: true }).waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      return play.apply(this, args).then(() => { window.speechPlayed = true; });
    };
  });
  await page.getByRole('button', { name: 'Read aloud' }).click();
  await page.waitForFunction(() => window.speechPlayed);
  assert.equal(speechRequests.length, 1);
  await page.locator('#openSettings').click();
  await page.locator('#settings [data-tab=agent]').click();
  await page.locator('#agentTtsEnabled').uncheck();
  await page.locator('#settings [data-tab=general]').click();
  await page.locator('#closeSettings').click();

  await page.locator('#newChat').click();
  await page.locator('#input').fill('Browser compacts');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Compacted submission', { exact: true }).waitFor();
  await page.locator('#btnSend').waitFor();
  const checkpointCompletion = upstream.filter((request) => request.stream).at(-1);
  assert.ok(checkpointCompletion.messages.some(({ content }) => content?.startsWith?.('[SummaryTool] First check finished')));
  assert.deepEqual(checkpointCompletion.messages.filter(({ role }) => role === 'tool').map(({ tool_call_id }) => tool_call_id), ['browser-long-2']);
  const compactedId = deltas.at(-1).data.source.chatId;
  const checkpoint = await eventually(async () => {
    const { value } = await (await api('chats/' + compactedId)).json();
    return value.messages.find(({ turnSummary }) => turnSummary === 'Completed both checks');
  });
  assert.equal(checkpoint.earlySummary, 'First check finished');
  assert.equal(checkpoint.roundsFrom, 1);
  assert.match(checkpoint.rounds[0].calls[0].result, /^Browser finding long-1/);
  const continueRequest = page.waitForRequest((request) => request.url().endsWith('/api/generate') && request.postDataJSON()?.request?.stream);
  await page.locator('.msg.assistant .cont').click();
  await continueRequest;
  await page.locator('#btnSend').waitFor();
  await eventually(async () => {
    const { value } = await (await api('chats/' + compactedId)).json();
    const assistant = value.messages.at(-1);
    return value.messages.length === 2 && assistant.id === checkpoint.id && assistant.rounds.length === checkpoint.rounds.length + 1;
  });
  assert.equal(await page.locator('.msg.assistant').count(), 1);
  assert.equal(await page.locator('.msg.assistant').getAttribute('data-mid'), checkpoint.id);
  assert.deepEqual(errors, []);
  const second = await browser.newPage();
  await second.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  await second.goto(base + '/#c=test', { waitUntil: 'domcontentloaded' });
  await second.locator('#loginForm [name=username]').fill('admin');
  await second.locator('#loginForm [name=password]').fill(password);
  await second.locator('#loginForm button').click();
  await second.locator('#thread').getByText('Browser second').waitFor();
  await second.waitForFunction(async () => (await (await fetch('/api/canvas/test')).json()).value?.content === '<h1>On server</h1>');
  await selectCompaction('background');
  const mobile = await browser.newPage({
    storageState: await second.context().storageState(),
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  await mobile.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  for (const [original, followUp, mode, role] of [
    ['Finish before steering', 'Send as a user', 'Steering', 'user'],
    ['Browser tool', 'Interrupt after the tool', 'Steering', 'tool'],
    ['Finish before queue', 'Send from the queue', 'Queue', 'user'],
  ]) {
    heldReplies.set(original, null);
    await page.locator('#newChat').click();
    await page.locator('#input').fill(original);
    await page.locator('#input').press('Enter');
    const release = await eventually(async () => heldReplies.get(original));
    try {
      const mobileUrl = new URL(page.url());
      mobileUrl.searchParams.set('case', mode + '-' + role);
      await mobile.goto(mobileUrl.href, { waitUntil: 'domcontentloaded' });
      await mobile.locator('#btnStop').waitFor();
      await mobile.locator('#input').fill(followUp);
      await mobile.locator('#btnBusySend').waitFor({ timeout: 3000 });
      assert.equal(await mobile.locator('#btnStop').isVisible(), false);
      await mobile.locator('#input').clear();
      await mobile.locator('#btnStop').waitFor();
      await mobile.locator('#input').fill(followUp);
      await mobile.locator('#btnBusySend').tap();
      await mobile.evaluate(async () => (await import('/js/state.js')).refreshComposerSendState());
      const tapMode = () => mobile.getByRole('menuitem', { name: new RegExp('^' + mode + ' ') }).tap();
      if (mode === 'Steering') {
        const [steer] = await Promise.all([
          mobile.waitForResponse((res) => res.url().endsWith('/action') && res.request().postDataJSON()?.steer === true),
          tapMode(),
        ]);
        assert.deepEqual(await steer.json(), { ok: true });
      } else await tapMode();
      await mobile.locator('#followUps').getByText(followUp, { exact: true }).waitFor();
      await mobile.locator('#btnStop').waitFor();
    } finally {
      release();
    }
    const next = await eventually(async () => upstream.findLast((request) => request.stream &&
      request.messages.some(({ content }) => typeof content === 'string' && content.includes(followUp))));
    assert.equal(next.messages.at(-1).role, role);
    await mobile.locator(`.msg.${role}`).last().getByText(followUp, { exact: true }).waitFor();
    await mobile.locator('#btnSend').waitFor();
  }
  await mobile.context().close();
  await page.locator('#newChat').click();
  await page.locator('#input').fill('Brand new chat');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Server reply').waitFor();
  assert.equal(upstream.filter((request) => request.stream).at(-1).reasoning_effort, undefined);
  const newId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('c');
  assert.ok(newId && newId !== 'test');
  await eventually(async () => (await (await api('chats/' + newId)).json()).value.messages.at(-1)
    ?.rounds?.at(-1)?.defaultReasoningEffort === 'medium');
  assert.equal((await (await api('canvas/' + newId)).json()).value, null);
  await page.locator('#btnSend').waitFor();
  await page.evaluate(async () => {
    (await import('/js/state.js')).chat().title = 'Unsynced title';
    document.getElementById('input').value = 'Unsynced draft';
  });
  const created = await (await api('chats/' + newId)).json();
  await api('chats/' + newId, 'PATCH', { head: created.head, delta: { deleted: true } });
  await page.waitForFunction(async (id) => !location.hash && !(await import('/js/state.js')).chats.some((chat) => chat.id === id), newId);
  assert.equal((await (await api('chats/' + newId)).json()).value, null);
  await page.locator('#importChats').setInputFiles({
    name: 'chat.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([{ id: 'manual-import', title: 'Explicit import', messages: [] }])),
  });
  await eventually(async () => (await (await api('chats/manual-import')).json()).value?.title === 'Explicit import');
  const longButton = page.locator('#chatList').getByRole('button', { name: 'Long thread', exact: true });
  if (!await longButton.isVisible()) await page.locator('#sideToggle').click();
  await longButton.click();
  assert.equal(await page.locator('#thread .msg.user').count(), 15);
  assert.equal(await page.locator('#thread').getByText('Long user 1', { exact: true }).count(), 0);
  await page.locator('#input').fill('Follow up on long history');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Server reply', { exact: true }).waitFor();
  await page.locator('#btnSend').waitFor();
  const persisted = await (await api('chats/long?all=1')).json();
  const download = page.waitForEvent('download');
  await page.locator('#exportChat').click();
  const exported = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
  assert.equal(exported.chat.messages[0].content, 'Long user 1');
  assert.equal(exported.chat.messages.length, 72);
  assert.deepEqual(persisted.value.messages.slice(0, 70), entireHistory);
  await page.waitForFunction(() => document.querySelectorAll('#thread .msg.user').length === 15);
  assert.ok(upstream.filter((request) => request.stream).at(-1).messages.some(({ content }) => content === 'Long user 1'));
  await page.locator('#thread').getByRole('button', { name: 'Load up to 15 earlier turns' }).click();
  await page.locator('#thread').getByText('Long user 7', { exact: true }).waitFor();
  assert.equal(await page.locator('#thread').getByText('Long user 1', { exact: true }).count(), 0);
  await page.locator('#thread').getByRole('button', { name: 'Load up to 15 earlier turns' }).click();
  await page.locator('#thread').getByText('Long user 1', { exact: true }).waitFor();
  assert.equal(await page.locator('#thread').getByRole('button', { name: 'Load up to 15 earlier turns' }).count(), 0);
  const [oldestRequest, oldestAnswer, ...remainingHistory] = persisted.value.messages;
  const withHandoff = await (await api('chats/long', 'PATCH', { head: persisted.head, delta: { keep: 0, messages: [
    oldestRequest, { ...oldestAnswer, prefetched: { 1: 'Saved earlier work.' }, rounds: [
      { calls: [{ name: 'demo', args: '{}', result: 'Older tool result' }] },
      { text: oldestAnswer.content, calls: [] },
    ] }, ...remainingHistory,
  ] } })).json();
  const compacted = await (await api('chats/long/compact-earlier', 'POST', { head: withHandoff.head, before: 42 })).json();
  assert.equal(compacted.changed, true);
  const archived = await (await api('chats/long?all=1')).json();
  assert.equal(archived.value.messages.length, 72);
  assert.deepEqual(archived.value.messages[0], oldestRequest);
  assert.deepEqual(archived.value.messages[1].contextFold, { upto: 1, complete: true });
  assert.equal(archived.value.messages[1].earlySummary, 'Saved earlier work.');
  assert.deepEqual(archived.value.messages.slice(42), persisted.value.messages.slice(42));
  const reminderMessage = 'Reminder to stretch and get some water';
  const requestsBeforeReminder = upstream.length;
  const reminderResult = await page.evaluate(async (message) => {
    const { callTool } = await import('/js/mcp.js');
    return callTool({ id: 'reminder-test', name: 'alarm__create_reminder',
      args: JSON.stringify({ message, schedule: { start_after: 2 } }) });
  }, reminderMessage);
  assert.equal(reminderResult.isError, false, reminderResult.content);
  const reminder = JSON.parse(reminderResult.content);
  assert.equal(reminder.type, 'reminder');
  assert.equal(reminder.target, 'long');
  assert.ok(reminder.next_run_at > Date.now());
  await eventually(async () => (await (await api('alarms')).json()).rows
    .some((row) => row.id === reminder.id && row.fireCount === 1 && row.enabled === false));
  const remindedChat = await (await api('chats/long')).json();
  assert.equal(remindedChat.value.messages.at(-1).content, reminderMessage);
  await page.locator('#thread').getByText(reminderMessage, { exact: true }).waitFor();
  assert.ok(!upstream.slice(requestsBeforeReminder).some((request) => !request.countsPrompt
    && request.messages.some(({ content }) => JSON.stringify(content)?.includes(reminderMessage))));
  await page.locator('#openAlarms').click();
  await page.locator('#reminderNew').click();
  await page.locator('#reminderMessage').fill('Reminder created from the Alarms panel');
  await page.locator('#reminderStart').fill('2h');
  await page.locator('#alarmSave').click();
  await page.locator('#alarmEdit').waitFor({ state: 'hidden' });
  await page.locator('#alarmList').getByText('Reminder created from the Alarms panel', { exact: false }).waitFor();
  const reminderFromPanel = (await (await api('alarms')).json()).rows
    .find((row) => row.message === 'Reminder created from the Alarms panel');
  assert.equal(reminderFromPanel.target, 'long');
  assert.ok(reminderFromPanel.startAt > Date.now() + 7100000);
  await page.locator('#alarmNew').click();
  await page.locator('#alarmName').fill('readiness-ui');
  await page.locator('#alarmTool').selectOption({ label: 'check' });
  await page.locator('#alarmArgsFields [data-arg-name="label"]').fill('test from schema');
  await page.locator('#alarmStart').fill('2h');
  await page.locator('#alarmTarget').selectOption('long');
  await page.locator('#alarmSave').click();
  await page.locator('#alarmEdit').waitFor({ state: 'hidden' });
  const monitorFromPanel = (await (await api('alarms')).json()).rows.find((row) => row.name === 'readiness-ui');
  assert.equal(monitorFromPanel.tool, 'demo__check');
  assert.deepEqual(monitorFromPanel.args, { label: 'test from schema' });
  await page.locator(`#alarmList [data-id="${monitorFromPanel.id}"] [data-act="edit"]`).click();
  assert.equal(await page.locator('#alarmTool').inputValue(), 'demo__check');
  assert.equal(await page.locator('#alarmArgsFields [data-arg-name="label"]').inputValue(), 'test from schema');
  await page.locator('#alarmCancel').click();
  assert.equal(monitorFromPanel.askAi, false);
  const requestsBeforeMonitor = upstream.length;
  const runFromPanel = await (await api(`alarms/${monitorFromPanel.id}/run`, 'POST', {})).json();
  assert.equal(runFromPanel.fired, true);
  const ranMonitor = (await (await api('alarms')).json()).rows.find((row) => row.id === monitorFromPanel.id);
  assert.equal(ranMonitor.lastRun, monitorFromPanel.lastRun);
  assert.equal(ranMonitor.startAt, monitorFromPanel.startAt);
  const monitoredChat = await (await api('chats/long')).json();
  assert.equal(monitoredChat.value.messages.at(-1).toolCalls[0].result, 'READY');
  assert.ok(!upstream.slice(requestsBeforeMonitor).some((request) => !request.countsPrompt
    && request.messages.some(({ content }) => JSON.stringify(content)?.includes('readiness-ui'))));
  await page.locator('[data-close="alarms"]').click();

  const futurePrompt = 'System prompt for future workspace chats';
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#systemPrompt').fill(futurePrompt);
  await page.locator('#settingsTabs [data-tab=general]').click();
  await page.locator('#compactMode').selectOption('strip');
  assert.equal(await page.locator('#settingsTabs [data-tab=tools]').count(), 0);
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentToolGroups [data-tool="demo__check"]').uncheck();
  await page.locator('#agentToolGroups [data-approval="demo__image"]').check();
  await page.locator('#agenticTurns').fill('4');
  await page.locator('#settingsTabs [data-tab=general]').click();
  await Promise.all([page.waitForEvent('domcontentloaded'), page.locator('#reloadApp').click()]);
  await page.locator('#thread').getByText(reminderMessage, { exact: true }).waitFor();
  const oldChat = (await (await api('chats/long')).json()).value;
  const workspacePrefs = await (await api('settings')).json();
  assert.equal(oldChat.requestSettings, undefined);
  assert.equal(oldChat.providerId, 'alt');
  assert.equal(oldChat.modelId, 'long-model');
  assert.equal(workspacePrefs.compactMode, 'strip');
  const legacyAgent = workspacePrefs.defaultAgentId;
  const legacyProfile = workspacePrefs.agents.find(({ id }) => id === legacyAgent);
  assert.equal(legacyProfile.systemPrompt, futurePrompt);
  assert.ok(legacyProfile.disabledTools.includes('demo__check'));
  assert.deepEqual(legacyProfile.approvalTools, ['demo__image']);
  assert.equal(legacyProfile.agenticTurns, 4);
  await page.locator('#newChat').click();
  await page.locator('#openSettings').click();
  assert.equal(await page.locator('#compactMode').inputValue(), 'strip');
  assert.equal(await page.locator('#systemPrompt').inputValue(), futurePrompt);

  await page.locator('#settingsTabs [data-tab=agent]').click();
  const createAgent = async (name, prompt, tool) => {
    await page.locator('#addAgent').click();
    await page.locator('#agentName').fill(name);
    await page.locator('#systemPrompt').fill(prompt);
    await page.locator('#systemPrompt').press('Tab');
    if (tool) await page.locator(`#agentToolGroups [data-tool="${tool}"]`).check();
    return page.locator('#agentProfile').inputValue();
  };
  const researchAgent = await createAgent('Research', 'Research profile prompt', 'demo__image');
  await page.locator('#agentToolGroups [data-tool="demo__check"]').check();
  await page.locator('#agentToolGroups [data-approval="demo__check"]').check();
  assert.equal(await page.locator('#agentToolGroups [data-approval="demo__image"]').isChecked(), false);
  await page.locator('#agenticTurns').fill('1');
  const writerAgent = await createAgent('Writer', 'Writer profile prompt');
  await page.locator('#agenticTurns').fill('1');
  await page.locator('#unlimitedTurns').check();
  assert.ok(await page.locator('#agenticTurns').isDisabled());
  await page.locator('#makeDefaultAgent').click();
  assert.ok(await page.locator('#makeDefaultAgent').isDisabled());
  await page.locator('#agentProfile').selectOption(legacyAgent);
  assert.ok(await page.locator('#makeDefaultAgent').isEnabled());
  assert.ok(await page.locator('#deleteAgent').isEnabled());
  await page.locator('#agentName').fill('General');
  await page.locator('#agentName').press('Tab');
  assert.equal(await page.locator(`#agentProfile option[value="${legacyAgent}"]`).textContent(), 'General');
  assert.equal(await page.locator(`#agentProfile option[value="${writerAgent}"]`).textContent(), 'Writer (default)');
  await page.locator('#closeSettings').click();
  assert.equal(await page.locator('#chatAgent').inputValue(), writerAgent);
  await eventually(async () => (await (await api('settings')).json()).defaultAgentId === writerAgent);

  const talkToAgent = async (id, prompt, tools) => {
    await page.locator('#chatAgent').selectOption(id);
    await page.locator('#input').fill('Ask ' + prompt);
    await page.locator('#input').press('Enter');
    await page.locator('#thread').getByText('Server reply', { exact: true }).waitFor();
    await page.locator('#btnSend').waitFor();
    const request = upstream.filter((item) => item.stream).at(-1);
    assert.equal(request.messages[0].content, prompt);
    assert.deepEqual(request.tools?.map((tool) => tool.function.name) || [], tools);
    return page.url();
  };
  const researchChat = await talkToAgent(researchAgent, 'Research profile prompt', ['demo__image', 'demo__check']);
  await page.locator('#newChat').click();
  assert.equal(await page.locator('#chatAgent').inputValue(), writerAgent);
  const writerChat = await talkToAgent(writerAgent, 'Writer profile prompt', []);
  assert.equal((await (await api('chats/' + new URL(writerChat).hash.slice(3))).json()).value.agentId, writerAgent);
  // A permission change must reach the next request in an existing chat.
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentProfile').selectOption(writerAgent);
  await page.locator('#agentToolGroups [data-tool="demo__image"]').check();
  await page.locator('#closeSettings').click();
  let resumeDiscovery, discoveryStarted;
  const discoveryBlocked = new Promise((resolve) => { discoveryStarted = resolve; });
  const discoveryGate = new Promise((resolve) => { resumeDiscovery = resolve; });
  await page.route('**/api/mcp/*/tools', async (route) => {
    discoveryStarted();
    await discoveryGate;
    await route.continue();
  });
  const refreshingTools = page.evaluate(() => import('/js/mcp.js').then((mcp) => mcp.loadMcp()));
  await discoveryBlocked;
  const beforeUpdatedTools = upstream.length;
  await page.locator('#input').fill('Use the newly enabled tool');
  await page.locator('#input').press('Enter');
  assert.equal(upstream.slice(beforeUpdatedTools).some((item) => item.stream), false);
  resumeDiscovery();
  await refreshingTools;
  await page.unroute('**/api/mcp/*/tools');
  await eventually(async () => upstream.slice(beforeUpdatedTools).some((item) => item.stream));
  assert.deepEqual(upstream.slice(beforeUpdatedTools).find((item) => item.stream).tools.map((tool) => tool.function.name), ['demo__image']);
  await page.locator('#btnSend').waitFor();
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentToolGroups [data-tool="demo__image"]').uncheck();
  await page.locator('#closeSettings').click();
  const beforeStorage = upstream.length;
  const beforeStorageDelta = deltas.length;
  await page.locator('#input').fill('Use storage after Stop');
  await page.locator('#input').press('Enter');
  await page.locator('#thread').getByText('Checking tools…', { exact: true }).waitFor();
  assert.deepEqual(deltas[beforeStorageDelta].data.toolNames || [], []);
  assert.deepEqual(upstream.slice(beforeStorage).find((request) => request.stream).tools || [], []);
  await page.locator('#btnStop').click();
  await page.locator('#btnSend').waitFor();
  await second.goto(writerChat);
  await second.reload();
  await second.waitForFunction((id) => document.querySelector('#chatAgent').value === id, writerAgent);
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentToolGroups [data-tool="demo__file_storage_command"]').check();
  await page.locator('#closeSettings').click();
  await page.getByRole('button', { name: 'Regenerate', exact: true }).last().click();
  const regenerated = await eventually(async () => upstream.slice(beforeStorage).filter((request) => request.stream)[1]);
  const regeneratedDelta = deltas[beforeStorageDelta + 1].data;
  assert.equal(regeneratedDelta.source.chatId, deltas[beforeStorageDelta].data.source.chatId);
  assert.deepEqual(regeneratedDelta.toolNames, ['demo__file_storage_command']);
  assert.equal(regenerated.messages.findLast(({ role }) => role === 'user').content, 'Use storage after Stop');
  assert.deepEqual(regenerated.tools.map((tool) => tool.function.name), ['demo__file_storage_command']);
  await page.locator('#btnSend').waitFor();
  const beforeOtherTab = upstream.length;
  await second.locator('#newChat').click();
  assert.equal(await second.locator('#chatAgent').inputValue(), writerAgent);
  await second.locator('#input').fill('Check storage from the already open tab');
  await second.locator('#input').press('Enter');
  const otherTabRequest = await eventually(async () => upstream.slice(beforeOtherTab).find((request) => request.stream));
  assert.deepEqual(otherTabRequest.tools.map((tool) => tool.function.name), ['demo__file_storage_command']);
  await second.locator('#btnSend').waitFor();
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentToolGroups [data-tool="demo__file_storage_command"]').uncheck();
  await page.locator('#closeSettings').click();
  await page.goto(new URL('#c=long', writerChat).href);
  await page.waitForFunction((id) => document.querySelector('#chatAgent').value === id, legacyAgent);
  await page.goto(researchChat);
  await page.waitForFunction((id) => document.querySelector('#chatAgent').value === id, researchAgent);
  const approvalChimes = () => page.evaluate(() => window.playedNotes.filter((frequency) => frequency === 440).length);
  const setNotificationSound = async (enabled) => {
    await page.locator('#openSettings').click();
    await page.locator('#settingsTabs [data-tab=general]').click();
    await page.locator('#notifySound').setChecked(enabled);
    await page.locator('#closeSettings').click();
  };
  for (const decision of ['Approve', 'Deny', 'Stop']) {
    const label = `approval-${decision}`;
    const before = upstream.length;
    if (decision === 'Deny') {
      await setNotificationSound(false);
      await delay(500); // let the preceding chime's cooldown expire before testing mute
    }
    const chimesBefore = await approvalChimes();
    await page.locator('#input').fill(`${decision} an agent tool`);
    await page.locator('#input').press('Enter');
    const approval = page.locator('.tool-approval');
    await approval.getByText('Approval required for demo__check').waitFor();
    assert.equal(await approvalChimes(), chimesBefore + (decision === 'Deny' ? 0 : 1));
    assert.ok((await approval.locator('pre').textContent()).includes(label));
    assert.equal(invoked.includes(label), false);
    const allowConversation = approval.getByRole('checkbox', { name: 'Allow in this conversation', exact: true });
    assert.equal(await allowConversation.isChecked(), false);
    if (decision !== 'Approve') await allowConversation.check();
    if (decision === 'Stop') await page.locator('#btnStop').click();
    else {
      await approval.getByRole('button', { name: decision === 'Approve' ? 'Approve once' : 'Deny', exact: true }).click();
      const nextRound = page.locator('.rounds-cap.ask').getByRole('button', { name: 'Continue 1 more' });
      await nextRound.click();
      const expected = decision === 'Approve' ? 'READY' : 'Approval was not granted for demo__check.';
      await eventually(async () => upstream.slice(before).some((request) => request.stream && request.messages.some(
        ({ tool_call_id, content }) => tool_call_id === label && content === expected)));
    }
    await page.locator('#btnSend').waitFor();
    assert.equal(await approval.count(), 0);
    assert.equal(invoked.filter((value) => value === label).length, decision === 'Approve' ? 1 : 0);
    if (decision === 'Deny') await setNotificationSound(true);
  }
  const sendApprovalCall = async (action) => {
    await page.locator('#input').fill(`${action} an agent tool`);
    await page.locator('#input').press('Enter');
  };
  const approval = page.locator('.tool-approval');
  const continueApprovalTurn = async () => {
    await page.locator('.rounds-cap.ask').getByRole('button', { name: 'Continue 1 more' }).click();
    await page.locator('#btnSend').waitFor();
  };
  await sendApprovalCall('Allow');
  await approval.getByRole('checkbox', { name: 'Allow in this conversation', exact: true }).check();
  await approval.getByRole('button', { name: 'Approve for this conversation' }).click();
  await continueApprovalTurn();
  assert.ok(invoked.includes('approval-Allow') && invoked.includes('approval-Allow-parallel'));
  await sendApprovalCall('Reuse');
  await continueApprovalTurn();
  assert.ok(invoked.includes('approval-Reuse'));

  await page.locator('#newChat').click();
  await page.locator('#chatAgent').selectOption(researchAgent);
  await sendApprovalCall('Isolate');
  await approval.getByText('Approval required for demo__check').waitFor();
  assert.equal(invoked.includes('approval-Isolate'), false);
  await page.locator('#btnStop').click();
  await page.locator('#btnSend').waitFor();
  const isolatedApprovalChat = page.url();

  await page.goto(researchChat);
  await page.reload();
  await page.waitForFunction((id) => document.querySelector('#chatAgent').value === id, researchAgent);
  await sendApprovalCall('Reload');
  await continueApprovalTurn();
  assert.ok(invoked.includes('approval-Reload'));
  assert.equal(await approvalChimes(), 0);

  await page.goto(isolatedApprovalChat);
  const beforeLiveUpdate = upstream.length;
  await page.locator('#input').fill('Update an agent tool');
  await page.locator('#input').press('Enter');
  const pendingApproval = page.locator('.tool-approval');
  await pendingApproval.getByText('Approval required for demo__check').waitFor();
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentProfile').selectOption(researchAgent);
  await page.locator('#agentToolGroups [data-tool="demo__check"]').uncheck();
  await page.locator('#agentToolGroups [data-tool="canvas__read"]').check();
  await page.locator('#closeSettings').click();
  await pendingApproval.getByRole('button', { name: 'Approve once', exact: true }).click();
  await page.locator('.rounds-cap.ask').getByRole('button', { name: 'Continue 1 more' }).click();
  const nextRound = await eventually(async () => upstream.slice(beforeLiveUpdate).find((request) => request.stream
    && request.messages.some(({ tool_call_id, content }) => tool_call_id === 'approval-Update'
      && content === 'Tool demo__check is unavailable to this agent.')));
  assert.deepEqual(nextRound.tools.map((tool) => tool.function.name), ['demo__image', 'canvas__read']);
  assert.equal(invoked.includes('approval-Update'), false);
  await page.locator('#btnSend').waitFor();
  await page.goto(writerChat);
  await page.waitForFunction((id) => document.querySelector('#chatAgent').value === id, writerAgent);
  const beforeRejectedTool = upstream.length;
  await page.locator('#input').fill('Try a tool outside the agent');
  await page.locator('#input').press('Enter');
  await eventually(async () => upstream.slice(beforeRejectedTool).some((request) => request.stream && request.messages.some(
    ({ tool_call_id, content }) => tool_call_id === 'agent-tool' && content === 'Tool demo__image is unavailable to this agent.')));
  await page.locator('#btnSend').waitFor();
  assert.equal(await page.locator('.rounds-cap.ask').count(), 0);
  await page.locator('#chatAgent').selectOption(researchAgent);
  await eventually(async () => (await (await api('chats/' + new URL(writerChat).hash.slice(3))).json()).value?.agentId === researchAgent);
  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=agent]').click();
  await page.locator('#agentProfile').selectOption(researchAgent);
  await page.locator('#systemPrompt').fill('Updated research profile prompt');
  await page.locator('#agentProfile').selectOption(writerAgent);
  assert.equal(await page.locator('#systemPrompt').inputValue(), 'Writer profile prompt');
  await page.locator('#agentProfile').selectOption(researchAgent);
  assert.equal(await page.locator('#systemPrompt').inputValue(), 'Updated research profile prompt');
  assert.ok(await page.locator('#agentToolGroups [data-tool="demo__image"]').isChecked());
  assert.ok(await page.locator('#agentToolGroups [data-approval="demo__check"]').isChecked());
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#deleteAgent').click();
  await page.locator('#closeSettings').click();
  assert.equal(await page.locator('#chatAgent').inputValue(), writerAgent);

  const clip = join(temp, 'upload.webm');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=32x32:rate=4',
    '-t', '1', '-c:v', 'libvpx', '-threads', '1', clip]);
  const uploadedData = 'data:video/webm;base64,' + readFileSync(clip).toString('base64');
  await page.evaluate(async () => {
    (await import('/js/state.js')).newChat();
    (await import('/js/settings.js')).chooseModel('alt', 'video-model');
  });
  const nativeUi = await page.evaluate(async () => {
    const { prov, capsOf, settings } = await import('/js/state.js');
    const p = prov();
    return { model: p.model, caps: capsOf(p), enabled: settings.sendOriginalVideo, hint: document.querySelector('#capsHint').textContent };
  });
  assert.match(nativeUi.hint, /Original video/, JSON.stringify(nativeUi));
  await page.locator('#filePick').setInputFiles(clip);
  await page.waitForFunction(async () => (await import('/js/state.js')).getPending()[0]?.framesDeferred);
  await page.locator('#input').fill('Use the uploaded video');
  await page.locator('#input').press('Enter');
  const videoStream = () => upstream.findLast((request) => request.stream && request.model === 'video-model');
  const nativeRequest = await eventually(async () => videoStream());
  const nativeParts = nativeRequest.messages.flatMap(({ content }) => Array.isArray(content) ? content : []);
  assert.deepEqual(nativeParts.filter(({ type }) => type !== 'text'), [{ type: 'video_url', video_url: { url: uploadedData } }]);
  await page.locator('#btnSend').waitFor();

  await page.locator('#openSettings').click();
  await page.locator('#settingsTabs [data-tab=media]').click();
  await page.locator('#videoFps').fill('1');
  await page.locator('#videoFps').press('Tab');
  await page.locator('#sendOriginalVideo').uncheck();
  await page.locator('#closeSettings').click();
  await page.locator('#capsHint').getByText('Video frames').waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#input').fill('Use the same attachment as frames');
  await page.locator('#input').press('Enter');
  const frameRequest = await eventually(async () => {
    const request = videoStream();
    return request !== nativeRequest && request;
  });
  const frameParts = frameRequest.messages.flatMap(({ content }) => Array.isArray(content) ? content : []);
  assert.equal(frameParts.some(({ type }) => type === 'video_url'), false);
  assert.match(frameParts.find(({ type }) => type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
  await page.locator('#btnSend').waitFor();

  await page.locator('#logout').click();
  await page.locator('#loginForm').waitFor({ state: 'visible' });
  assert.equal(await second.evaluate(async () => (await fetch('/api/chats')).status), 200);
  console.log('Workspace login, server alarm/canvas sync, preview and provider delta passed');
} finally {
  await browser?.close();
  if (server && server.exitCode == null) {
    server.kill();
    await once(server, 'exit');
  }
  finishSpeech();
  mock.close();
  rmSync(temp, { recursive: true, force: true });
}
