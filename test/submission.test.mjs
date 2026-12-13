import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { agentPrefs, normalizeAgentSettings } from '../js/agents.mjs';

const migrated = normalizeAgentSettings({ defaultAgentId: 'a', agents: [
  { id: 'a', name: 'First', tts: { endpoint: 'http://localhost/speech', voice: 'first', enabled: true } },
  { id: 'b', name: 'Second', tts: { endpoint: 'http://localhost/speech', voice: 'second', enabled: true, requireSpeech: true } },
] });
assert.equal(migrated.ttsProviders.length, 1);
assert.deepEqual(migrated.ttsProviders[0].voices, ['first', 'second']);
assert.equal(agentPrefs(migrated, { agentId: 'b' }).tts.voice, 'second');
assert.equal(agentPrefs(migrated, { agentId: 'b' }).tts.requireSpeech, true);
assert.deepEqual(normalizeAgentSettings(migrated), migrated);

const work = mkdtempSync(join(tmpdir(), 'aiui-submission-'));
const port = 5332;
const base = 'http://127.0.0.1:' + port;
const providers = join(work, 'providers.json');
writeFileSync(providers, JSON.stringify({
  active: 'mock', providers: [{ id: 'mock', name: 'Mock', preset: 'custom', baseUrl: base + '/mock',
    apiKey: 'test', model: 'mock', models: [{ id: 'mock', tools: true, think: true, manual: true }] }],
}));
const server = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), AIUI_LEGACY_LOCAL: '1',
    AIUI_DATA: work, AIUI_MCP: join(work, 'mcp.json'), AIUI_PROVIDERS: providers },
  stdio: 'ignore',
});
const requests = [];
const toolRuns = new Map();
let liveBadge = false;
let browser;
try {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await fetch(base + '/api/providers').then((res) => res.ok).catch(() => false)) break;
    if (attempt === 39) throw new Error('Test server did not start');
    await delay(100);
  }

  browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
  const page = await browser.newPage();
  const errors = [];
  const speechRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/tts', (route) => {
    speechRequests.push(route.request().postDataJSON());
    return route.fulfill({ status: 502, json: { error: { message: 'Test TTS unavailable' } } });
  });
  await page.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  await page.route('**/mock/chat/completions/input_tokens', (route) => {
    const { messages } = route.request().postDataJSON();
    return route.fulfill({ json: { input_tokens: Math.ceil(JSON.stringify(messages).length / 4) + 100 } });
  });
  await page.route('**/api/mcp/stub/call', (route) => {
    const { arguments: args } = route.request().postDataJSON();
    const result = `Finding ${args.round}: ` + 'x'.repeat(args.oversized ? 16_000 : 5_400) + (args.oversized ? ' Finding 99' : '');
    return route.fulfill({ json: { result: { content: [{ type: 'text', text: result }] } } });
  });
  await page.route('**/mock/chat/completions', async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const user = body.messages.findLast(({ role }) => role === 'user')?.content;
    if (user === 'Regenerate this older prompt') {
      await route.fulfill({ json: { choices: [{ message: { content: 'Regenerated answer' } }] } });
      return;
    }
    if (!body.stream && (user.startsWith('Newly stripped turns:') || user.startsWith('Previous summary:'))) {
      const findings = user.match(/fact-[A-Z]+/g) || [];
      await route.fulfill({ json: { choices: [{ message: { content: [...new Set(findings)].join(', ') || 'Earlier turns summarized.' } }] } });
      return;
    }
    if (!body.stream && user.includes('Write a concise handoff summary')) {
      const findings = JSON.stringify(body.messages).match(/Finding \d+/g) || [];
      await route.fulfill({ json: { choices: [{ message: { content: `Checkpoint of ${findings.join(', ')}` } }] } });
      return;
    }
    const reminded = body.messages.at(-2)?.tool_calls?.some(({ function: spec }) => spec.name === 'system_request');
    if (user === 'Provider drops' && requests.filter(({ messages }) => messages.at(-1)?.content === user).length === 1) {
      await route.fulfill({ status: 502, body: 'Provider dropped' });
      return;
    }
    if (user === 'Stop and resume work' || user === 'Background resumes unfinished work') {
      const background = user === 'Background resumes unfinished work';
      const round = (toolRuns.get(user) || 0) + 1;
      toolRuns.set(user, round);
      if (round === 2) return; // leave the request in flight until Stop
      if ((background && round >= 3) || (!background && round === 5)) {
        await route.fulfill({ json: { choices: [{ message: { content: 'I still have a check to run.' } }] } });
        return;
      }
      if (round === 1 || round === 3) {
        const tool = { id: `resume-${round}`, function: { name: 'stub__work', arguments: JSON.stringify({ round }) } };
        await route.fulfill({ json: { choices: [{ message: { tool_calls: [tool] } }] } });
        return;
      }
    }
    if (user === 'Compact while working' || user === 'Fit one oversized tool result') {
      const round = (toolRuns.get(user) || 0) + 1;
      toolRuns.set(user, round);
      const oversized = user === 'Fit one oversized tool result';
      if (round <= (oversized ? 1 : 4)) {
        const tool = { id: `work-${round}`, function: { name: 'stub__work', arguments: JSON.stringify({ round, oversized }) } };
        await route.fulfill({ json: { choices: [{ message: { tool_calls: [tool] } }] } });
        return;
      }
      liveBadge = await page.locator('.msg.assistant').last().locator('.summary-cache').count() === 1;
    }
    if (user === 'Never submits' || (user === 'Submit after reminder' && !reminded)) {
      await route.fulfill({ json: { choices: [{ message: { content: 'Unsubmitted draft',
        ...(user === 'Submit after reminder' ? { reasoning_content: 'Thinking before the submit retry' } : {}),
      } }] } });
      return;
    }
    const answer = JSON.stringify({ answer: '**Submitted answer**', turn_summary: 'Saved handoff note',
      ...(user === 'Submit now' ? { speech: 'Xin chào, đây là lời thoại.' } : {}) });
    const prefix = { tool_calls: [{ index: 0, id: 'submit-one', function: { name: 'submit_', arguments: answer.slice(0, 12) } }] };
    const suffix = { tool_calls: [{ index: 0, function: { name: 'answer', arguments: answer.slice(12) } }] };
    const frame = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n';
    await route.fulfill({ contentType: 'text/event-stream', body: frame(prefix) + frame(suffix) + 'data: [DONE]\n\n' });
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#modelLabel').textContent === 'Mock');
  await page.locator('#openSettings').click();
  await page.locator('#settings [data-tab=general]').click();
  assert.equal(await page.locator('#compactMode').inputValue(), 'background');
  await page.locator('#compactMode').selectOption('submit');
  await page.locator('#ttsSettingsTab').click();
  await page.locator('#ttsProviderName').fill('Shared TTS');
  await page.locator('#ttsProviderEndpoint').fill(base + '/mock/v1/audio/speech');
  await page.locator('#ttsProviderVoices').fill('agent-voice\nsecond-voice');
  await page.locator('#saveTtsProvider').click();
  await page.waitForFunction(() => document.querySelector('#ttsProviderStatus').textContent.length > 0);
  assert.equal(await page.locator('#ttsProviderStatus').textContent(), 'Provider saved.');
  await page.locator('#settings [data-tab=agent]').click();
  await page.locator('#agenticTurns').fill('1');
  await page.locator('#agenticTurns').press('Tab');
  await page.locator('#agentTtsProvider').selectOption({ label: 'Shared TTS' });
  await page.locator('#agentTtsVoice').selectOption('agent-voice');
  await page.locator('#agentTtsEnabled').check();
  const firstAgent = await page.locator('#agentProfile').inputValue();
  await page.locator('#addAgent').click();
  const secondAgent = await page.locator('#agentProfile').inputValue();
  await page.locator('#agentTtsProvider').selectOption({ label: 'Shared TTS' });
  await page.locator('#agentTtsVoice').selectOption('second-voice');
  await page.locator('#agentProfile').selectOption(firstAgent);
  assert.equal(await page.locator('#agentTtsVoice').inputValue(), 'agent-voice');
  await page.locator('#agentProfile').selectOption(secondAgent);
  assert.equal(await page.locator('#agentTtsVoice').inputValue(), 'second-voice');
  await page.locator('#agentProfile').selectOption(firstAgent);
  await page.locator('#closeSettings').click();
  await page.evaluate(async () => {
    const { mcpTools } = await import('/js/mcp.js');
    mcpTools.push({ type: 'function', serverId: 'stub', mcpName: 'work', function: {
      name: 'stub__work', parameters: { type: 'object' },
    } });
  });

  for (const [index, message] of ['Submit now', 'Submit after reminder'].entries()) {
    const before = requests.length;
    await page.locator('#input').fill(message);
    await page.locator('#input').press('Enter');
    await page.locator('#btnSend').waitFor();
    await page.waitForFunction((expected) => [...document.querySelectorAll('#thread .msg.assistant strong')]
      .filter((node) => node.textContent === 'Submitted answer').length === expected, index + 1);
    const sent = requests.slice(before);
    assert.equal(sent.length, index + 1);
    const submitTool = sent[0].tools.find((tool) => tool.function.name === 'submit_answer');
    assert.equal(submitTool.function.parameters.properties.speech.type, 'string');
    assert.equal(submitTool.function.parameters.properties.voice, undefined);
    assert.match(sent[0].messages[0].content, /Finish every turn by calling submit_answer/);
    if (index) {
      assert.equal(sent[1].messages.at(-2).tool_calls[0].function.name, 'system_request');
      assert.equal(sent[1].messages.at(-2).content, 'Unsubmitted draft');
      assert.equal(sent[1].messages.at(-2).reasoning_content, 'Thinking before the submit retry');
      await page.locator('#thread .thinking .tval').getByText('Thinking before the submit retry', { exact: true }).waitFor({ state: 'attached' });
      assert.ok(sent[0].tools.some((tool) => tool.function.name === 'stub__work'));
      assert.deepEqual(sent[1].tools, sent[0].tools);
      assert.deepEqual(sent[1].messages.slice(0, -2), sent[0].messages);
    }
    assert.equal(await page.locator('#thread').getByText(/submit_answer|system_request|Unsubmitted draft/).count(), 0);
    const history = await page.evaluate(async () => (await import('/js/state.js')).chat().messages);
    assert.equal(history.filter((entry) => entry.turnSummary === 'Saved handoff note').length, index + 1);
    assert.doesNotMatch(JSON.stringify(history), /submit_answer|system_request|Unsubmitted draft/);
    if (index) assert.equal(history.at(-1).rounds[0].think, 'Thinking before the submit retry');
  }

  assert.equal(speechRequests.length, 1);
  assert.equal(speechRequests[0].input, 'Xin chào, đây là lời thoại.');
  assert.equal(speechRequests[0].config.voice, 'agent-voice');
  assert.equal(await page.getByRole('button', { name: 'Read aloud' }).count(), 1);
  assert.equal(await page.getByText('Xin chào, đây là lời thoại.').count(), 0);
  await page.locator('#openSettings').click();
  await page.locator('#agentTtsEnabled').uncheck();
  await page.locator('#closeSettings').click();
  assert.equal(await page.getByRole('button', { name: 'Read aloud' }).count(), 0);

  await page.locator('.turn-summary-preview').last().click();
  const turnPreview = page.getByRole('dialog', { name: 'Turn summary' });
  assert.match(await turnPreview.innerText(), /Saved handoff note/);
  await turnPreview.getByRole('button', { name: 'Close', exact: true }).click();

  const beforeFailure = requests.length;
  await page.locator('#input').fill('Never submits');
  await page.locator('#input').press('Enter');
  await page.getByText('Answer was not submitted').waitFor();
  await page.locator('#btnSend').waitFor();
  assert.equal(requests.length - beforeFailure, 3);
  assert.equal(await page.locator('#thread').getByText('Unsubmitted draft').count(), 0);
  const [initial, ...reminders] = requests.slice(beforeFailure);
  for (const reminder of reminders) {
    assert.deepEqual(reminder.tools, initial.tools);
    assert.deepEqual(reminder.messages.slice(0, -2), initial.messages);
  }

  const beforeDrop = requests.length;
  await page.locator('#newChat').click();
  await page.locator('#input').fill('Provider drops');
  await page.locator('#input').press('Enter');
  await page.locator('.msg.assistant').last().getByText('Submitted answer', { exact: true }).waitFor();
  await page.locator('#btnSend').waitFor();
  const [dropped, retried] = requests.slice(beforeDrop);
  assert.equal(requests.length - beforeDrop, 2);
  assert.deepEqual(retried, dropped);

  const [untrimmed, prepared, recovered] = await page.evaluate(async () => {
    const { buildMessages, prepareMessages } = await import('/js/context.js');
    const { submissionReminder, submissionTool } = await import('/js/submission.mjs');
    const { settings } = await import('/js/state.js');
    const { contextWindow } = settings;
    const c = { id: 'retry-prefix', messages: [
      { id: 'earlier-question', role: 'user', content: 'Earlier question' },
      { id: 'earlier-answer', role: 'assistant', content: 'Earlier answer '.repeat(2_000) },
      { id: 'current-question', role: 'user', content: 'Current question' },
    ] };
    const options = { tools: [submissionTool] };
    try {
      settings.contextWindow = 4096;
      const untrimmed = buildMessages(c);
      const prepared = await prepareMessages(c, options);
      settings.contextWindow = 32768;
      const recovered = await prepareMessages(c, { ...options, previous: prepared,
        extraMessages: submissionReminder('system_retest', 'Draft answer') });
      return [untrimmed, prepared, recovered];
    } finally { settings.contextWindow = contextWindow; }
  });
  assert.notDeepEqual(prepared, untrimmed);
  assert.deepEqual(recovered.slice(0, -2), prepared);

  await page.evaluate(async () => {
    const { settings } = await import('/js/state.js');
    Object.assign(settings, { contextWindow: 4096, compactAt: 60 });
    settings.agents.find(({ id }) => id === settings.defaultAgentId).agenticTurns = 8;
  });
  for (const { prompt, rounds, folded } of [
    { prompt: 'Compact while working', rounds: 4, folded: 3 },
    { prompt: 'Fit one oversized tool result', rounds: 1, folded: 1 },
  ]) {
    const before = requests.length;
    liveBadge = false;
    await page.locator('#newChat').click();
    await page.locator('#input').fill(prompt);
    await page.locator('#input').press('Enter');
    await page.locator('.msg.assistant').last().getByText('Submitted answer', { exact: true }).waitFor();
    await page.locator('#btnSend').waitFor();
    const sent = requests.slice(before);
    const summaries = sent.filter(({ stream }) => !stream);
    const lastRequest = sent.at(-1);
    assert.equal(toolRuns.get(prompt), rounds + 1);
    assert.equal(summaries.length, rounds === 1 ? 2 : folded);
    assert.ok(summaries.every(({ tools }) => !tools?.length));
    assert.ok(liveBadge, 'the checkpoint is marked while the turn is running');
    assert.deepEqual(lastRequest.messages.filter(({ role }) => role === 'tool').map(({ tool_call_id }) => tool_call_id),
      rounds > folded ? [`work-${rounds}`] : []);
    const checkpoint = lastRequest.messages.findLast(({ content }) => content?.startsWith?.('[SummaryTool]'))?.content;
    assert.match(checkpoint, /Checkpoint of Finding 1/);
    if (rounds === 1) assert.match(checkpoint, /Finding 1, Finding 99/);
    assert.equal(checkpoint.split('Checkpoint of').length, 2);
    if (rounds > folded) assert.match(JSON.stringify(summaries.at(-1).messages), /Previous handoff:.*Finding 1.*Finding 3/);
    const saved = await page.evaluate(async () => (await import('/js/state.js')).chat().messages.at(-1));
    assert.equal(saved.roundsFrom, folded);
    assert.equal(saved.rounds.length, rounds + 1);
    assert.match(saved.rounds[0].calls[0].result, /^Finding 1: /);
    assert.equal(saved.turnSummary, 'Saved handoff note');
  }

  await page.locator('#newChat').click();
  const inFlight = page.waitForRequest((req) => req.url().endsWith('/mock/chat/completions') &&
    req.postDataJSON()?.messages.some(({ tool_call_id }) => tool_call_id === 'resume-1'));
  await page.locator('#input').fill('Stop and resume work');
  await page.locator('#input').press('Enter');
  await inFlight;
  await page.locator('#btnStop').click();
  await page.locator('#btnSend').waitFor();
  await page.locator('#btnCompact').click();
  await page.locator('.msg.assistant .summary-cache').waitFor({ state: 'attached' });
  const savedReplay = () => page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { buildMessages } = await import('/js/context.js');
    return buildMessages(chat());
  });
  const beforeResumeMessages = await savedReplay();
  const originalAssistantId = await page.locator('.msg.assistant').getAttribute('data-mid');
  const beforeContinue = requests.length;
  await page.locator('.msg.assistant .cont').click();
  await page.getByText('Submitted answer', { exact: true }).waitFor();
  await page.locator('#btnSend').waitFor();
  const continued = requests.slice(beforeContinue);
  assert.equal(continued.length, 2);
  const [resumed, final] = continued;
  assert.deepEqual(resumed.messages, beforeResumeMessages);
  assert.deepEqual(resumed.messages.filter(({ role }) => role === 'user').map(({ content }) => content), ['Stop and resume work']);
  assert.equal(resumed.messages.filter(({ role }) => role === 'system').length, 1);
  assert.ok(resumed.messages.some(({ content }) => content?.startsWith?.('[SummaryTool] Checkpoint of Finding 1')));
  assert.ok(resumed.tools.some((tool) => tool.function.name === 'stub__work'));
  for (const { messages } of continued) {
    assert.doesNotMatch(JSON.stringify(messages), /system_request/);
    assert.deepEqual(messages.filter(({ role }) => role === 'user'), resumed.messages.filter(({ role }) => role === 'user'));
    assert.deepEqual(messages.filter(({ role }) => role === 'system'), resumed.messages.filter(({ role }) => role === 'system'));
  }
  assert.match(final.messages.at(-1).content, /^Finding 3/);
  assert.equal(await page.locator('.msg.assistant').count(), 1);
  assert.equal(await page.locator('.msg.assistant').getAttribute('data-mid'), originalAssistantId);

  const beforePlainContinue = requests.length;
  await page.locator('.msg.assistant .cont').click();
  await page.locator('#btnSend').waitFor();
  assert.equal(requests.length - beforePlainContinue, 1);
  assert.match(await page.locator('.msg.assistant').last().innerText(), /I still have a check to run\./);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /system_request/);

  await page.evaluate(async () => { (await import('/js/state.js')).settings.compactMode = 'background'; });
  await page.locator('#newChat').click();
  const backgroundInFlight = page.waitForRequest((req) => req.url().endsWith('/mock/chat/completions') &&
    req.postDataJSON()?.messages.some(({ tool_call_id }) => tool_call_id === 'resume-1'));
  await page.locator('#input').fill('Background resumes unfinished work');
  await page.locator('#input').press('Enter');
  await backgroundInFlight;
  await page.locator('#btnStop').click();
  await page.locator('#btnSend').waitFor();
  await page.locator('#btnCompact').click();
  await page.locator('.msg.assistant .summary-cache').waitFor({ state: 'attached' });
  const beforeBackgroundMessages = await savedReplay();
  const beforeBackgroundContinue = requests.length;
  await page.locator('.msg.assistant .cont').click();
  await page.getByText('I still have a check to run.', { exact: true }).waitFor();
  await page.locator('#btnSend').waitFor();
  const backgroundCalls = requests.slice(beforeBackgroundContinue).filter(({ stream }) => stream);
  assert.equal(backgroundCalls.length, 1);
  assert.deepEqual(backgroundCalls[0].messages, beforeBackgroundMessages);
  assert.ok(backgroundCalls[0].tools.every(({ function: spec }) => spec.name !== 'submit_answer'));
  assert.equal(await page.locator('.msg.user').count(), 1);

  const countBefore = requests.length;
  const compacted = await page.evaluate(async () => {
    const { compact, buildMessages, prefetchChat } = await import('/js/context.js');
    const { settings } = await import('/js/state.js');
    function chatFor(mode) {
      const messages = Array.from({ length: 3 }, (_, index) => [
        { id: 'user-' + index, role: 'user', content: 'Prompt ' + index },
        { id: 'assistant-' + index, role: 'assistant', content: 'Answer ' + index, turnSummary: 'Handoff ' + index, rounds: [
          { calls: [0, 1].map((call) => ({ id: 'call-' + index + '-' + call, name: 'demo__check', args: '{"secret":1}', result: 'Private result ' + index })) },
          { text: 'Answer ' + index, think: 'Private reasoning ' + index, calls: [] },
        ] },
      ]).flat();
      return { id: 'compact-' + mode, title: mode, messages };
    }
    const result = {};
    settings.contextWindow = 16000;
    for (const mode of ['strip', 'submit']) {
      settings.compactMode = mode;
      const c = chatFor(mode);
      await compact(c);
      await prefetchChat(c);
      result[mode] = buildMessages(c).filter(({ role }) => role !== 'system');
    }
    return result;
  });
  assert.equal(requests.length, countBefore);
  assert.deepEqual(compacted.strip.slice(0, 3).map((message) => message.content), ['Prompt 0', '[Tools called] demo__check', 'Answer 0']);
  assert.doesNotMatch(JSON.stringify(compacted.strip), /Private result 0|Private reasoning 0|Handoff/);
  assert.equal(compacted.strip.filter((message) => message.role === 'tool').length, 2);
  assert.match(JSON.stringify(compacted.submit), /\[SummaryTool\] Handoff 0/);
  assert.doesNotMatch(JSON.stringify(compacted.submit), /Private result 0/);
  const rolling = await page.evaluate(async () => {
    const { compact, buildMessages } = await import('/js/context.js');
    const { settings } = await import('/js/state.js');
    settings.contextWindow = 2400;
    settings.compactMode = 'strip';
    settings.stripSummaryTokens = 640;
    settings.samplingMode = 'provider';
    const turn = (key, length) => [
      { id: 'u-' + key, role: 'user', content: 'fact-' + key + ' ' + 'detail '.repeat(length) },
      { id: 'a-' + key, role: 'assistant', content: 'Answer ' + key },
    ];
    const c = { id: 'rolling-strip', messages: [...turn('FIRST', 1700), ...turn('SECOND', 1)] };
    await compact(c);
    const first = buildMessages(c);
    c.messages.push(...turn('THIRD', 1700), ...turn('LATEST', 1));
    await compact(c);
    return { first, second: buildMessages(c), ids: c.strippedSummary?.ids };
  });
  assert.ok(rolling.first.some(message => message.role === 'system' && /Summary of stripped turns.*fact-FIRST/s.test(message.content)));
  const finalSummary = rolling.second.find(message => message.role === 'system' && message.content.includes('Summary of stripped turns'));
  assert.match(finalSummary?.content, /fact-FIRST.*fact-THIRD/s);
  assert.ok(rolling.second.some(message => message.role === 'user' && message.content.startsWith('fact-LATEST')));
  assert.ok(rolling.ids.includes('u-FIRST') && rolling.ids.includes('u-THIRD'));
  const updates = requests.filter(({ messages }) => messages[0]?.content?.startsWith('Update the running summary')).slice(-2);
  assert.deepEqual(updates.map(request => request.max_tokens), [512, 512]);
  assert.match(updates[1].messages[1].content, /Previous summary:\n.*fact-FIRST.*Newly stripped turns:.*fact-THIRD/s);
  await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { renderThread } = await import('/js/render.js');
    chat().strippedSummary = { text: 'Original summary', ids: [chat().messages[0].id] };
    renderThread();
  });
  await page.getByRole('button', { name: 'Edit summary', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Stripped turns summary' });
  assert.equal(await editor.locator('textarea').inputValue(), 'Original summary');
  await editor.locator('textarea').fill('Manual edit keeps detail 42.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  const replay = await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { buildMessages } = await import('/js/context.js');
    return buildMessages(chat()).find(message => message.role === 'system' && message.content.startsWith('Summary of stripped turns'));
  });
  assert.match(replay.content, /Manual edit keeps detail 42\./);
  const beforeRegen = requests.length;
  await page.evaluate(async () => {
    const { regenerate } = await import('/js/chat.js');
    const { prepareMessages } = await import('/js/context.js');
    const { settings, chat } = await import('/js/state.js');
    Object.assign(settings, { autoCompact: true, compactAt: 45, contextWindow: 3500, compactMode: 'strip', compactKeep: 24 });
    const c = chat();
    const turn = (key, content) => [{ id: 'u-' + key, role: 'user', content }, { id: 'a-' + key, role: 'assistant', content: key }];
    // Compact once to put the usual per-chat cooldown in effect.
    delete c.strippedSummary;
    c.messages = [...turn('warm', 'fact-WARM ' + 'details '.repeat(2500)), ...turn('recent', 'Current')];
    await prepareMessages(c);
    c.messages = [
      ...turn('keep', 'fact-KEEP ' + 'detail '.repeat(980)),
      ...turn('redo', 'Regenerate this older prompt'),
      ...turn('later', 'fact-DROPPED future detail'),
    ];
    c.strippedSummary = { text: 'fact-DROPPED future detail', ids: c.messages.map(message => message.id) };
    await regenerate('a-redo');
  });
  await page.getByText('Regenerated answer', { exact: true }).waitFor();
  const rebuilt = requests.slice(beforeRegen).filter(request => request.messages[0]?.content?.startsWith('Update the running summary')).at(-1);
  assert.match(rebuilt?.messages[1].content, /Newly stripped turns:\nUSER: fact-KEEP/);
  assert.doesNotMatch(rebuilt.messages[1].content, /fact-DROPPED|Previous summary:/);
  const regenerated = requests.slice(beforeRegen).find(request => request.stream && request.messages.at(-1)?.content === 'Regenerate this older prompt');
  assert.ok(regenerated);
  assert.match(regenerated.messages.find(message => message.content.startsWith('Summary of stripped turns'))?.content, /fact-KEEP/);
  assert.doesNotMatch(JSON.stringify(regenerated.messages), /fact-DROPPED/);
  assert.deepEqual(errors, []);
  console.log('Submit answer, hidden recovery, live checkpoints, cached handoff and rolling Strip summaries passed');
} finally {
  await browser?.close();
  if (server.exitCode == null) {
    server.kill();
    await once(server, 'exit');
  }
  rmSync(work, { recursive: true, force: true });
}
