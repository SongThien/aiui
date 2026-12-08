import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'aiui-live-chat-'));
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Test chat' } }] }));
    return;
  }
  generations++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  send({ reasoning_content: 'Checking the answer.' });
  send({ content: 'First phrase. ' });
  await secondPhrase;
  send({ content: 'Second phrase. ' });
  markSecondWritten();
  await finalPhrase;
  send({ content: 'Final phrase.' });
  res.end('data: [DONE]\n\n');
});
const { promise: secondPhrase, resolve: releaseSecond } = Promise.withResolvers();
const { promise: secondWritten, resolve: markSecondWritten } = Promise.withResolvers();
const { promise: finalPhrase, resolve: releaseFinal } = Promise.withResolvers();
let generations = 0;
let app, browser;

try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const providerPath = join(dir, 'providers.json');
  writeFileSync(providerPath, JSON.stringify({ active: 'mock', providers: [{
    id: 'mock', name: 'Test', preset: 'custom', model: 'mock',
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
  }] }));
  app = spawn(process.execPath, ['server.js'], {
    cwd: join(import.meta.dirname, '..'),
    env: { ...process.env, AIUI_LEGACY_LOCAL: '0', HOST: '127.0.0.1', PORT: '0',
      AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'live-chat-test-password', AIUI_DATA: dir,
      AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: providerPath },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const origin = await new Promise((resolve, reject) => {
    let output = '';
    app.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (match) resolve(match[0]);
    });
    app.once('exit', (code) => reject(new Error('AIUI exited with code ' + code)));
  });
  function rejectUpgrade(headers, expectedStatus) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/api/live-chats', { headers, handshakeTimeout: 5000 });
      ws.on('error', reject);
      ws.on('open', () => { ws.terminate(); reject(new Error('Unexpected WebSocket connection')); });
      ws.on('unexpected-response', (_req, res) => {
        res.resume();
        try { assert.equal(res.statusCode, expectedStatus); resolve(); }
        catch (error) { reject(error); }
      });
    });
  }
  await rejectUpgrade({ Origin: origin }, 401);
  browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
  const session = await browser.newContext();
  await session.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const owner = await session.newPage();
  await owner.goto(origin);
  await owner.locator('#loginForm input[name=username]').fill('admin');
  await owner.locator('#loginForm input[name=password]').fill('live-chat-test-password');
  await owner.locator('#loginForm button').click();
  await owner.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  const cookies = (await session.cookies(origin)).map(({ name, value }) => name + '=' + value).join('; ');
  await rejectUpgrade({ Origin: 'https://other.example', Cookie: cookies }, 403);
  assert.equal((await session.request.get(origin + '/api/live-chats')).status(), 426);
  const blockLiveSocket = (page) => page.routeWebSocket('**/api/live-chats**', (route) => route.close({ code: 1008 }));
  const waiting = await session.newPage();
  await blockLiveSocket(waiting);
  await waiting.goto(origin);
  await waiting.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await owner.bringToFront();
  await owner.locator('#input').fill('Keep this running.');
  await owner.locator('#btnSend').click();
  await owner.getByText('First phrase.').waitFor();
  await waiting.bringToFront();
  await waiting.getByRole('button', { name: /^Open running chat: Keep this running/ }).click();
  await waiting.locator('#thread').getByText('Keep this running.', { exact: true }).waitFor();
  await waiting.getByText('First phrase.').waitFor();
  assert.equal(await waiting.locator('#btnSend').isDisabled(), true);

  await owner.bringToFront();
  // Let normal workspace polling run before closing the tab. It must leave
  // the server's checkpoint intact while the reply is still in flight.
  await delay(4500);

  const duplicate = await session.newPage();
  await duplicate.goto(owner.url());
  await duplicate.getByText('First phrase.').waitFor();
  assert.equal(await duplicate.locator('#btnSend').isDisabled(), true);
  const chatUrl = owner.url();
  await owner.close();
  await duplicate.close();
  await waiting.close();

  const reopened = await session.newPage();
  const liveSockets = [];
  reopened.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname === '/api/live-chats') liveSockets.push(socket);
  });
  await reopened.goto(chatUrl);
  await reopened.getByText('First phrase.').waitFor();
  await reopened.getByText('running on server', { exact: true }).waitFor();
  const historyOnly = await session.newPage();
  await blockLiveSocket(historyOnly);
  await historyOnly.goto(chatUrl);
  await historyOnly.locator('#thread').getByText('Keep this running.', { exact: true }).waitFor();

  await reopened.bringToFront();
  const run = reopened.locator('#thread details.run');
  const summary = run.locator(':scope > summary');
  const isOpen = () => run.evaluate((box) => box.open);
  assert.equal(await isOpen(), false, 'new run fold is closed by default');
  // Stand in for a long list of tool results that extends past the viewport.
  await reopened.addStyleTag({ content: '.run-inner { min-height: 120vh; }' });
  await summary.click();
  assert.equal(await isOpen(), true, 'clicking opens the live run fold');
  const atBottom = () => reopened.waitForFunction(() => {
    const thread = document.getElementById('thread');
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 4;
  });
  await atBottom();
  const reasoning = run.locator('details.thinking');
  assert.equal(await reasoning.evaluate((box) => box.open), true, 'opening follows the latest thinking');
  await reopened.evaluate(() => {
    window.firstRunNodes = ['.thread-inner', '.msg.assistant', '.run.live > summary', '.run.live .ticon i', '.run.live .thinking']
      .map((selector) => [selector, document.querySelector(selector)]);
  });
  assert.equal(liveSockets.length, 1);
  await session.setOffline(true);
  await reopened.waitForFunction(() => !navigator.onLine);
  if (!liveSockets[0].isClosed()) await liveSockets[0].waitForEvent('close', { timeout: 5000 });
  releaseSecond();
  await secondWritten;
  await session.setOffline(false);
  await reopened.getByText('First phrase. Second phrase.').waitFor();
  assert.equal(liveSockets.length, 2, 'network recovery reconnects the socket and restores current progress');
  assert.equal(await reopened.evaluate(() => window.firstRunNodes.every(
    ([selector, node]) => node?.isConnected && node === document.querySelector(selector)
  )), true, 'server progress updates the existing thread, run summary, spinner, and reasoning');
  assert.equal(await reasoning.evaluate((box) => box.open), true, 'the expanded reasoning stays open');
  assert.equal(await isOpen(), true, 'server progress keeps the live run fold open');
  await atBottom();
  await reopened.locator('#thread').evaluate((thread) => thread.scrollTo({ top: 0, behavior: 'instant' }));
  await reopened.locator('#scrollDown').click();
  await atBottom();
  releaseFinal();
  await reopened.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  await reopened.waitForFunction(() => !document.querySelector('#btnSend').disabled);
  assert.equal(await isOpen(), false, 'finishing closes the live run fold');
  await reopened.reload();
  await reopened.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  await historyOnly.bringToFront();
  await historyOnly.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  assert.equal(generations, 1);
  console.log('PASS  WebSocket authentication, offline reconnection, duplicate tab, and detached HTTP stream recovery');
} finally {
  releaseSecond();
  releaseFinal();
  await browser?.close();
  provider.close();
  if (app?.exitCode === null) {
    const exited = once(app, 'exit');
    app.kill();
    await Promise.race([exited, delay(1000)]);
  }
  rmSync(dir, { recursive: true, force: true });
}
