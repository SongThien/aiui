import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'aiui-delegate-'));
const requests = [];
const sampleArgs = { agent: 'hidden', task: 'line one\nline two <b>plain text</b>', options: { enabled: false, count: 0 } };
let stopping = false, disconnected = 0;
let rightResponse;
const tool = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  res.setHeader('Content-Type', 'application/json');
  if (!body.stream) return res.end(JSON.stringify({ input_tokens: 120 }));
  requests.push(body);
  if (stopping && body.model === 'worker') {
    if (JSON.stringify(body.messages).includes('wait right')) rightResponse = res;
    res.on('close', () => { disconnected++; });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"Inspecting pixels"}}],"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\n');
    return;
  }
  const step = requests.filter(r => r.model === 'mock').length;
  const uri = JSON.stringify(body.messages).match(/aiui-media:\/\/[\w-]+/)?.[0];
  const calls = stopping && body.messages.at(-1).role === 'tool' ? [tool('submit_answer', { answer: 'Sibling finished.' })]
    : stopping ? ['left', 'right'].map(id => tool('agent', { agent: 'worker', task: 'wait ' + id, media: [uri] }, id))
    : body.model === 'worker' ? [tool('submit_answer', { answer: 'worker answer\nsecond line' })]
    : step === 1 ? [tool('list_available_agents', {})]
    : step === 2 ? [tool('agent', { agent: 'hidden', task: 'denied' }, 'denied'),
      tool('agent', sampleArgs, 'sample'),
      tool('agent', { agent: 'worker', task: 'bad', media: ['https://invalid.example'] }, 'bad'),
      tool('agent', { agent: 'worker', task: 'inspect', media: [uri] })]
    : [tool('submit_answer', { answer: 'Parent finished.' })];
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', tool_calls: calls }, finish_reason: 'tool_calls' }] }));
});
let app, browser;
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const path = join(dir, 'providers.json');
  writeFileSync(path, JSON.stringify({ active: 'mock', providers: [{ id: 'mock', name: 'Mock', model: 'mock',
    models: ['mock', 'worker'].map(id => ({ id, manual: true, tools: true, vision: true })),
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1' }] }));
  app = spawn(process.execPath, ['server.js'], { windowsHide: true, env: { ...process.env,
    HOST: '127.0.0.1', PORT: '0', AIUI_LEGACY_LOCAL: '0', AIUI_DATA: dir, AIUI_PROVIDERS: path,
    AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'delegation-test-password', AIUI_MCP: join(dir, 'mcp.json') },
    stdio: ['ignore', 'pipe', 'inherit'] });
  const origin = await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.once('exit', () => reject(Error('Server exited')));
    app.stdout.on('data', chunk => {
      const url = /http:\/\/127.0.0.1:\d+/.exec(chunk);
      if (url) resolve(url[0]);
    });
  });
  browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', console.error);
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(origin);
  await page.fill('[name=username]', 'admin');
  await page.fill('[name=password]', 'delegation-test-password');
  await page.click('#loginForm button');
  await page.waitForSelector('#openSettings');
  const settings = { compactMode: 'submit', parallelTools: true, imageStore: 'original', titleMode: 'first', defaultAgentId: 'parent', agents: [
    { id: 'parent', name: 'Parent', systemPrompt: 'Parent secret' },
    { id: 'worker', name: 'Worker', description: 'Looks at images', systemPrompt: 'Worker only', delegateProvider: 'mock', delegateModel: 'worker',
      delegationEnabled: true, subAgents: ['hidden'] },
    { id: 'hidden', name: 'Hidden' },
  ] };
  const response = await page.request.put(origin + '/api/settings', { data: settings });
  assert.ok(response.ok());
  await page.reload();
  await page.click('#openSettings');
  await page.click('[data-tab=agent]');
  await page.click('#delegationSettings summary');
  await page.check('#delegationEnabled');
  await page.check('#subAgents input[value=worker]');
  await page.click('#saveAllSettings');
  await page.click('#closeSettings');
  await page.reload();
  await page.setInputFiles('#filePick', { name: 'dot.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
  await page.fill('#input', 'Private parent history');
  await page.click('#btnSend');
  await page.getByText('Parent finished.', { exact: true }).first().waitFor();
  const [first, second, child, final] = requests;
  assert.deepEqual(first.tools.map(t => t.function.name).sort(), ['agent', 'list_available_agents', 'submit_answer']);
  assert.ok(!JSON.stringify(first.tools).includes('Looks at images'));
  assert.deepEqual(JSON.parse(second.messages.at(-1).content), [{ id: 'worker', name: 'Worker', description: 'Looks at images' }]);
  assert.equal(child.model, 'worker');
  assert.equal(child.messages[0].content.startsWith('Worker only'), true);
  assert.ok(!JSON.stringify(child.messages).includes('Private parent'));
  assert.deepEqual(child.tools.map(t => t.function.name), ['submit_answer']);
  assert.ok(child.messages[1].content.some(p => p.image_url?.url.startsWith('data:image/')));
  const results = final.messages.filter(m => m.role === 'tool').slice(-4);
  results.splice(1, 1);
  assert.match(results[0].content, /Agent unavailable/);
  assert.match(results[1].content, /available aiui-media/);
  assert.equal(JSON.parse(results[2].content).answer, 'worker answer\nsecond line');
  const output = page.locator('.tool-output').filter({ hasText: 'worker answer' }).first();
  await output.evaluate(el => {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
  });
  const answerField = output.locator('.param-text').filter({ hasText: 'worker answer' });
  assert.equal(await answerField.innerText(), 'worker answer\nsecond line');
  await output.locator('.output-json summary').first().click();
  assert.ok(!await answerField.isVisible());
  await output.getByRole('button', { name: 'Raw' }).click();
  assert.equal(await output.locator('pre').innerText(), results[2].content);
  await output.getByRole('button', { name: 'View' }).click();
  assert.ok(!await answerField.isVisible());
  await output.locator('.output-json summary').first().click();
  assert.ok(await answerField.isVisible());
  const list = page.locator('.tool-output').filter({ hasText: 'Array [1]' }).first();
  await list.evaluate(el => {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
  });
  await list.locator('.tool-param summary').first().click();
  await list.getByText('Looks at images', { exact: true }).waitFor();
  const input = page.locator('.tool-input').filter({ hasText: 'line one' }).first();
  await input.evaluate(el => {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
  });
  assert.deepEqual(await input.locator('.tool-param > code').allTextContents(), Object.keys(sampleArgs));
  assert.equal(await input.locator('.param-text').last().innerText(), sampleArgs.task);
  assert.equal(await input.locator('b').count(), 0);
  await input.locator('details summary').click();
  await input.locator('details pre').waitFor();
  assert.deepEqual(JSON.parse(await input.locator('details pre').innerText()), sampleArgs.options);
  await input.getByRole('button', { name: 'Raw' }).click();
  assert.equal(await input.locator('pre').innerText(), JSON.stringify(sampleArgs));
  await input.getByRole('button', { name: 'View' }).click();
  assert.ok(await input.locator('details pre').isVisible());
  await input.locator('details summary').click();
  assert.ok(!await input.locator('details pre').isVisible());
  await page.reload();
  const archive = page.locator('.tool-item .inspect-agent').first();
  await archive.waitFor({ state: 'attached' });
  await page.getByText('Parent finished.', { exact: true }).first().waitFor();
  await page.locator('details.run:not([open]) > summary').first().click();
  await archive.click();
  const history = page.locator('.agent-inspector');
  await history.getByText('Completed', { exact: true }).waitFor();
  await history.getByText('worker answer', { exact: false }).waitFor();
  assert.ok(!await history.getByText('Stop agent').isVisible());
  await history.getByText('Context', { exact: true }).click();
  await history.getByText('Worker only', { exact: false }).waitFor();
  await history.locator('img').waitFor();
  await history.getByLabel('Close inspector').click();
  stopping = true;
  await page.fill('#input', 'Stop child');
  await page.click('#btnSend');
  await page.locator('.tool-item .kv.out pre').filter({ hasText: 'Round 1' }).first().waitFor({ state: 'attached' });
  const buttons = page.locator('.run.live .tool-item .inspect-agent');
  await buttons.nth(1).waitFor({ state: 'attached' });
  await buttons.first().evaluate(el => el.closest('.run').open = true);
  await buttons.first().click();
  const panel = page.locator('.agent-inspector');
  await panel.getByText('Inspecting pixels').waitFor();
  await panel.getByText('Context', { exact: true }).click();
  await panel.getByText('Worker only', { exact: false }).waitFor();
  await panel.getByText('wait left').waitFor();
  await panel.locator('img').waitFor();
  await panel.getByText('Stats').click();
  await panel.getByText('worker', { exact: true }).first().waitFor();
  await panel.getByText('100', { exact: true }).waitFor();
  await panel.getByText('Stop agent').click();
  await panel.getByText('Stopped', { exact: true }).waitFor();
  assert.equal(disconnected, 1, 'Only the selected child stopped');
  await panel.getByLabel('Close inspector').click();
  await buttons.nth(1).click();
  await panel.getByText('Context', { exact: true }).click();
  await panel.getByText('wait right').waitFor();
  await panel.getByText('Activity').click();
  const answer = tool('submit_answer', { answer: 'Right agent completed' });
  rightResponse.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [answer] } }] }) + '\n\n');
  await panel.getByText('Right agent completed', { exact: true }).waitFor();
  rightResponse.end('data: [DONE]\n\n');
  await panel.getByText('Completed', { exact: true }).waitFor();
  await page.getByText('Sibling finished.', { exact: true }).first().waitFor();
  assert.match(JSON.stringify(requests.at(-1).messages), /Right agent completed/);
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes('Worker only'));
  await panel.getByLabel('Close inspector').click();
  await page.fill('#input', 'Stop all');
  await page.click('#btnSend');
  await buttons.nth(1).waitFor({ state: 'attached' });
  await page.click('#btnStop');
  for (let i = 0; disconnected !== 4 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(disconnected, 4, 'Parent Stop cancels remaining child provider requests');
  console.log('PASS  Agent allowlist, discovery, isolated child model, media and result');
} catch (error) {
  console.error(requests.map(r => [r.model, r.tools?.map(t => t.function.name), JSON.stringify(r.messages.at(-1)).slice(0, 250)]));
  if (browser) console.error((await browser.contexts()[0].pages()[0].locator('body').innerText()).slice(0, 900));
  throw error;
} finally {
  await browser?.close();
  if (app?.pid && app.exitCode == null) { app.kill(); await once(app, 'exit'); }
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}
