import assert from 'node:assert/strict';
import { HostedContextManager } from '../js/server-context.mjs';
import { estimatePrompt } from '../js/prompt-estimate.mjs';
import { replayChat } from '../js/prompt-data.mjs';
import { storedPrompt } from '../server-prompt.js';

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
const setup = (autoCompact = true, { saved, previous = [], count, messages = original } = {}) => {
  const assistant = saved ? structuredClone(saved) : { id: 'fixture', role: 'assistant', rounds: [], content: '', thinking: '', toolCalls: [] };
  let head = 0, misses = 0, summaries = 0;
  const context = new HostedContextManager({
    run: { assistant, controller: new AbortController() },
    continued: !!saved,
    source: { delta: { kind: 'chat', caps: { ctx: 262144 } } },
    toolNames: [],
    record: () => ({ head, value: { messages: [...previous, assistant] } }),
    checkpoint: () => { head++; },
    prefsFor: () => ({ autoCompact, compactMode: 'submit', compactAt: 85, compactKeep: 24, compactRounds: 5, disabledTools: [] }),
    getPrompt: ({ delta }, url) => ({
      target: url || 'http://mock/v1/chat/completions',
      messages: delta.kind === 'summary' ? [{ role: 'user', content: 'Summarize prior work.' }] : structuredClone(messages),
    }),
    getTools: () => [],
    providerMessages: (value) => value,
    publish: () => {},
    readPromptJson: ({ target }, payload) => {
      if (target.endsWith('/input_tokens')) { misses++; return count ? { input_tokens: count(payload) } : null; }
      summaries++; return { choices: [{ message: { content: 'Keep the handoff.' } }] };
    },
  });
  return { context, assistant, counts: () => ({ misses, summaries }) };
};
const request = (context, retryingOverflow = false) => context.prepareRequest({ retryingOverflow });

const { context, assistant, counts } = setup();
const full = await request(context);
assert.deepEqual(full.messages, original);
context.appendAssistantRound(round(223600));
context.appendAssistantRound(round(223600));
const compacted = await request(context);
assert(estimatePrompt(compacted.messages) < estimatePrompt(full.messages) * 0.5);
assert.equal(assistant.earlySummary, 'Keep the handoff.');
context.appendAssistantRound(round(79974));
const following = await request(context);
assert(JSON.stringify(following.messages) === JSON.stringify(compacted.messages), 'next tool round must not expand the compacted prompt');
assert.equal(assistant.earlySummary, 'Keep the handoff.');
assert.deepEqual(counts(), { misses: 1, summaries: 1 }, 'short next round should not summarize again');
assert.deepEqual(following.messages[1].content, original[1].content, 'image attachments are not pruned by the sticky text caps');
assert.equal(original[2].reasoning_content.length, 10000);

// Only the checkpoint survives a new hosted run (server and browser restart).
const resumed = setup(true, { saved: assistant });
assert.deepEqual((await request(resumed.context)).messages, compacted.messages);
assert.equal(resumed.counts().summaries, 0);

// Older chats have no trim metadata; a previously compacted turn is fitted
// even when the cold estimator does not realize it would replay at 244K.
const legacy = structuredClone(assistant);
delete legacy.hostedContextTrim;
legacy.rounds = [round(244000)];
legacy.roundsFrom = 0;
const cold = setup(true, { saved: legacy });
const coldFirst = await request(cold.context);
assert(estimatePrompt(coldFirst.messages) < 65000);
assert.equal(cold.counts().summaries, 0, 'sole/latest outstanding round must not be summarized');
assert.deepEqual(coldFirst.messages[1].content, original[1].content);

// Also exercise a tokenizer that can see the full 244K on the first request.
const exact = setup(true, { saved: legacy, count: (payload) => Math.ceil(estimatePrompt(payload) * 1.65) });
const exactFirst = await request(exact.context);
assert(exactFirst.stats.exact && exactFirst.stats.used < 222822);
assert(exact.counts().misses > 1, 'check the final fitted request too');
assert.equal(exact.counts().summaries, 0);

const impossible = setup(true, { saved: legacy, messages: [{ role: 'user', content: 'x'.repeat(1_200_000) }] });
await assert.rejects(request(impossible.context), /Context window exceeded/);

// A new message after restart is not a Continue. The previous turn's saved
// trim must still be the floor, even if the cold estimate looks small enough.
const stoppedBeforeReply = setup(true, { previous: [assistant] });
const separateTurn = await request(stoppedBeforeReply.context);
assert.deepEqual(separateTurn.messages, compacted.messages);
assert.equal(stoppedBeforeReply.counts().summaries, 0);
assert.equal(stoppedBeforeReply.assistant.rounds.length, 0);
const crossTurnStop = setup(true, { saved: stoppedBeforeReply.assistant, previous: [assistant] });
assert.deepEqual((await request(crossTurnStop.context)).messages, compacted.messages);

// Browser replay and the actual server prompt builder agree. Serving or
// previewing a saved chat may not expand previously shortened messages.
const savedChat = { id: 'saved_chat', messages: [
  { role: 'user', content: 'Previous request', files: [{ kind: 'image', mediaId: 'test-image' }] },
  { role: 'assistant', content: 'x'.repeat(12_000), hostedContextTrim: 5 },
  { role: 'user', content: 'Next turn' },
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

const overflow = setup(false);
assert.deepEqual((await request(overflow.context)).messages, original, 'a new turn starts without sticky caps');
const retried = await request(overflow.context, true);
assert.equal(overflow.assistant.hostedContextTrim, 5, 'save truncation before any response tokens arrive');
assert(estimatePrompt(retried.messages) < estimatePrompt(original));
overflow.context.appendAssistantRound(round(76000));
assert(JSON.stringify((await request(overflow.context)).messages) === JSON.stringify(retried.messages), 'overflow fallback must not expand either');
console.log('PASS  Hosted compact/overflow text limits carry across tool rounds without changing saved history or images');
