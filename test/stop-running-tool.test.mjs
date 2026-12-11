import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'aiui-stop-tool-'));
let rounds = 0;
const provider = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: 'Test' } }] })); }
  rounds++;
  const calls = body.messages.filter(m => m.role === 'tool').length;
  const name = calls ? 'canvas__render' : 'canvas__create';
  const args = calls ? { settleMs: 20000 } : { content: '<h1>Ready</h1><script>console.log("started")</script>' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call' + rounds, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
let app, browser;
try {
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const providers = join(dir, 'providers.json');
  writeFileSync(providers, JSON.stringify({ active: 'mock', providers: [{ id: 'mock', name: 'Test', preset: 'custom', model: 'mock', baseUrl: `http://127.0.0.1:${provider.address().port}/v1` }] }));
  app = spawn(process.execPath, ['server.js'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, AIUI_LEGACY_LOCAL: '0', HOST: '127.0.0.1', PORT: '0', AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'stop-tool-test', AIUI_DATA: dir, AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: providers }, stdio: ['ignore', 'pipe', 'inherit'] });
  const origin = await new Promise((resolve, reject) => { let output = ''; app.stdout.on('data', chunk => { output += chunk; const m = /http:\/\/127\.0\.0\.1:\d+/.exec(output); if (m) resolve(m[0]); }); app.once('exit', code => reject(new Error('Server exited: ' + code))); });
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {});
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(origin);
  await page.locator('#loginForm input[name=username]').fill('admin');
  await page.locator('#loginForm input[name=password]').fill('stop-tool-test');
  await page.locator('#loginForm button').click();
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await page.locator('#input').fill('Render a canvas');
  await page.locator('#btnSend').click();
  const renderTool = page.locator('.run.live .tool-item').filter({ hasText: 'canvas__render' });
  await renderTool.waitFor({ state: 'attached' });
  assert.equal(await page.locator('iframe[sandbox="allow-scripts"]').count(), 0, 'server rendering does not open a capture frame in the chat page');
  const start = Date.now();
  await page.locator('#btnStop').click();
  await page.waitForFunction(() => !document.querySelector('#btnSend').classList.contains('hidden'), null, { timeout: 5000 });
  assert.ok(Date.now() - start < 5000, 'Stop does not wait for the 20-second capture');
  const message = await page.evaluate(async () => (await import('/js/state.js')).chat().messages.at(-1));
  assert.equal(message.aborted, true);
  assert.equal(message.toolCalls.find(call => call.name === 'canvas__render')?.result, 'Stopped.');
  assert.equal(rounds, 2, 'no further model call after Stop');
  console.log('Stop interrupts a running canvas render and records the stopped tool.');

  await page.locator('#newChat').click();
  await page.locator('#input').fill('Render in a second chat');
  await page.locator('#btnSend').click();
  await renderTool.waitFor({ state: 'attached' });
  const url = page.url();
  const otherContext = await browser.newContext();
  await otherContext.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const other = await otherContext.newPage();
  await other.goto(url);
  await other.locator('#loginForm input[name=username]').fill('admin');
  await other.locator('#loginForm input[name=password]').fill('stop-tool-test');
  await other.locator('#loginForm button').click();
  await other.getByText('running on server', { exact: true }).waitFor();
  await other.locator('#btnStop').click();
  await page.waitForFunction(() => !document.querySelector('#btnSend').classList.contains('hidden'), null, { timeout: 5000 });
  const remotelyStopped = await page.evaluate(async () => (await import('/js/state.js')).chat().messages.at(-1));
  assert.equal(remotelyStopped.aborted, true);
  assert.equal(remotelyStopped.toolCalls.find(call => call.name === 'canvas__render')?.result, 'Stopped.');
  console.log('Stop from a separate browser session interrupts the tool in its owner.');
  await otherContext.close();
} finally {
  await browser?.close(); app?.kill(); provider.closeAllConnections(); provider.close();
  rmSync(dir, { recursive: true, force: true });
}
