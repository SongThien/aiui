import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'aiui-remote-stop-'));
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Test chat' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (request.messages.at(-1)?.content === 'Stream a long reply') {
    const frame = 'data: ' + JSON.stringify({
      id: 'chatcmpl-' + 'a'.repeat(40), object: 'chat.completion.chunk', created: 1797091200,
      model: 'large-context-provider/' + 'b'.repeat(90), system_fingerprint: 'fp_' + 'c'.repeat(20),
      choices: [{ index: 0, delta: { reasoning_content: 'abcd' }, finish_reason: null }],
    }) + '\n\n';
    const frames = 44_000;
    assert(Buffer.byteLength(frame) * frames > 12 * 1024 * 1024);
    return res.end(frame.repeat(frames) + 'data: ' + JSON.stringify({
      choices: [{ delta: { content: 'Finished the long reply.' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
  }
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Partial answer' } }] }) + '\n\n');
});
let app, browser;
try {
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const providers = join(dir, 'providers.json');
  writeFileSync(providers, JSON.stringify({ active: 'mock', providers: [{ id: 'mock', name: 'Test', preset: 'custom', model: 'mock', baseUrl: `http://127.0.0.1:${provider.address().port}/v1` }] }));
  app = spawn(process.execPath, ['server.js'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, AIUI_LEGACY_LOCAL: '0', HOST: '127.0.0.1', PORT: '0', AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'remote-stop-test', AIUI_DATA: dir, AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: providers }, stdio: ['ignore', 'pipe', 'inherit'] });
  const origin = await new Promise((resolve, reject) => {
    let output = '';
    app.stdout.on('data', chunk => { output += chunk; const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output); if (match) resolve(match[0]); });
    app.once('exit', code => reject(new Error('Server exited: ' + code)));
  });
  browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const owner = await context.newPage();
  await owner.goto(origin);
  await owner.locator('#loginForm input[name=username]').fill('admin');
  await owner.locator('#loginForm input[name=password]').fill('remote-stop-test');
  await owner.locator('#loginForm button').click();
  await owner.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await owner.locator('#input').fill('Stop this');
  await owner.locator('#btnSend').click();
  await owner.getByText('Partial answer').waitFor();
  const url = owner.url();
  await owner.close();
  const follower = await context.newPage();
  await follower.goto(url);
  const dots = follower.locator('#thread .msg-body > .typing');
  await dots.waitFor();
  await follower.locator('#btnStop').click();
  await follower.waitForFunction(() => !document.querySelector('#btnSend').disabled && !document.querySelector('#btnSend').classList.contains('hidden'));
  await dots.waitFor({ state: 'detached' });
  await follower.getByText('Partial answer').waitFor();
  const saved = await follower.evaluate(async () => {
    const state = await import('/js/state.js');
    return state.chat().messages.at(-1);
  });
  assert.equal(saved.aborted, true);
  assert.match(saved.content, /Partial answer/);
  console.log('Remote stop ends the server run and retains the partial answer.');

  await follower.locator('#newChat').click();
  await follower.locator('#input').fill('Stream a long reply');
  await follower.locator('#btnSend').click();
  await follower.getByText('Finished the long reply.', { exact: true }).waitFor();
  await follower.locator('#btnSend').waitFor();
  const longReply = await follower.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const reply = chat().messages.at(-1);
    return { content: reply.content, reasoningLength: reply.rounds[0].think.length, runError: reply.runError };
  });
  assert.equal(longReply.content, 'Finished the long reply.');
  assert.equal(longReply.reasoningLength, 44_000 * 4);
  assert.equal(longReply.runError, undefined);
  console.log('Hosted streaming retains decoded output when SSE framing exceeds 12 MiB.');
} finally {
  await browser?.close();
  app?.kill(); provider.closeAllConnections(); provider.close();
  rmSync(dir, { recursive: true, force: true });
}
