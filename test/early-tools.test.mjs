import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createToolQueue } from '../js/tool-queue.mjs';

const approval = Promise.withResolvers();
const firstResult = Promise.withResolvers();
const secondStarted = Promise.withResolvers();
const phases = [];
const calls = ['first', 'second'].map((name) => ({ id: name, name, args: '{}' }));
const queue = createToolQueue({
  parallel: true, early: true, signal: new AbortController().signal,
  canStart: () => true, include: () => true,
  approve: (call) => call === calls[0] ? approval.promise : undefined,
  async execute(call, begin) {
    begin();
    if (call === calls[0]) return firstResult.promise;
    secondStarted.resolve();
    return { content: 'Second result' };
  },
  update: (call) => phases.push([call.name, call.phase]),
});
queue.stream(new Map(calls.entries()));
assert.deepEqual(phases, [['first', 'queued'], ['second', 'queued']]);
approval.resolve();
await secondStarted.promise;
assert.deepEqual(phases.slice(2, 4), [['first', 'running'], ['second', 'running']]);
assert.equal(calls[0].result, undefined, 'parallel tools can start after an earlier tool starts');
firstResult.resolve({ content: 'First result' });
queue.finish(calls);
await queue.settle();
assert.deepEqual(queue.calls.map((call) => call.result), ['First result', 'Second result']);

const dir = mkdtempSync(join(tmpdir(), 'aiui-early-tools-'));
const inputComplete = Promise.withResolvers();
const approvalsChecked = Promise.withResolvers();
const done = Promise.withResolvers();
const optedOutDone = Promise.withResolvers();
const drop = Promise.withResolvers();
let droppedRequests = 0;
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { stream, messages } = JSON.parse(Buffer.concat(chunks));
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ choices: [{ message: { content: 'Test chat' } }] }));
  }
  const prompt = messages.findLast((message) => message.role === 'user').content;
  const optedOut = prompt === 'Wait until the stream ends.';
  const newToolResult = messages.some(({ tool_call_id }) => tool_call_id === (optedOut ? 'late_edit' : 'early_create'));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  if (prompt === 'Disconnect after a tool runs.') {
    droppedRequests++;
    send({ tool_calls: [{ index: 0, id: 'drop_edit', function: {
      name: 'canvas__edit', arguments: '{"find":"late","replace":"retained"}',
    } }] });
    await drop.promise;
    res.destroy();
    return;
  }
  if (newToolResult) send({ content: optedOut ? 'Delayed tool completed.' : 'Both tools completed.' });
  else if (optedOut) {
    send({ tool_calls: [{ index: 0, id: 'late_edit', function: {
      name: 'canvas__edit', arguments: '{"find":"second","replace":"late"}',
    } }] });
    await optedOutDone.promise;
  } else {
    send({ tool_calls: [{ index: 0, id: 'early_create', function: {
      name: 'canvas__create', arguments: '{"content":"first"',
    } }, { index: 1, id: 'early_edit', function: {
      name: 'canvas__edit', arguments: '{"find":"first","replace":"second"}',
    } }] });
    await inputComplete.promise;
    send({ tool_calls: [{ index: 0, function: { arguments: '}' } }] });
    await approvalsChecked.promise;
    send({ reasoning_content: 'Approval gate checked.' });
    await done.promise;
  }
  res.end('data: [DONE]\n\n');
});

let app, browser;
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const providers = join(dir, 'providers.json');
  writeFileSync(providers, JSON.stringify({ active: 'mock', providers: [{
    id: 'mock', name: 'Mock', model: 'mock', preset: 'custom', supportsTools: true,
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
  }] }));
  app = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', AIUI_LEGACY_LOCAL: '0', AIUI_PASSWORD: 'tool-queue-test',
      AIUI_DATA: dir, AIUI_PROVIDERS: providers, AIUI_MCP: join(dir, 'mcp.json') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const origin = await new Promise((resolve, reject) => {
    let stdout = '';
    app.stdout.on('data', (bytes) => {
      stdout += bytes;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout);
      if (match) resolve(match[0]);
    });
    app.once('exit', (code) => reject(new Error('AIUI exited with code ' + code)));
  });
  browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(origin);
  await page.locator('#loginForm input[name=username]').fill('admin');
  await page.locator('#loginForm input[name=password]').fill('tool-queue-test');
  await page.locator('#loginForm button').click();
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  const settingsPath = origin + '/api/settings';
  const settings = await (await page.request.get(settingsPath)).json();
  const put = (prefs) => page.request.put(settingsPath, { data: prefs });
  assert((await put({ ...settings, approvalTools: ['canvas__create'] })).ok());
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  assert.equal(await page.locator('#earlyParallelTools').isChecked(), true);
  await page.locator('#input').fill('Run early in order.');
  await page.locator('#btnSend').click();
  const badges = page.locator('.run.live .tool-item .badge');
  await badges.nth(1).waitFor({ state: 'attached' });
  assert.deepEqual(await badges.allTextContents(), ['preparing', 'preparing']);
  const chatId = /#c=(\w+)/.exec(page.url())[1];
  const canvas = async () => (await (await page.request.get(origin + '/api/canvas/' + chatId)).json()).value?.content;
  assert.equal(await canvas(), undefined, 'the later complete call cannot overtake incomplete input');
  inputComplete.resolve();
  const prompt = page.locator('.tool-approval');
  await prompt.getByRole('button', { name: 'Approve once' }).waitFor();
  approvalsChecked.resolve();
  await page.getByText('Approval gate checked.', { exact: true }).first().waitFor({ state: 'attached' });
  assert.equal(await canvas(), undefined, 'the later call cannot overtake approval');
  assert.deepEqual(await badges.allTextContents(), ['preparing', 'preparing']);
  await prompt.getByRole('button', { name: 'Approve once' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.run.live .tool-item .badge')].map((b) => b.textContent).join(',') === 'ok,ok');
  assert.equal(await canvas(), 'second', 'tools ran in order before the provider finished streaming');
  done.resolve();
  await page.getByText('Both tools completed.', { exact: true }).waitFor();
  await page.locator('#openSettings').click();
  await page.locator('[data-tab="agentic"]').click();
  const savedPreference = page.waitForResponse((response) => response.url() === settingsPath
    && response.request().method() === 'PUT' && response.request().postDataJSON().earlyParallelTools === false);
  await page.locator('#earlyParallelTools').uncheck();
  assert((await savedPreference).ok());
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  assert.equal(await page.locator('#earlyParallelTools').isChecked(), false);
  await page.locator('#input').fill('Wait until the stream ends.');
  await page.locator('#btnSend').click();
  await badges.first().waitFor({ state: 'attached' });
  assert.deepEqual(await badges.allTextContents(), ['preparing']);
  assert.equal(await canvas(), 'second');
  optedOutDone.resolve();
  await page.getByText('Delayed tool completed.', { exact: true }).waitFor();
  assert.equal(await canvas(), 'late');
  const currentSettings = await (await page.request.get(settingsPath)).json();
  assert((await put({ ...currentSettings, earlyParallelTools: true })).ok());
  await page.locator('#input').fill('Disconnect after a tool runs.');
  await page.locator('#btnSend').click();
  await page.waitForFunction(() => document.querySelector('.run.live .tool-item .badge')?.textContent === 'ok');
  drop.resolve();
  await page.locator('.run.live').waitFor({ state: 'detached' });
  const saved = (await (await page.request.get(origin + '/api/chats/' + chatId)).json()).value.messages.at(-1);
  assert.equal(saved.aborted, true);
  assert.equal(saved.toolCalls[0].id, 'drop_edit');
  assert.equal(saved.toolCalls[0].isError, false);
  assert.equal(await canvas(), 'retained');
  assert.equal(droppedRequests, 1, 'a stream with an executed call is never replayed');
  console.log('PASS  Early tools respect order and approval, honor the opt-out, and keep results after a disconnect');
} finally {
  inputComplete.resolve();
  approvalsChecked.resolve();
  done.resolve();
  optedOutDone.resolve();
  drop.resolve();
  await browser?.close();
  app?.kill();
  provider.closeAllConnections();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}
