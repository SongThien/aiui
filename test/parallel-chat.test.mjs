import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'aiui-parallel-'));
const port = 8169;
const base = `http://127.0.0.1:${port}`;
const requests = new Map();
const upstream = createServer(async (req, res) => {
  if (!/^\/(alpha|beta)\/chat\/completions$/.test(req.url)) {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const prompt = body.messages.findLast((m) => m.role === 'user').content;
  requests.set(prompt, { req, res, body });
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Auxiliary reply' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Streaming ${prompt}` } }] })}\n\n`);
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const model = (id) => ({ id, manual: true, tools: false });
const provider = (id, models) => ({
  id, name: `${id} provider with a long display name`, preset: 'custom',
  baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}`, apiKey: id,
  useProxy: true, model: models[0].id, models,
});
const providers = [
  provider('alpha', [model('alpha-first'), model('alpha-second'), model('alpha-a-very-long-model-id-with-a-quantized-variant-q4_k_m')]),
  provider('beta', [model('beta-first')]),
];
writeFileSync(join(dir, 'providers.json'), JSON.stringify({ active: 'alpha', providers }));
const app = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), AIUI_DATA: dir,
    AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: join(dir, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let browser;
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/api/providers`).then((r) => r.ok).catch(() => false)) break;
    if (app.exitCode != null || i === 99) throw new Error('App server did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('aiui.hello', '1');
    if (!localStorage.getItem('aiui.settings')) localStorage.setItem('aiui.settings', '{"alwaysSidebar":true}');
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#popProvStrip .prov-pill').length === 2);

  const chooseReason = async (effort) => {
    await page.click('#reasonPill');
    await page.click(`#reasonPop [data-eff="${effort}"]`);
  };
  const openSampling = async () => {
    await page.click('#openSettings');
    await page.click('[data-tab="sampling"]');
  };
  const setSystemPrompt = async (value) => {
    await page.click('#openSettings');
    await page.click('[data-tab="agent"]');
    await page.fill('#systemPrompt', value);
    await page.press('#systemPrompt', 'Tab');
    await page.click('#closeSettings');
  };
  const send = async (prompt) => {
    await page.fill('#input', prompt);
    await page.click('#btnSend');
    await page.getByText(`Streaming ${prompt}`, { exact: true }).waitFor();
  };
  const openChat = (title) => page.locator('#chatList').getByRole('button', { name: title, exact: true }).click();
  const finish = (prompt) => {
    const { res } = requests.get(prompt);
    res.end('data: [DONE]\n\n');
  };

  await openSampling();
  assert.equal(await page.inputValue('#samplingMode'), 'provider');
  await page.selectOption('#samplingMode', 'custom');
  await page.fill('#temperature', '0');
  await page.press('#temperature', 'Tab');
  await page.fill('#min_p', '0');
  await page.press('#min_p', 'Tab');
  await page.fill('#maxTokens', '512');
  await page.press('#maxTokens', 'Tab');
  await page.uncheck('#autoSamplers');
  await page.check('#backend_sampling');
  await page.click('[data-tab="developer"]');
  await page.fill('#customJson', '{"top_p":0.8}');
  await page.press('#customJson', 'Tab');
  await page.click('#closeSettings');
  await chooseReason('high');
  await setSystemPrompt('System Alpha');
  await send('Chat A');
  const aUrl = page.url();
  await page.fill('#input', 'Unsent A');
  await page.locator('#filePick').setInputFiles({ name: 'draft-a.txt', mimeType: 'text/plain', buffer: Buffer.from('Only for A') });
  await page.locator('#attachments').getByText('draft-a.txt').waitFor();
  await page.click('#openModels');
  await page.selectOption('#mdlProv', 'beta');
  await page.fill('#mdlFilter', 'no results');
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  assert.equal(await page.inputValue('#mdlFilter'), '');
  assert.equal(await page.locator('#mdlList .mdl-row').count(), 1);
  await page.click('#mdlList .mdl-nm b');
  assert.equal(await page.locator('#models').isVisible(), true);
  await page.click('.sheet-head [data-close="models"]');
  assert.equal(await page.locator('#modelLabel').getAttribute('title'), 'alpha-first');

  await page.click('#newChat');
  assert.equal(await page.inputValue('#input'), '');
  assert.equal(await page.locator('#attachments .att').count(), 0);
  assert.equal(await page.locator('#btnSend').isVisible(), true);
  await page.click('#openModels');
  await page.click('#mdlList [data-id="alpha-second"] .mdl-use');
  await chooseReason('low');
  await setSystemPrompt('System B');
  await send('Chat B');
  assert.equal(await page.locator('#chatList .chat-running').count(), 2);
  assert.equal(requests.get('Chat A').res.writableEnded, false);
  assert.equal(requests.get('Chat B').res.writableEnded, false);
  const checkRequest = (prompt, modelId, effort, system, url) => {
    const { req, body } = requests.get(prompt);
    assert.equal(req.url, url);
    assert.equal(body.model, modelId);
    assert.equal(body.reasoning_effort, effort);
    assert.deepEqual(body.messages.map((m) => m.content), [system, prompt]);
  };
  checkRequest('Chat A', 'alpha-first', 'high', 'System Alpha', '/alpha/chat/completions');
  checkRequest('Chat B', 'alpha-second', 'low', 'System B', '/alpha/chat/completions');
  const customized = requests.get('Chat B').body;
  assert.equal(customized.temperature, 0);
  assert.equal(customized.min_p, 0);
  assert.equal(customized.max_tokens, 512);
  assert.equal(customized.top_p, 0.8);
  assert.equal(customized.backend_sampling, true);
  assert.ok(customized.samplers.length);
  assert.equal('top_k' in customized, false);
  await setSystemPrompt('System B next');
  await page.click('#modelPill');
  await page.click('#popSearchBtn');
  await page.fill('#modelSearch', 'second');
  await page.click('#modelPill');

  await openChat('Chat A');
  await page.click('#modelPill');
  assert.equal(await page.inputValue('#modelSearch'), '');
  assert.equal(await page.locator('#popProvStrip .active').getAttribute('data-prov'), 'alpha');
  assert.equal(await page.locator('#modelPopList .active').getAttribute('data-id'), 'alpha-first');
  await page.click('#modelPill');
  assert.equal(await page.inputValue('#input'), 'Unsent A');
  assert.equal(await page.locator('#attachments').getByText('draft-a.txt').count(), 1);
  assert.equal(await page.locator('#modelLabel').getAttribute('title'), 'alpha-first');
  assert.equal(await page.locator('#reasonLabel').textContent(), 'High');
  await page.getByText('Streaming Chat A', { exact: true }).waitFor();
  await page.fill('#input', '');
  await page.locator('#attachments .att .x').click();
  await page.click('#btnStop');
  await page.locator('#btnSend').waitFor();
  assert.equal(await page.locator('#chatList .chat-running').count(), 1);
  await openChat('Chat B');
  assert.equal(await page.locator('#btnStop').isVisible(), true);
  await page.getByText('Streaming Chat B', { exact: true }).waitFor();
  finish('Chat B');
  await page.locator('#btnSend').waitFor();

  // Change B's provider, then start its next request.
  await page.click('#openModels');
  await page.selectOption('#mdlProv', 'beta');
  await page.click('#mdlList .mdl-use');
  await send('B follows up');
  assert.equal(requests.get('B follows up').req.url, '/beta/chat/completions');
  assert.equal(requests.get('B follows up').body.model, 'beta-first');
  assert.equal(requests.get('B follows up').body.messages[0].content, 'System B next');
  finish('B follows up');
  await page.locator('#btnSend').waitFor();

  await openSampling();
  await page.selectOption('#samplingMode', 'provider');
  await page.click('#closeSettings');
  await send('Provider defaults');
  assert.deepEqual(Object.keys(requests.get('Provider defaults').body).sort(), ['messages', 'model', 'reasoning_effort', 'stream']);
  assert.equal(requests.get('Provider defaults').body.reasoning_effort, 'low');
  finish('Provider defaults');
  await page.locator('#btnSend').waitFor();
  const auxiliary = await page.evaluate(async () => {
    const { askOnce } = await import('/js/context.js');
    return askOnce([{ role: 'user', content: 'Auxiliary' }]);
  });
  assert.equal(auxiliary, 'Auxiliary reply');
  assert.deepEqual(Object.keys(requests.get('Auxiliary').body).sort(), ['messages', 'model', 'stream']);
  await openSampling();
  await page.selectOption('#samplingMode', 'custom');
  assert.equal(await page.inputValue('#temperature'), '0');
  assert.equal(await page.inputValue('#maxTokens'), '512');
  await page.click('#closeSettings');
  // Wait for the debounced history write before reloading A by its URL.
  await page.waitForFunction(async () => {
    const { chats } = await import('/js/state.js');
    const db = await new Promise((resolve) => {
      const req = indexedDB.open('aiui', 1);
      req.onsuccess = () => resolve(req.result);
    });
    return new Promise((resolve) => {
      const req = db.transaction('chats').objectStore('chats').get(chats[0].id);
      req.onsuccess = () => { db.close(); resolve(req.result?.reasoningEffort === 'low' && req.result?.modelId === 'beta-first'); };
    });
  });
  await page.goto(aUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('modelLabel').title === 'alpha-first');
  assert.equal(await page.locator('#reasonLabel').textContent(), 'High');
  assert.equal(await page.getByText('Streaming Chat A', { exact: true }).count(), 1);
  await page.click('#openSettings');
  assert.equal(await page.inputValue('#systemPrompt'), 'System B next');
  await page.click('#closeSettings');

  await page.setViewportSize({ width: 320, height: 640 });
  assert.equal(await page.locator('.composer-bar').evaluate((bar) => {
    const agent = bar.querySelector('#chatAgent').getBoundingClientRect();
    const send = bar.querySelector('#btnSend').getBoundingClientRect();
    return agent.width >= 24 && send.right <= bar.getBoundingClientRect().right;
  }), true);
  assert.equal(await page.locator('#topbar').evaluate((bar) => {
    const centers = [...bar.children].map((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    return Math.max(...centers) - Math.min(...centers) < 2;
  }), true);
  await page.click('#openSidebar');
  await page.click('#openModels');
  await page.selectOption('#mdlProv', 'alpha');
  await page.fill('#mdlFilter', 'alpha');
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  assert.equal(await page.locator('#mdlList .mdl-row').count(), 3);
  assert.equal(await page.locator('#models').evaluate((el) => {
    const action = el.querySelector('.mdl-use').getBoundingClientRect();
    const footer = el.querySelector('.sheet-foot').getBoundingClientRect();
    return el.scrollWidth <= innerWidth && action.right <= innerWidth && action.height >= 40 && footer.bottom <= innerHeight;
  }), true);
  await page.click('.sheet-head [data-close="models"]');
  await page.click('#openSidebar');
  await openChat('Chat B');
  assert.equal(await page.locator('#scrim').isVisible(), false);
  await page.waitForFunction(() => document.getElementById('modelLabel').title === 'beta-first');
  assert.deepEqual(errors, []);
  console.log('PASS  Concurrent streams, shared settings, per-chat model and reasoning, targeted Stop and Manage Models');
} finally {
  await browser?.close();
  upstream.closeAllConnections();
  upstream.close();
  app.kill();
  rmSync(dir, { recursive: true, force: true });
}
