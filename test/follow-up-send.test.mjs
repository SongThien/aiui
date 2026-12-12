import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { replayChat, replaySummary } from '../js/prompt-data.mjs';

const dir = mkdtempSync(join(tmpdir(), 'aiui-follow-ups-'));
const port = 8173;
const base = `http://127.0.0.1:${port}`;
writeFileSync(join(dir, 'providers.json'), JSON.stringify({
  active: 'mock',
  providers: [{ id: 'mock', name: 'Follow-up mock', preset: 'custom', model: 'mock',
    apiKey: 'test', baseUrl: base + '/mock', useProxy: false, supportsTools: true }],
}));
const app = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), AIUI_DATA: dir,
    AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: join(dir, 'providers.json') },
  stdio: 'ignore',
});

async function until(check, label) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const toolCalls = [0, 1].map((index) => ({
  index, id: `call_${index}`, type: 'function',
  function: { name: 'stub__lookup', arguments: JSON.stringify({ index }) },
}));
const reply = (route, delta) => route.fulfill({
  contentType: 'text/event-stream',
  body: `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`,
});

let browser;
try {
  await until(() => fetch(base + '/api/providers').then((r) => r.ok).catch(() => false), 'app startup');
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const completions = [];
  const tools = new Map();
  await page.route('**/mock/chat/completions', (route) => {
    completions.push({ route, body: route.request().postDataJSON() });
  });
  await page.route('**/api/mcp', (route) => route.fulfill({ json: { servers: [{ id: 'stub', name: 'stub' }] } }));
  await page.route('**/api/mcp/stub/tools', (route) => route.fulfill({ json: { tools: [{ name: 'lookup' }] } }));
  await page.route('**/api/mcp/stub/call', (route) => {
    tools.set(route.request().postDataJSON().arguments.index, route);
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(async () => (await import('/js/mcp.js')).mcpTools.some((t) => t.serverId === 'stub'));
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');

  const completion = (number) => until(() => completions[number - 1], `completion ${number}`);
  const finishTool = (index) => tools.get(index).fulfill({
    json: { result: { content: [{ type: 'text', text: `Result ${index}` }] } },
  });
  const submit = async (text, action = 'enter') => {
    await page.fill('#input', text);
    if (action === 'queue' || action === 'steer') {
      assert.equal(await page.locator('#btnStop').isVisible(), false);
      await page.locator('#btnBusySend').tap();
      await page.getByRole('menuitem', { name: action === 'queue' ? /^Queue / : /^Steering / }).tap();
    } else if (action === 'send') await page.click('#btnSend');
    else await page.press('#input', 'Enter');
  };
  const latestUser = ({ body }) => body.messages.findLast((message) => message.role === 'user').content;
  const steering = ({ body }) => {
    const result = body.messages.at(-1);
    assert.equal(result.role, 'tool');
    const owner = body.messages.find((message) => message.tool_calls?.some(({ id }) => id === result.tool_call_id));
    const call = owner?.tool_calls.find(({ id }) => id === result.tool_call_id);
    assert.ok(call, 'the steering result has a matching tool call');
    assert.equal(owner.role, 'assistant');
    assert.equal(call.function.name, 'user_request');
    assert.equal(call.function.arguments, '{}');
    const payload = JSON.parse(result.content);
    assert.ok(!body.messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes(payload.request)));
    return payload;
  };
  const idle = () => page.locator('#btnSend').waitFor();

  await submit('Original', 'send');
  const original = await completion(1);
  await submit('Later A', 'queue');
  await submit('Cancel me', 'queue');
  await page.getByRole('button', { name: 'Cancel queued message: Cancel me' }).click();
  await submit('Later B', 'queue');
  assert.equal(await page.locator('#followUps li').count(), 2);
  assert.equal(await page.locator('.msg.user').count(), 1);

  await reply(original.route, { tool_calls: toolCalls });
  await until(() => tools.size === 2, 'both tool calls');
  await finishTool(0);
  await finishTool(1);
  const continuation = await completion(2);
  assert.equal(latestUser(continuation), 'Original');
  await reply(continuation.route, { content: 'Original answer' });

  const laterA = await completion(3);
  assert.equal(latestUser(laterA), 'Later A');
  assert.ok(laterA.body.messages.some((m) => m.content === 'Original answer'));
  await reply(laterA.route, { content: 'Answer to A' });
  const laterB = await completion(4);
  assert.equal(latestUser(laterB), 'Later B');
  await reply(laterB.route, { content: 'Answer to B' });
  await idle();

  tools.clear();
  await submit('Second original', 'send');
  const second = await completion(5);
  await reply(second.route, { reasoning_content: 'Reasoning before the tool batch', tool_calls: toolCalls });
  await until(() => tools.size === 2, 'second tool batch');
  await submit('Queue behind immediate', 'queue');
  await page.locator('#filePick').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('Attachment content') });
  await page.locator('#attachments').getByText('note.txt').waitFor();
  await submit('Steer now', 'steer');
  assert.deepEqual(await page.locator('#followUps .follow-up-mode').allTextContents(), ['Steering', 'Queued']);
  await page.locator('#followUps li').first().getByText('note.txt', { exact: true }).waitFor();
  await finishTool(0);
  await page.locator('.msg.assistant').last().locator('.tool-item pre').getByText('Result 0', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(completions.length, 5);
  await finishTool(1);

  const steered = await completion(6);
  const messages = steered.body.messages;
  assert.equal(messages.at(-4).reasoning_content, 'Reasoning before the tool batch');
  assert.deepEqual(messages.slice(-3).map((m) => m.role), ['tool', 'tool', 'tool']);
  assert.deepEqual(messages.slice(-3, -1).map((m) => m.content), ['Result 0', 'Result 1']);
  assert.match(JSON.stringify(messages.at(-1).content), /Steer now/);
  const steer = steering(steered);
  assert.equal(steer.request, 'Steer now');
  assert.deepEqual(steer.attachments, [{ name: 'note.txt', type: 'text/plain', text: 'Attachment content' }]);
  const steeredTurn = page.locator('.turn').filter({
    has: page.locator('.msg.user .content').getByText('Second original', { exact: true }),
  });
  const joinedReply = steeredTurn.locator(':scope > .msg.assistant');
  const interruptedRun = joinedReply.locator(':scope > .msg-body > details.run');
  await interruptedRun.locator(':scope > summary .steering-label').waitFor();
  assert.equal(await steeredTurn.locator('.msg.assistant').count(), 1);
  await interruptedRun.locator(':scope > summary .steering-label').getByText('Steering', { exact: true }).waitFor();
  await interruptedRun.locator(':scope > summary').click();
  const steeringCard = interruptedRun.locator('.run-inner > .tool-item.steering-item');
  await steeringCard.locator('summary').getByText('Steer now', { exact: true }).waitFor();
  assert.equal(await steeringCard.locator('summary').evaluate((node) => getComputedStyle(node).borderInlineStartWidth), '2px');
  await steeringCard.locator('summary').click();
  await steeringCard.getByText('note.txt', { exact: true }).waitFor();
  assert.equal(await page.locator('.msg.tool .who').count(), 0);
  assert.equal(await page.locator('.msg.user .content').last().textContent(), 'Second original');
  await page.locator('#filePick').setInputFiles({ name: 'follow-up.txt', mimeType: 'text/plain', buffer: Buffer.from('Attachment after the answer') });
  await page.locator('#attachments').getByText('follow-up.txt').waitFor();
  await submit('Immediately after answer');
  await page.locator('#followUps li').first().getByText('follow-up.txt', { exact: true }).waitFor();
  await reply(steered.route, { content: 'Steered answer', reasoning: 'Reasoning before the answer' });
  const afterAnswer = await completion(7);
  assert.equal(afterAnswer.body.messages.at(-1).role, 'user');
  assert.match(JSON.stringify(latestUser(afterAnswer)), /Immediately after answer/);
  assert.match(JSON.stringify(latestUser(afterAnswer)), /Attachment after the answer/);
  assert.equal(afterAnswer.body.messages.at(-2).content, 'Steered answer');
  await joinedReply.locator(':scope > .msg-body > .content').getByText('Steered answer', { exact: true }).waitFor();
  assert.equal(await joinedReply.locator('.avatar:visible').count(), 1);
  assert.equal(await joinedReply.locator('.who:visible').count(), 1);
  await page.locator('.msg.user').last().getByText('follow-up.txt', { exact: true }).waitFor();
  assert.equal(await page.locator('.steering-item').count(), 1);
  await reply(afterAnswer.route, { content: 'Follow-up answer' });
  const last = await completion(8);
  assert.equal(latestUser(last), 'Queue behind immediate');
  await reply(last.route, { content: 'Last answer' });
  await idle();
  await joinedReply.locator(':scope > .msg-body > .content').getByText('Steered answer', { exact: true }).waitFor();
  const storedTurn = await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const messages = chat().messages;
    const start = messages.findIndex((m) => m.content === 'Second original');
    const end = messages.findIndex((m, i) => i > start && m.role === 'user');
    return messages.slice(start, end);
  });
  assert.deepEqual(storedTurn.map(({ role }) => role), ['user', 'assistant']);
  assert.equal(storedTurn[1].rounds.at(-2).calls[0].steering.content, 'Steer now');
  assert.equal(storedTurn[1].rounds.at(-1).text, 'Steered answer');
  assert.equal(await page.locator('.turn').filter({
    has: page.locator('.msg.user .content').getByText('Immediately after answer', { exact: false }),
  }).locator(':scope > .msg.assistant .content').getByText('Follow-up answer', { exact: true }).count(), 1);
  if ((await interruptedRun.getAttribute('open')) == null) await interruptedRun.locator(':scope > summary').click();
  if ((await steeringCard.getAttribute('open')) == null) await steeringCard.locator('summary').click();
  await steeringCard.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await steeringCard.locator('.msg-edit').inputValue(), 'Steer now');
  await steeringCard.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.locator('#followUps li').count(), 0);
  assert.equal(await page.locator('#busySend').isVisible(), false);

  await page.evaluate(async () => {
    const { newChat, settings } = await import('/js/state.js');
    settings.agents.find(({ id }) => id === settings.defaultAgentId).agenticTurns = 1;
    newChat();
  });
  tools.clear();
  await submit('Pause at limit', 'send');
  const paused = await completion(9);
  await reply(paused.route, { tool_calls: toolCalls });
  await until(() => tools.size === 2, 'round-limit tool batch');
  await finishTool(0);
  await finishTool(1);
  await page.getByRole('button', { name: 'Continue 1 more' }).waitFor();
  await submit('Send from the pause');
  const afterPause = await completion(10);
  assert.equal(steering(afterPause).request, 'Send from the pause');
  assert.equal(await page.locator('.rounds-cap.ask').count(), 0);
  await reply(afterPause.route, { content: 'Pause resolved' });
  await idle();

  await submit('Empty provider response', 'send');
  const empty = await completion(11);
  await submit('Steer after empty response');
  await reply(empty.route, {});
  const afterEmpty = await completion(12);
  assert.equal(latestUser(afterEmpty), 'Steer after empty response');
  await reply(afterEmpty.route, { content: 'Recovered' });
  await idle();

  await page.evaluate(async () => {
    const { newChat, settings } = await import('/js/state.js');
    settings.compactMode = 'submit';
    newChat();
  });
  await submit('Answer with submit mode', 'send');
  const withoutSubmission = await completion(13);
  await submit('Steer before submission');
  await reply(withoutSubmission.route, { reasoning_content: 'Reasoning before submission' });
  const beforeSubmission = await completion(14);
  assert.equal(steering(beforeSubmission).request, 'Steer before submission');
  assert.equal(beforeSubmission.body.messages.at(-2).reasoning_content, 'Reasoning before submission');
  await reply(beforeSubmission.route, { tool_calls: [{
    index: 0, id: 'submit', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"Submitted"}' },
  }] });
  await idle();
  assert.equal(await page.evaluate(async () => (await import('/js/state.js')).flushSettingsAndChats()), true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.msg.assistant > .msg-body > .content').getByText('Submitted', { exact: true }).waitFor();
  assert.equal(await page.locator('.turn > .msg.assistant').count(), 1);
  const replyId = await page.locator('.turn > .msg.assistant').getAttribute('data-mid');
  await page.locator('.msg.assistant .run > summary').click();
  const savedSteering = page.locator('.steering-item');
  await savedSteering.locator('summary').click();
  await savedSteering.getByRole('button', { name: 'Edit', exact: true }).click();
  await savedSteering.locator('.msg-edit').fill('Revised steering request');
  await savedSteering.getByRole('button', { name: 'Save & re-run' }).click();
  const revised = await completion(15);
  assert.equal(steering(revised).request, 'Revised steering request');
  assert.ok(!revised.body.messages.some(({ content }) => content === 'Submitted'));
  const revisedAnswer = revised.body.tools?.some((tool) => tool.function.name === 'submit_answer')
    ? { tool_calls: [{ index: 0, id: 'resubmit', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"Revised answer"}' } }] }
    : { content: 'Revised answer' };
  await reply(revised.route, revisedAnswer);
  await idle();
  assert.equal(await page.locator('.turn > .msg.assistant').getAttribute('data-mid'), replyId);
  await page.locator('.msg.assistant > .msg-body > .content').getByText('Revised answer', { exact: true }).waitFor();
  assert.deepEqual(errors, []);

  const prefs = { systemPrompt: '' };
  const caps = { think: true, vision: true };
  const originalUser = { id: 'original', role: 'user', content: 'Start here' };
  const prior = { id: 'prior', role: 'assistant', contextFold: { upto: 1, complete: true }, rounds: [{ calls: [] }] };
  const legacy = { id: 'legacy', role: 'user', steering: true, content: 'Replay old steering' };
  const assistant = { id: 'answer', role: 'assistant', rounds: [{ text: 'Answer' }] };
  const chat = { messages: [originalUser, prior, legacy, assistant] };
  const replay = replayChat(chat, prefs, caps);
  assert.equal(steering({ body: { messages: replay.slice(0, -1) } }).request, legacy.content);
  const summary = replaySummary(chat, prefs, caps, assistant, 0, 1);
  assert.equal(steering({ body: { messages: summary.slice(0, -2) } }).request, legacy.content);
  console.log('PASS  Queued messages, steering tool results with reasoning, round-limit pause, cancellation, and attachments');
} finally {
  await browser?.close();
  app.kill();
  rmSync(dir, { recursive: true, force: true });
}
