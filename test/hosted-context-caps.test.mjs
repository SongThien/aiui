import assert from 'node:assert/strict';
import { HostedContextManager } from '../js/server-context.mjs';
import { estimatePrompt } from '../js/prompt-estimate.mjs';
import { replayChat, strippedSummaryPrompt } from '../js/prompt-data.mjs';
import { planEarlierTurnSummary, retainCompactionAfterRoundCut, useSavedToolSummary, setTurnSummary } from '../js/compaction-policy.mjs';
import { summarizeParts, summaryPart, summaryText } from '../js/summary-core.mjs';
import { storedPrompt } from '../server-prompt.js';

{
  const continued = {
    rounds: [{ text: 'Already submitted' }],
    turnSummary: 'Summary from before Continue',
    contextFold: { upto: 0, complete: true },
    contextResumeFrom: 1,
  };
  retainCompactionAfterRoundCut(continued);
  assert.equal(continued.turnSummary, 'Summary from before Continue');
  assert.equal(continued.contextFold.complete, true);
  assert.equal(continued.contextResumeFrom, 1);
  setTurnSummary(continued, 'Details from a later Continue');
  setTurnSummary(continued, 'Another Continue');
  retainCompactionAfterRoundCut(continued);
  assert.equal(continued.turnSummary, 'Summary from before Continue');
  assert(!JSON.stringify(continued).includes('later Continue'));

  const incomplete = {
    rounds: [{ calls: [{ name: 'demo' }] }],
    turnSummary: 'Summary of the complete reply',
    contextFold: { upto: 1, complete: true },
    roundsFrom: 1,
    earlySummary: 'Summary of the first round only',
    contextSummaryUndo: {
      earlySummary: { scope: [1], text: 'Earlier wording', applied: 'Summary of the first round only' },
      turnSummary: { scope: [1], text: 'Earlier reply', applied: 'Summary of the complete reply' },
    },
  };
  retainCompactionAfterRoundCut(incomplete);
  assert.equal(incomplete.contextFold, undefined);
  assert.equal(incomplete.turnSummary, undefined);
  assert.equal(incomplete.earlySummary, 'Summary of the first round only');
  assert.deepEqual(Object.keys(incomplete.contextSummaryUndo), ['earlySummary']);
}

const images = Array.from({ length: 29 }, (_, i) => ({
  type: 'image_url', image_url: { url: 'aiui-media://image-' + i },
}));
const original = [
  { role: 'system', content: 's'.repeat(68_000) },
  { role: 'user', content: [{ type: 'text', text: 'Continue.' }, ...images] },
  ...Array.from({ length: 40 }, () => ({ role: 'assistant', content: '', reasoning_content: 'r'.repeat(10_000) })),
  ...Array.from({ length: 10 }, () => ({ role: 'tool', content: 't'.repeat(1_000) })),
];
const round = (tokens) => ({ text: '', think: '', calls: [{ name: 'demo', args: '{}', result: 'ok' }], usage: { prompt_tokens: tokens }, ms: 1 });
const setup = (autoCompact = true, { saved, previous = [], count, messages = original, replay = false, model, window = 262144, initial, respond } = {}) => {
  const assistant = saved ? structuredClone(saved) : { id: 'fixture', role: 'assistant', rounds: [], content: '', thinking: '', toolCalls: [] };
  let head = 0, misses = 0, summaries = 0;
  let meta = initial;
  const summaryKinds = [];
  const compactionTargets = [];
  const record = () => ({ head, value: { ...meta, providerId: 'fixture-provider', messages: [...previous, assistant] } });
  const run = { assistant, controller: new AbortController() };
  const context = new HostedContextManager({
    run,
    continued: !!saved,
    source: { delta: { kind: 'chat', caps: { ctx: window } } },
    toolNames: [],
    record,
    checkpoint: (_, history) => {
      if (history) {
        assert.equal(history.head, head);
        if (history.meta) meta = history.meta;
        if (history.messages) previous = previous.slice(0, history.keep).concat(history.messages.slice(0, -1));
      }
      head++;
    },
    prefsFor: () => ({ autoCompact, compactMode: 'submit', compactAt: 85, compactKeep: 24, compactRounds: 5, disabledTools: [] }),
    getPrompt: ({ delta }, url) => ({
      target: url || 'http://mock/v1/chat/completions',
      generation: { model },
      kind: delta.kind,
      messages: delta.kind === 'summary' ? [{ role: 'user', content: 'Summarize prior work.' }]
        : delta.kind === 'stripped-summary' ? strippedSummaryPrompt(record().value, delta.ids, delta.maxChars, delta.maxTokens, false, 'submit')
        : replay ? replayChat(record().value, { systemPrompt: '', compactMode: 'submit' }, { think: true }, {
          startAt: delta.fromTurn == null ? 0 : record().value.messages.findIndex(({ id }) => id === delta.fromTurn),
          rawTurn: delta.rawTurn, omitRollingSummary: delta.omitRollingSummary,
        })
          : structuredClone(messages),
    }),
    getTools: () => [],
    providerMessages: (value) => value,
    publish: () => compactionTargets.push(run.compactionTarget),
    readPromptJson: ({ target, kind }, payload) => {
      if (target.endsWith('/input_tokens')) {
        misses++;
        const counted = count?.(payload);
        return typeof counted === 'number' ? { input_tokens: counted } : counted;
      }
      summaryKinds.push(kind);
      if (respond) return respond(payload, kind);
      if (kind === 'stripped-summary') {
        const transcript = payload.at(-1).content;
        assert.match(transcript, /ASSISTANT HANDOFF: Handoff 0/);
        assert.match(transcript, /Final answer 0/);
        assert.doesNotMatch(transcript, /Current request|old raw tool result/);
      }
      summaries++; return { choices: [{ message: { content: 'Keep the handoff.' } }] };
    },
  });
  return { context, assistant, record, summaryKinds, compactionTargets, counts: () => ({ misses, summaries }) };
};
const request = (context, retryingOverflow = false) => context.prepareRequest({ retryingOverflow });

const continuedWithoutWindow = setup(true, {
  saved: { id: 'continued', role: 'assistant', rounds: [round(100)] },
  window: 0,
  count: (payload) => {
    assert.deepEqual(payload, original);
    return { input_tokens: 512677, exact: false };
  },
});
assert.deepEqual((await request(continuedWithoutWindow.context)).stats, { used: 512677, exact: false });
assert.equal(continuedWithoutWindow.counts().misses, 1);

const plain = setup(false);
assert.deepEqual((await request(plain.context)).messages, original);
await assert.rejects(request(plain.context, true), /Context window exceeded/);
assert.equal(plain.assistant.hostedContextTrim, undefined);
const impossible = setup(true, { messages: [{ role: 'user', content: 'x'.repeat(1_200_000) }] });
await assert.rejects(request(impossible.context), /Context window exceeded/);

// Browser replay and the actual server prompt builder agree. Serving or
// previewing a saved chat may not expand previously shortened messages.
const savedChat = { id: 'saved_chat', messages: [
  { role: 'user', content: 'Previous request', files: [{ kind: 'image', mediaId: 'test-image' }] },
  { role: 'assistant', content: 'x'.repeat(12_000), hostedContextTrim: 5 },
  { id: 'next-turn', role: 'user', content: 'Next turn' },
] };
const caps = { vision: true, ctx: 262144 };
const serverBuilt = await storedPrompt({ record: () => ({ value: savedChat, head: 'v1' }), store: { get: () => ({}) } },
  { providers: [{ baseUrl: 'http://mock/v1', model: 'test' }] },
  { chatId: savedChat.id, head: 'v1', delta: { kind: 'chat', caps } });
const clientReplay = replayChat(savedChat, { systemPrompt: '' }, caps);
assert.equal(serverBuilt.historyTrimPasses, 5);
assert.deepEqual(serverBuilt.messages.slice(-3), clientReplay);
assert.equal(clientReplay[0].content[1].image_url.url, 'aiui-media://test-image');
assert(clientReplay[1].content.length < 500);
assert.equal(savedChat.messages[1].content.length, 12_000);
// Appending a fifth tool result used to retroactively shorten the first one.
const toolTurn = { role: 'assistant', hostedContextTrim: 5, hostedTrimRounds: 1, rounds: [] };
const scopedChat = { messages: [...savedChat.messages, toolTurn] };
let prefix = [];
for (let i = 0; i < 8; i++) {
  const next = round(1500);
  next.calls[0].result = 'result '.repeat(600);
  toolTurn.rounds.push(next);
  const replay = replayChat(scopedChat, { systemPrompt: '' }, caps);
  assert.deepEqual(replay.slice(0, prefix.length), prefix);
  assert.equal(replay.at(-1).content, next.calls[0].result);
  prefix = replay;
}
const rawTurn = await storedPrompt({ record: () => ({ value: savedChat, head: 'v1' }), store: { get: () => ({}) } },
  { providers: [{ baseUrl: 'http://mock/v1', model: 'test' }] },
  { chatId: savedChat.id, head: 'v1', delta: { kind: 'chat', caps, fromTurn: 'next-turn', rawTurn: true } });
assert.deepEqual(rawTurn.messages, [{ role: 'user', content: 'Next turn' }]);
const chatWithSummary = { ...savedChat, strippedSummary: { text: 'Earlier handoff', ids: [] } };
const projection = replayChat(chatWithSummary, { systemPrompt: 'Instructions' }, caps, { startAt: 2, omitRollingSummary: true });
assert.deepEqual(projection.map(({ content }) => content), ['Instructions', 'Next turn']);

const previous = [
  { id: 'old-user', role: 'user', content: 'Earlier request' },
  { id: 'old-assistant', role: 'assistant', turnSummary: 'Handoff 0',
    rounds: [
      { ...round(0), think: 'r'.repeat(900_000), calls: [{ name: 'demo', args: '{}', result: 'old raw tool result' }] },
      { text: 'Final answer 0', think: 'old final reasoning', calls: [] },
    ] },
  { id: 'new-user', role: 'user', content: 'Current request' },
];
const turns = { messages: ['oldest', 'older', 'recent', 'current'].map((id) => ({ id, role: 'user' })) };
const keepTarget = 24_000;
const probes = [];
const measured = (current) => (startAt, rawTurn) => {
  probes.push([startAt, rawTurn]);
  return rawTurn ? current : [30_000, 21_601, 21_600, current][startAt];
};
assert.deepEqual((await planEarlierTurnSummary(turns, {}, keepTarget, measured(16_801), { used: 20_000 })).ids,
  ['oldest', 'older', 'recent']);
assert.deepEqual(probes.splice(0), [[3, true]], 'heavy current turn skips trying older turns');
assert.deepEqual((await planEarlierTurnSummary(turns, {}, keepTarget, measured(16_800))).ids, ['oldest', 'older']);
assert.deepEqual(probes, [[3, true], [2, false], [1, false]], 'keep the newest suffix until the first turn would exceed 90%');
const reasoningTurn = { role: 'assistant', turnSummary: 'Reasoned handoff',
  rounds: [{ text: 'Answer from reasoning', think: 'Private reasoning', calls: [] }] };
assert(useSavedToolSummary(reasoningTurn, { compactMode: 'submit' }));
assert.deepEqual(replayChat({ messages: [reasoningTurn] }, { compactMode: 'submit', systemPrompt: '' }, { think: true })
  .map(({ content }) => content), ['[SummaryTool] Reasoned handoff', 'Answer from reasoning']);
const active = { id: 'active', role: 'assistant', content: '', thinking: '', toolCalls: [], rounds: [round(0), round(0)] };
const longHistory = setup(true, { previous, saved: active, replay: true, count: estimatePrompt });
const firstShortPrompt = await request(longHistory.context);
assert(firstShortPrompt.stats.used < 65000);
assert(firstShortPrompt.messages.some(({ content }) => content === '[SummaryTool] Handoff 0'));
assert(firstShortPrompt.messages.some(({ content }) => content === 'Final answer 0'));
assert.doesNotMatch(JSON.stringify(firstShortPrompt.messages), /old final reasoning|old raw tool result/);
assert.equal(firstShortPrompt.messages.filter(({ role }) => role === 'tool').length, 2);
assert.equal(longHistory.counts().summaries, 0);
// The active turn alone exceeds 70% of Keep, but stage one already fits.
const stageOneOnly = setup(true, { previous, saved: active, replay: true,
  count: payload => payload.some(m => m.reasoning_content?.length > 800000) ? 240000 : 60000 });
await request(stageOneOnly.context);
assert.deepEqual(stageOneOnly.summaryKinds, []);
assert.equal(stageOneOnly.assistant.roundsFrom, undefined);
const persisted = longHistory.record().value.messages.slice(0, -1);
assert.deepEqual(persisted[1].contextFold, { upto: 1, complete: true });
assert.equal(persisted[1].rounds[0].think.length, 900_000);
const followingTurn = setup(true, { previous: persisted, saved: active, replay: true, count: estimatePrompt });
assert.deepEqual((await request(followingTurn.context)).messages, firstShortPrompt.messages);

const largeEarlierTurn = [{ ...previous[0], content: 'Earlier request ' + 'x'.repeat(900_000) }, ...previous.slice(1)];
const trimEarlier = setup(true, { previous: largeEarlierTurn, saved: active, replay: true, count: estimatePrompt });
const afterTurns = await request(trimEarlier.context);
assert.deepEqual(trimEarlier.summaryKinds, ['stripped-summary']);
assert.deepEqual(trimEarlier.record().value.strippedSummary.ids, ['old-user', 'old-assistant']);
assert.equal(afterTurns.messages.filter(({ role }) => role === 'tool').length, 2);
assert(afterTurns.messages.some(({ content }) => content === 'Current request'));
assert.equal(trimEarlier.assistant.earlySummary, undefined);

const largeActive = { ...active, rounds: [{ ...round(0), think: 'a'.repeat(900_000) }, round(0)] };
const allPhases = setup(true, { previous: largeEarlierTurn, saved: largeActive, replay: true, count: estimatePrompt });
const afterRounds = await request(allPhases.context);
assert.deepEqual(allPhases.summaryKinds, ['stripped-summary', 'summary']);
assert.deepEqual(allPhases.compactionTargets, ['Turn 1', undefined, 'Turn 2 · Round 1', undefined]);
assert.equal(allPhases.assistant.roundsFrom, 1);
assert.equal(afterRounds.messages.filter(({ role }) => role === 'tool').length, 1);

const rawBelowThreshold = [{ role: 'user', content: 'x'.repeat(720_000) }];
const measuredTurn = setup(false, { model: 'calibrated', messages: rawBelowThreshold });
assert((await request(measuredTurn.context)).stats.used < 222822);
measuredTurn.context.appendAssistantRound(round(239696));
assert.equal(measuredTurn.assistant.hostedPromptCalibration.actual, 239696);
const nextTurn = setup(false, { previous: [measuredTurn.assistant], model: 'calibrated', messages: rawBelowThreshold });
assert.equal((await request(nextTurn.context)).stats.used, 239696);
const changedModel = setup(false, { previous: [measuredTurn.assistant], model: 'other', messages: rawBelowThreshold });
assert((await request(changedModel.context)).stats.used < 222822);

const rolling = { strippedSummary: { text: 'prev '.repeat(450), ids: ['old'] },
  messages: [{ role: 'user', id: 'next', content: 'KEEP_THIS_REQUIREMENT' }] };
assert.match(strippedSummaryPrompt(rolling, ['next'], 1024)[1].content, /KEEP_THIS_REQUIREMENT/);

for (const tokens of [5000, 5001]) {
  const text = 'x'.repeat(tokens * 4);
  const notes = setup(true, { initial: { strippedSummary: { text, ids: ['old'] } },
    window: 16384, replay: true, count: payload => payload.some(m => m.content?.includes?.('Summary of stripped turns') && m.content.includes(text))
      ? 14500 : estimatePrompt(payload),
    respond(payload) {
      assert.match(payload[0].content, /Condense this old/);
      return { choices: [{ finish_reason: 'stop', message: { content: 'short version' } }] };
    } });
  await request(notes.context);
  assert.equal(notes.record().value.strippedSummary.text, tokens === 5000 ? text : 'short version');
  assert.equal(notes.summaryKinds.length, tokens === 5000 ? 0 : 1);
}

for (const [previous, saved] of [[largeEarlierTurn, active], [[], largeActive]]) {
  const truncated = setup(true, { previous, saved, replay: true, count: estimatePrompt,
    respond: () => ({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] }) });
  await assert.rejects(request(truncated.context), /Incomplete summary/);
  assert.equal(truncated.record().value.strippedSummary, undefined);
  assert.equal(truncated.assistant.roundsFrom, undefined);
}
assert.throws(() => summaryText({ text: '<think>unfinished' }), /empty summary/);
const transcript = 'first' + '😀'.repeat(9000) + 'last tool result';
const segments = [];
const merged = await summarizeParts(transcript, 1500,
  part => ({ part, messages: summaryPart(transcript, part) }),
  prompt => estimatePrompt(prompt.messages),
  ({ part, messages }) => {
    if (segments.length) assert.match(messages[0].content, /Previous handoff:/);
    const slice = transcript.slice(part.start, part.end);
    assert(slice.isWellFormed());
    segments.push(slice);
    return slice.endsWith('last tool result') ? 'complete' : 'partial handoff';
  });
assert.equal(segments.join(''), transcript);
assert.equal(merged, 'complete');
console.log('PASS  Hosted compaction stages, append-only replay, and hard limits');
