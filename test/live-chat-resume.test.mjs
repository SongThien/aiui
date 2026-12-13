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
import { agentFor, normalizeAgentSettings } from '../js/agents.mjs';
import { replayChat, SUMMARIZE_NUDGE } from '../js/prompt-data.mjs';
import { applyToolCompaction, planToolCompaction } from '../js/compaction-policy.mjs';

{
  const prefs = { systemPrompt: '', compactMode: 'submit', compactRounds: 5 };
  const images = ['keep', 'forget', 'latest'].map((id) => 'aiui-media://' + id);
  const assistant = { role: 'assistant', rounds: images.map((url, index) => ({
    calls: [{ id: `call_${index}`, name: 'canvas__render', args: '{}', result: url, images: [url] }],
  })) };
  const chat = { messages: [{ role: 'user', content: 'Inspect the layout' }, assistant] };
  const replayImages = (vision) => replayChat(chat, prefs, { vision, tools: true })
    .flatMap(({ content }) => Array.isArray(content) ? content : [])
    .filter(({ type }) => type === 'image_url').map(({ image_url }) => image_url.url);
  assert.deepEqual(replayImages(true), images);
  const plan = planToolCompaction(assistant, prefs, { required: true });
  assert.equal(plan.upto, 2, 'the compaction threshold can override the configured raw round count');
  applyToolCompaction(assistant, plan, `Keep inspecting ${images[0]}.`);
  assert.deepEqual(replayImages(true), [images[0], images[2]]);
  assert.deepEqual(replayImages(false), []);
  assert.equal(assistant.rounds.length, 3, 'old images remain available to the chat UI');
  const caps = { vision: true, tools: true };
  const previous = replayChat(chat, prefs, caps);
  chat.messages.push({ role: 'user', content: 'Compare these ten images', files: Array.from({ length: 10 }, (_, i) => ({
    kind: 'image', mediaId: i ? `new_${i}` : 'keep',
  })) });
  const next = replayChat(chat, prefs, caps);
  assert.deepEqual(next.slice(0, -1), previous, 'appending images keeps the compacted prompt prefix intact');
  assert.equal(next.at(-1).content.filter(({ type }) => type === 'image_url').length, 10);
  console.log('PASS  Compaction reattaches only images referenced by the replay');
}

const dir = mkdtempSync(join(tmpdir(), 'aiui-live-chat-'));
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  const compactTest = request.messages?.some(({ content }) => content === 'Exercise hosted auto-compact.');
  if (!request.stream) {
    if (compactTest && request.messages.at(-1).content === SUMMARIZE_NUDGE) {
      await compactSummaryReady;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Saved hosted handoff.' } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Test chat' } }] }));
    return;
  }
  if (compactTest) {
    compactGenerations++;
    if (compactGenerations === 4) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Continued compacted work.' } }] }) + '\n\n');
      await continuedRoundReady;
      res.end('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 4300, completion_tokens: 10 } }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    const delta = compactGenerations <= 2
      ? { tool_calls: [{ index: 0, id: 'call_compact_' + compactGenerations, function: {
        name: 'canvas__create', arguments: '{"content":"# Compact test"}',
      } }] }
      : { content: 'Hosted compaction complete.' };
    if (compactGenerations === 2) {
      assert(request.messages.some(({ tool_call_id }) => tool_call_id === 'call_compact_1'), 'keep the sole newest tool result even at the threshold');
    }
    if (compactGenerations === 3) {
      const results = request.messages.filter(({ role }) => role === 'tool').map(({ tool_call_id }) => tool_call_id);
      replayedCompactSummary = request.messages.some(({ content }) => typeof content === 'string' && content.includes('Saved hosted handoff.'))
        && results.includes('call_compact_2') && !results.includes('call_compact_1');
      await delay(2200);
    }
    const events = [
      { choices: [{ delta }] },
      { choices: [], usage: { prompt_tokens: compactGenerations <= 2 ? 29000 : 4000, completion_tokens: 10 } },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n');
    return;
  }
  const lastUser = request.messages?.findLast((message) => message.role === 'user');
  if (lastUser?.content === 'Exercise hosted steering.') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    if (request.messages.some(({ role, content }) => role === 'tool' && content?.includes('Steer the hosted turn.'))) {
      send({ content: 'Hosted steering answer.' });
    } else {
      send({ reasoning_content: 'Preparing to steer.' });
      await steeringToolReady;
      send({ tool_calls: [{ index: 0, id: 'call_steering_canvas', function: {
        name: 'canvas__create', arguments: '{"content":"# Steering test"}',
      } }] });
    }
    res.end('data: [DONE]\n\n');
    return;
  }
  if (lastUser?.content === 'Record the canvas clip.') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const result = request.messages.find((message) => message.tool_call_id === 'call_canvas_video');
    if (!result) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'Preparing renders.' } }] }) + '\n\n');
      await renderReady;
    }
    const delta = result ? { content: 'The canvas clip is ready.' } : { tool_calls: [
      { index: 0, id: 'call_canvas_video', function: {
        name: 'canvas__render', arguments: '{"durationMs":500,"settleMs":0,"width":160,"height":120}',
      } },
      { index: 1, id: 'call_canvas_png', function: {
        name: 'canvas__render', arguments: JSON.stringify({
          width: 160, height: 120, captureAfterMs: 250, force_restart: false,
          vars: { marker: 'server screenshot' },
          script: 'console.log(canvasVars.marker);', scriptTiming: 'after_load',
        }),
      } },
    ] };
    res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  const approvalTurn = lastUser?.content === 'Approve the canvas on another device.';
  if (approvalTurn || lastUser?.content === 'Create a canvas in the background.') {
    canvasGenerations++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    const callId = approvalTurn ? 'call_other_device_canvas' : 'call_background_canvas';
    if (request.messages.some((message) => message.role === 'tool' && message.tool_call_id === callId)) {
      send({ content: approvalTurn ? 'The approval was received.' : 'The canvas was created while disconnected.' });
    } else {
      assert.ok(request.tools.some((tool) => tool.function.name === 'canvas__create'));
      send({ reasoning_content: 'Preparing the canvas.' });
      if (!approvalTurn) await canvasToolReady;
      send({ tool_calls: [{ index: 0, id: callId, function: {
        name: 'canvas__create', arguments: JSON.stringify({ content: approvalTurn ? '# Approved on device two' : '# Background canvas' }),
      } }] });
    }
    res.end('data: [DONE]\n\n');
    return;
  }
  generations++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  send({ reasoning_content: 'Checking the answer.\n' + 'Reviewing the evidence.\n'.repeat(80) });
  send({ content: 'First phrase. ' });
  await secondPhrase;
  send({ content: 'Second phrase. ' });
  res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 321, completion_tokens: 14 } }) + '\n\n');
  markSecondWritten();
  await finalPhrase;
  send({ content: 'Final phrase.' });
  res.end('data: [DONE]\n\n');
});
const { promise: secondPhrase, resolve: releaseSecond } = Promise.withResolvers();
const { promise: secondWritten, resolve: markSecondWritten } = Promise.withResolvers();
const { promise: finalPhrase, resolve: releaseFinal } = Promise.withResolvers();
const { promise: canvasToolReady, resolve: releaseCanvasTool } = Promise.withResolvers();
const { promise: steeringToolReady, resolve: releaseSteeringTool } = Promise.withResolvers();
const { promise: renderReady, resolve: releaseRender } = Promise.withResolvers();
const { promise: compactSummaryReady, resolve: releaseCompactSummary } = Promise.withResolvers();
const { promise: continuedRoundReady, resolve: releaseContinuedRound } = Promise.withResolvers();
let generations = 0;
let canvasGenerations = 0;
let compactGenerations = 0;
let replayedCompactSummary = false;
let app, browser;

try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const providerPath = join(dir, 'providers.json');
  writeFileSync(providerPath, JSON.stringify({ active: 'mock', providers: [{
    id: 'mock', name: 'Test', preset: 'custom', model: 'mock', supportsTools: true,
    models: [{ id: 'mock', meta: { context_length: 32768 } }],
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
  }] }));
  function startApp(port) {
    app = spawn(process.execPath, ['server.js'], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, AIUI_LEGACY_LOCAL: '0', HOST: '127.0.0.1', PORT: String(port),
        AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'live-chat-test-password', AIUI_DATA: dir,
        AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: providerPath },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    return new Promise((resolve, reject) => {
      let output = '';
      app.stdout.on('data', (chunk) => {
        output += chunk;
        const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
        if (match) resolve(match[0]);
      });
      app.once('exit', (code) => reject(new Error('AIUI exited with code ' + code)));
    });
  }
  const origin = await startApp(0);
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
  await owner.addInitScript(() => {
    window.completionChimeNotes = 0;
    const createOscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      const oscillator = createOscillator.call(this);
      const start = oscillator.start.bind(oscillator);
      oscillator.start = (time) => {
        if ([659.25, 880].includes(oscillator.frequency.value)) window.completionChimeNotes++;
        start(time);
      };
      return oscillator;
    };
  });
  await owner.goto(origin);
  await owner.locator('#loginForm input[name=username]').fill('admin');
  await owner.locator('#loginForm input[name=password]').fill('live-chat-test-password');
  await owner.locator('#loginForm button').click();
  await owner.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  const cookies = (await session.cookies(origin)).map(({ name, value }) => name + '=' + value).join('; ');
  await rejectUpgrade({ Origin: 'https://other.example', Cookie: cookies }, 403);
  assert.equal((await session.request.get(origin + '/api/live-chats')).status(), 426);
  await owner.locator('#input').fill('Exercise hosted steering.');
  await owner.locator('#btnSend').click();
  await owner.locator('.run.live summary .tval').getByText('Preparing to steer.', { exact: true }).waitFor({ state: 'attached' });
  const steeringAccepted = owner.waitForResponse((response) =>
    response.url().endsWith('/action') && response.request().postDataJSON()?.steer === true && response.ok());
  await owner.locator('#input').fill('Steer the hosted turn.');
  await owner.locator('#input').press('Enter');
  await steeringAccepted;
  releaseSteeringTool();
  await owner.getByText('Hosted steering answer.', { exact: true }).waitFor();
  await owner.locator('#btnSend').waitFor();
  assert.equal(await owner.evaluate(() => window.completionChimeNotes), 2, 'only the completed follow-up plays a chime');
  const joinedReply = owner.locator('.turn > .msg.assistant');
  assert.equal(await joinedReply.count(), 1);
  await joinedReply.locator(':scope > .msg-body > .content').getByText('Hosted steering answer.', { exact: true }).waitFor();
  const steeringChatId = await owner.locator('.thread-inner').getAttribute('data-chat-id');
  const { value: steeringChat } = await (await session.request.get(origin + '/api/chats/' + steeringChatId)).json();
  assert.deepEqual(steeringChat.messages.map(({ role }) => role), ['user', 'assistant']);
  assert.equal(steeringChat.messages[1].serverRunIds.length, 2);
  assert.equal(steeringChat.messages[1].rounds.at(-2).calls[0].steering.content, 'Steer the hosted turn.');
  assert.equal(steeringChat.messages[1].rounds.at(-1).text, 'Hosted steering answer.');
  const interruptedRun = joinedReply.locator(':scope > .msg-body > details.run');
  await interruptedRun.locator(':scope > summary .steering-label').waitFor();
  await interruptedRun.locator(':scope > summary').click();
  await interruptedRun.locator('.steering-item summary').getByText('Steer the hosted turn.', { exact: true }).waitFor();
  await owner.locator('#newChat').click();
  console.log('PASS  Hosted steering is silent until the follow-up completes');

  const blockLiveSocket = (page) => page.routeWebSocket('**/api/live-chats**', (route) => route.close({ code: 1008 }));
  const waiting = await session.newPage();
  await blockLiveSocket(waiting);
  await waiting.goto(origin);
  await waiting.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await owner.bringToFront();
  await owner.locator('#input').fill('Keep this running.');
  await owner.locator('#btnSend').click();
  await owner.getByText('First phrase.').waitFor();
  const working = owner.locator('.run.live > summary .tlabel');
  const firstWorkingLabel = await working.textContent();
  const ownerContext = await owner.locator('#tokenHint').getAttribute('title');
  assert.match(ownerContext, /^\d+ tokens estimated for the current prompt,/);
  await waiting.bringToFront();
  await waiting.getByRole('button', { name: /^Open running chat: Keep this running/ }).click();
  await waiting.locator('#thread').getByText('Keep this running.', { exact: true }).waitFor();
  await waiting.getByText('First phrase.').waitFor();
  assert.equal(await waiting.locator('#btnSend').isDisabled(), true);

  await owner.bringToFront();
  // Let normal workspace polling run before closing the tab. It must leave
  // the server's checkpoint intact while the reply is still in flight.
  await delay(4500);
  assert.notEqual(await working.textContent(), firstWorkingLabel, 'the timer advances without any new provider chunks');

  const duplicate = await session.newPage();
  await duplicate.goto(owner.url());
  await duplicate.getByText('First phrase.').waitFor();
  assert.equal(await duplicate.locator('#btnSend').isDisabled(), true);
  assert.match(await duplicate.locator('.run.live > summary .tlabel').textContent(), /Working… (?:[4-9]|\d{2,})s/, 'a later viewer inherits the elapsed server time');
  assert.equal(await duplicate.locator('#tokenHint').getAttribute('title'), ownerContext);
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
  const dots = reopened.locator('#thread .msg-body > .typing');
  await dots.waitFor();
  assert.equal(await dots.locator('i').count(), 3);
  assert.equal(await reopened.getByText('running on server', { exact: true }).count(), 0);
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
  const repaint = () => reopened.evaluate(async () => {
    const state = await import('/js/state.js');
    const { renderThread } = await import('/js/render.js');
    const chat = state.chat();
    const saved = chat.messages.at(-1);
    const before = document.querySelector('#thread details.run.live');
    if (saved.remoteLive || !state.serverLiveMessage(chat.id, saved).remoteLive || !before) {
      throw new Error('Expected a hosted reply that is live only in the rendered view');
    }
    renderThread();
    const after = document.querySelector('#thread details.run.live');
    if (!after || after === before) throw new Error('Expected a rebuilt live fold');
    return after.open;
  });
  assert.equal(await repaint(), true, 'full repaint preserves the open hosted tool log');
  await summary.click();
  assert.equal(await repaint(), false, 'full repaint respects a manually closed hosted tool log');
  await summary.click();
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
  await reopened.waitForFunction(() => document.querySelector('#tokenHint').title.startsWith('321 tokens counted exactly for the current prompt'));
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

  const reader = await session.newPage();
  await reader.goto(chatUrl);
  await reader.bringToFront();
  await reader.addStyleTag({ content: '.run-inner { min-height: 160vh; } .turn > .msg.user .content { min-height: 110vh; }' });
  await reader.locator('#thread .run.live > summary').click();
  const readerThinking = reader.locator('#thread .thinking > pre');
  await readerThinking.waitFor();
  const readingPosition = (page) => page.evaluate(() => {
    const thread = document.getElementById('thread');
    const thinking = thread.querySelector('.thinking > pre');
    return { offset: thinking.getBoundingClientRect().top - thread.getBoundingClientRect().top, top: thinking.scrollTop };
  });
  await readerThinking.evaluate((pre) => {
    const thread = document.getElementById('thread');
    pre.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -60 }));
    pre.scrollTop = 85;
    thread.scrollTo({ top: thread.scrollTop + pre.getBoundingClientRect().top - thread.getBoundingClientRect().top - 40, behavior: 'instant' });
  });
  await reader.waitForFunction(() => !document.getElementById('thread').classList.contains('follow-latest'));
  const beforeFinal = await readingPosition(reader);
  assert.equal(beforeFinal.top, 85, 'the reader is partway through the Thinking block');
  await reopened.bringToFront();
  releaseFinal();
  await reopened.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  await reopened.waitForFunction(() => !document.querySelector('#btnSend').disabled);
  await dots.waitFor({ state: 'detached' });
  const completedContext = await reopened.locator('#tokenHint').getAttribute('title');
  assert.match(completedContext, /^\d+ tokens estimated for the next request(?: before trimming)?,/);
  assert.match(completedContext, /Last prompt sent: 321 tokens/);
  console.log('PASS  Hosted round context matches across tabs and follows provider usage after reconnect');
  assert.equal(await isOpen(), false, 'finishing folds the work when following the bottom');
  assert.equal(await reasoning.evaluate((box) => box.open), false, 'the finished reasoning is collapsed');
  await atBottom();
  const finalReply = reopened.getByText('First phrase. Second phrase. Final phrase.');
  // Stand in for a final answer whose media settles after the streaming DOM is gone.
  await finalReply.evaluate((answer) => { answer.style.minHeight = '120vh'; });
  await atBottom();
  await reader.bringToFront();
  await reader.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  await reader.locator('#thread .run.live').waitFor({ state: 'detached' });
  const afterFinal = await readingPosition(reader);
  assert.equal(afterFinal.top, beforeFinal.top, 'the finished turn preserves the position inside Thinking');
  assert(Math.abs(afterFinal.offset - beforeFinal.offset) <= 3, `the Thinking block stays at the same place in the viewport (${beforeFinal.offset} → ${afterFinal.offset})`);
  await reader.close();
  await reopened.reload();
  await reopened.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  await historyOnly.bringToFront();
  await historyOnly.getByText('First phrase. Second phrase. Final phrase.').waitFor();
  assert.equal(generations, 1);
  const compactPage = await session.newPage();
  await compactPage.goto(origin);
  await compactPage.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await compactPage.locator('#input').fill('Exercise hosted auto-compact.');
  await compactPage.locator('#btnSend').click();
  await compactPage.locator('#tokenHint').getByText('Compacting context…', { exact: false }).waitFor();
  await compactPage.locator('#thread .msg-body > .typing').waitFor();
  const compactProgress = compactPage.locator('#thread .compaction-progress');
  await compactProgress.getByText('Compacting Turn 1 · Round 1…', { exact: true }).waitFor();
  releaseCompactSummary();
  await compactPage.getByText('Hosted compaction complete.').waitFor();
  await compactProgress.waitFor({ state: 'detached' });
  await compactPage.locator('.run').getByText('Round 1 · Summary #1', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(replayedCompactSummary, true, 'the next provider request replaces the old tool result with the handoff and retains the newest result');
  const appExited = once(app, 'exit');
  app.kill();
  await appExited;
  assert.equal(await startApp(new URL(origin).port), origin);
  await compactPage.reload();
  await compactPage.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    settings.showStats = settings.showTurnStats = true;
    (await import('/js/render.js')).renderThread();
  });
  const total = compactPage.locator('.msg.assistant .msg-stats').last();
  const elapsed = (label) => Number(label.match(/([\d.]+)s elapsed/)?.[1]);
  const priorElapsed = elapsed(await total.textContent());
  assert(priorElapsed >= 2, 'the saved turn has elapsed time to carry forward');
  await compactPage.locator('button.cont').click();
  await compactPage.getByText('Continued compacted work.').waitFor();
  const continuedWorking = compactPage.locator('.run.live > summary .tlabel');
  const continuedLabel = await continuedWorking.textContent();
  assert(Number(continuedLabel.match(/Working… (\d+)s/)?.[1]) >= Math.round(priorElapsed), 'Continue starts the working clock from the saved time');
  const liveTotal = await total.textContent();
  assert(elapsed(liveTotal) >= priorElapsed && liveTotal.includes('≈'), 'live totals include the saved time and new output');
  await compactPage.waitForFunction(({ previous, totalBefore }) => {
    const body = document.querySelector('.msg.assistant:has(.run.live) .msg-body');
    const total = body?.querySelector('.msg-stats')?.textContent;
    const round = body?.querySelector(':scope > .turn-stats')?.textContent;
    return total && total !== totalBefore && Number(round?.match(/([\d.]+)s elapsed/)?.[1]) > 0 &&
      Number(total.match(/([\d.]+)s elapsed/)?.[1]) > previous;
  }, { previous: priorElapsed, totalBefore: liveTotal });
  assert.match(await compactPage.locator('#tokenHint').getAttribute('title'), /^\d+ tokens estimated for the current prompt,/);
  releaseContinuedRound();
  await compactPage.waitForFunction(() => document.querySelector('#tokenHint').title.includes('Last prompt sent: 4,300 tokens'));
  assert.match(await total.textContent(), /out 40\b/, 'the finished total includes usage from the continued round');
  console.log('PASS  Continue carries forward the working clock and updates live totals between provider chunks');
  await compactPage.close();
  console.log('PASS  Hosted auto-compact follows measured usage without a provider tokenizer and Continue after app restart shows the fitted prompt');
  // Close every viewer before the model emits the canvas call. The server
  // must write the canvas, run the next model round, and save the answer.
  await reopened.close();
  await historyOnly.locator('#input').fill('Create a canvas in the background.');
  const canvasStart = historyOnly.waitForRequest((request) => request.url() === origin + '/api/generate' && !!request.postDataJSON()?.turn);
  await historyOnly.locator('#btnSend').click();
  const initialRequest = await canvasStart;
  const initialTurn = initialRequest.postDataJSON();
  const initialRunId = initialRequest.headers()['x-aiui-run'];
  await historyOnly.waitForFunction(() => document.querySelector('.msg.assistant:last-child .run.live'));
  const canvasChatUrl = historyOnly.url();
  const canvasChatId = /#c=(\w+)/.exec(canvasChatUrl)[1];
  await historyOnly.close();
  releaseCanvasTool();
  const chatsApi = origin + '/api/chats/' + canvasChatId;
  let saved;
  for (let i = 0; i < 80; i++) {
    saved = (await (await session.request.get(chatsApi)).json()).value.messages.at(-1);
    if (saved.content.includes('The canvas was created while disconnected.')) break;
    await delay(200);
  }
  assert.equal(saved.content, 'The canvas was created while disconnected.');
  assert.equal(saved.toolCalls.length, 1);
  assert.equal(saved.toolCalls[0].name, 'canvas__create');
  assert.equal(saved.toolCalls[0].isError, false);
  assert.equal(canvasGenerations, 2);
  const canvas = await (await session.request.get(origin + '/api/canvas/' + canvasChatId)).json();
  assert.equal(canvas.value.content, '# Background canvas');
  const caughtUp = await session.newPage();
  await caughtUp.goto(canvasChatUrl);
  await caughtUp.getByText('The canvas was created while disconnected.').waitFor();
  console.log('PASS  Canvas edit and follow-up model round completed with every browser tab closed');

  // Separate browser contexts use different cookies and cannot share tab messages.
  const deviceTwo = await browser.newContext();
  await deviceTwo.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const signIn = await deviceTwo.request.post(origin + '/api/auth/login', {
    data: { username: 'admin', password: 'live-chat-test-password' },
  });
  assert.equal(signIn.ok(), true);
  assert.notDeepEqual(await session.cookies(origin), await deviceTwo.cookies(origin));
  const prefs = normalizeAgentSettings(await (await session.request.get(origin + '/api/settings')).json() || {});
  const activeAgent = agentFor(prefs, (await (await session.request.get(chatsApi)).json()).value);
  activeAgent.approvalTools = ['canvas__create'];
  assert.equal((await session.request.put(origin + '/api/settings', { data: prefs })).ok(), true);
  await caughtUp.reload();
  await caughtUp.getByText('The canvas was created while disconnected.').waitFor();
  await caughtUp.locator('#input').fill('Approve the canvas on another device.');
  await caughtUp.locator('#btnSend').click();
  const promptText = 'Approval required for canvas__create';
  await caughtUp.locator('.tool-approval').getByText(promptText).waitFor();
  const replay = await deviceTwo.request.post(origin + '/api/generate', {
    data: initialTurn, headers: { 'x-aiui-run': initialRunId },
  });
  assert.equal(replay.ok(), true);
  assert.equal(canvasGenerations, 3, 'retrying the completed start leaves the next turn paused for approval');
  assert.equal((await (await session.request.get(origin + '/api/canvas/' + canvasChatId)).json()).value.content, '# Background canvas');
  const otherDevice = await deviceTwo.newPage();
  await otherDevice.goto(canvasChatUrl);
  const approval = otherDevice.locator('.tool-approval');
  await approval.getByText(promptText).waitFor();
  await approval.getByRole('button', { name: 'Approve once' }).click();
  await otherDevice.getByText('The approval was received.').waitFor();
  await caughtUp.getByText('The approval was received.').waitFor();
  assert.equal(await caughtUp.locator('.tool-approval').count(), 0);
  assert.equal(canvasGenerations, 4, 'the approval releases one tool round on the server');
  assert.equal((await (await deviceTwo.request.get(origin + '/api/canvas/' + canvasChatId)).json()).value.content, '# Approved on device two');
  console.log('PASS  A separate browser session saw and approved the same live tool call');
  await otherDevice.locator('#btnSend').waitFor();
  await otherDevice.locator('#input').fill('Record the canvas clip.');
  await otherDevice.locator('#btnSend').click();
  await otherDevice.locator('.run.live summary .tval').getByText('Preparing renders.', { exact: true }).waitFor({ state: 'attached' });
  await caughtUp.close();
  await otherDevice.close();
  await waiting.close();
  releaseRender();
  await expectSavedRender();
  async function expectSavedRender() {
    for (let i = 0; i < 120; i++) {
      const { value } = await (await session.request.get(chatsApi)).json();
      if (value.messages.at(-1).content === 'The canvas clip is ready.') return;
      await delay(250);
    }
    assert.fail('The turn did not finish with every browser tab closed');
  }
  const recordedChat = (await (await session.request.get(chatsApi)).json()).value;
  const [recorded, screenshot] = recordedChat.messages.at(-1).toolCalls;
  assert.equal(recorded.isError, false, recorded.result);
  assert.equal(recorded.media[0].kind, 'video');
  const clip = await session.request.get(origin + '/api/media/' + recorded.media[0].id + '/original');
  assert.equal(clip.ok(), true);
  assert.match(clip.headers()['content-type'], /^video\/(?:webm|mp4)$/);
  assert.ok((await clip.body()).length > 100);
  assert.equal(screenshot.isError, false, screenshot.result);
  assert.match(screenshot.result, /Console output[\s\S]*server screenshot/);
  assert.deepEqual(screenshot.images, ['aiui-media://' + screenshot.media[0].id]);
  const png = await deviceTwo.request.get(origin + '/api/media/' + screenshot.media[0].id + '/original');
  assert.equal(png.headers()['content-type'], 'image/png');
  const bytes = await png.body();
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [160, 120]);
  const reopenedAfterRender = await deviceTwo.newPage();
  await reopenedAfterRender.goto(canvasChatUrl);
  await reopenedAfterRender.getByText('The canvas clip is ready.').waitFor();
  console.log('PASS  Server captured a PNG and video with every browser tab closed');
  console.log('PASS  WebSocket authentication, offline reconnection, duplicate tab, and detached HTTP stream recovery');
} finally {
  releaseSecond();
  releaseFinal();
  releaseCanvasTool();
  releaseSteeringTool();
  releaseRender();
  releaseCompactSummary();
  releaseContinuedRound();
  await browser?.close();
  provider.close();
  if (app?.exitCode === null) {
    const exited = once(app, 'exit');
    app.kill();
    await Promise.race([exited, delay(1000)]);
  }
  rmSync(dir, { recursive: true, force: true });
}
