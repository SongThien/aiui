import { checkpointIndex, replayChat, replaySummary, roundsTranscript, stripSummaryTokenLimit, strippedSummaryPrompt, SUMMARIZE_NUDGE } from './prompt-data.mjs';

import { capsOf, chatHistoryOffset, compactEarlierChatTurns, flushServerChats, prov, requestPrefs, saveChats } from './state.js';
import { api } from './server-api.js';
import { applyToolCompaction, compactionAllowance, contextBudget, keptToolRounds, planEarlierTurnSummary, planToolCompaction, useSavedToolSummary } from './compaction-policy.mjs';
import { startsChatTurn } from './chat-window.mjs';
import { compactMode } from './submission.mjs';
import { apiBase, headers, readSse } from './chat.js';
import { dismiss, notify, toast } from './util.js';
import { anchoredEstimate, armTokens, estimate, requestTokens, scaledEstimate, textTokens } from './context-tokens.js';
import { buildMessages } from './context-history.js';
import { SUMMARY_THRESHOLD, replayNotes, replaceNote, summarizeParts, summaryPart, summaryText } from './summary-core.mjs';
import { compactingRounds, compactingTurns } from './context-inspection.mjs';
import { paintCompactionProgress } from './render.js';

export { KEEP_ROUNDS } from './compaction-policy.mjs';
const KEEP_TOOL_TURNS = 2;
const compactionTargets = new WeakMap();
export const localCompactionTarget = (chat) => compactionTargets.get(chat);

async function withCompactionTarget(c, label, task) {
  compactionTargets.set(c, label);
  paintCompactionProgress(c, label);
  try {
    return await task();
  } finally {
    compactionTargets.delete(c);
    paintCompactionProgress(c);
  }
}

/* How many of the freshest tool rounds a fold leaves verbatim. Raising it keeps
   the model's own recent tool work word-for-word — at the cost of a deeper fold
   into the older turns to reach the compact-keep allowance. */
const rawRounds = (c) => keptToolRounds(requestPrefs(c));

const lastAssistant = (c) => c.messages.findLast((m) => m.role === 'assistant');

/* How much of the window remains after compaction (Settings → General). */
export const compactAllowance = (window, c) => compactionAllowance(window, requestPrefs(c));

/* The in-conversation summary pass: the turn's beginning is sent back in its
   real message form (user message, assistant tool calls, tool results), ending
   with one line from the assistant and a user nudge. The model's answer is the
   summary — written as a continuation of this very conversation, not a digest
   of a re-transcribed file, so the next request reads as one continuous chat. */
export { SUMMARIZE_NUDGE };
/* The window in force, and how much of it the request may use. The reply still
   needs room, so the configured max_tokens (or a slice of the window) is held
   back, plus a small margin for the rough estimate. */
export function budget(p = prov(), caps = capsOf(p), c) {
  return contextBudget(requestPrefs(c), caps.ctx);
}

const hasToolCalls = (m) => m.role === 'assistant' && (m.rounds?.some((r) => r.calls?.length) || m.toolCalls?.length);

function recentToolTurns(c, omit) {
  return c.messages.filter((m) => m !== omit && hasToolCalls(m)).slice(-KEEP_TOOL_TURNS);
}

function toolFoldKeep(a) {
  if (!a.rounds?.length) return 0;
  let lastCall = -1;
  for (let i = 0; i < a.rounds.length; i++) if (a.rounds[i].calls?.length) lastCall = i;
  // Keep the answer after the final call; if the turn has no answer yet, keep
  // its last tool round rather than replaying an empty assistant turn.
  return Math.max(1, a.rounds.length - lastCall - 1);
}

/* One non-streaming completion for optional background summaries (works with
   SSE-only servers too). */
import { providerFetch } from './provider-delta.js';
import { estimateSavedPrompt, useStoredPrompt } from './prompt-source.js';

const ASK_TIMEOUT = 300_000;

export async function askOnce(messages, p = prov(), maxTokens = 900, samplingMode = 'provider', signal, { limitOutput = false, summary = false } = {}) {
  const body = { model: p.model || undefined, messages, stream: false };
  if (samplingMode === 'custom') {
    body.temperature = 0.3;
  }
  if (maxTokens > 0 && (samplingMode === 'custom' || limitOutput)) body.max_tokens = maxTokens;
  const timeout = AbortSignal.timeout(ASK_TIMEOUT);
  const res = await providerFetch(apiBase(p) + '/chat/completions', body, {
    headers: headers(p), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, provider: p,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} — ${t.slice(0, 200) || res.statusText}`);
  }
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    const j = await res.json();
    if (summary) return summaryText(j.choices?.[0]);
    return j.choices?.[0]?.message?.content || j.choices?.[0]?.text || '';
  }
  let out = '', finish;
  for await (const chunk of readSse(res, signal)) {
    finish ||= chunk.choices?.[0]?.finish_reason;
    const d = chunk.choices?.[0]?.delta || chunk.choices?.[0]?.message;
    if (typeof d?.content === 'string') out += d.content;
  }
  return summary ? summaryText({ text: out, finish_reason: finish }) : out;
}

/* Keep the user request, previous handoff and completed tool rounds in their
   original roles when possible. Fall back to a sized transcript if they do not fit. */
async function createRoundsSummary(c, p, a, from, upto, signal, { history = c, head } = {}) {
  const source = { kind: 'summary', assistantId: a.id, from, upto, passes: [] };
  const caps = capsOf(p);
  const { limit } = budget(p, caps, c);
  const req = useStoredPrompt(replaySummary(history, requestPrefs(c), caps, a, from, upto), c, p, source, head);
  const complete = messages => askOnce(messages, p, 0, requestPrefs(c).samplingMode, signal, { summary: true });
  const measure = async (messages) => {
    signal?.throwIfAborted();
    const exact = await requestTokens(messages, null, p).catch(() => null);
    return exact ?? estimate(messages, null, p);
  };
  if (limit <= 0 || await measure(req) <= limit) return complete(req);
  const transcript = roundsTranscript(history, a, from, upto);
  return summarizeParts(transcript, limit,
    part => useStoredPrompt(summaryPart(transcript, part), c, p, { ...source, part }, head), measure, complete);
}

export async function regenerateContextSummary(c, { value: history, head }, entry, signal) {
  const p = prov(c);
  const prefs = requestPrefs(c);
  let request;
  let maxTokens = 0;
  if (entry.assistantId) {
    const a = history.messages.find(({ id }) => id === entry.assistantId);
    return createRoundsSummary(c, p, a, 0, entry.upto || a.rounds.length, signal, { history, head });
  } else {
    const { limit } = budget(p, capsOf(p), c);
    maxTokens = Math.min(stripSummaryTokenLimit(prefs.stripSummaryTokens), limit ? Math.max(128, Math.floor(limit / 4)) : Infinity);
    const maxChars = limit ? Math.min(24000, Math.max(1, (limit - maxTokens) * 2)) : 24000;
    const prompt = strippedSummaryPrompt(history, entry.ids, maxChars, maxTokens, true);
    request = useStoredPrompt(prompt, c, p, { kind: 'original-context-summary', key: entry.key, maxChars, maxTokens }, head);
  }
  const text = (await askOnce(request, p, maxTokens, prefs.samplingMode, signal, { limitOutput: true, summary: true }))?.trim();
  signal.throwIfAborted();
  if (!text) throw new Error('The model returned an empty summary.');
  return text;
}

async function summarizeStrippedTurns(c, p, caps, limit, used, tools, signal, omitRollingSummary) {
  const previous = c.strippedSummary;
  const lastMessage = c.messages.at(-1)?.id;
  let history = c;
  if (chatHistoryOffset(c)) {
    if (!await flushServerChats(false, c.id)) throw new Error('Could not save the chat before summarizing earlier turns.');
    const { value } = await api('chats/' + encodeURIComponent(c.id) + '?all=1', 'GET', undefined, { signal });
    if (!value) throw new Error('Earlier turns are unavailable.');
    history = value;
  }
  const prefs = requestPrefs(c);
  const covered = new Set(previous?.ids || []);
  const plan = await planEarlierTurnSummary(history, prefs, limit, async (startAt, rawTurn) => {
    signal?.throwIfAborted();
    const msgs = useStoredPrompt(replayChat(history, prefs, caps, { startAt, rawTurn, omitRollingSummary }), c, p, {
      kind: 'chat', fromTurn: history.messages[startAt].id, rawTurn, omitRollingSummary,
    });
    const specs = rawTurn ? null : tools;
    const exact = await requestTokens(msgs, specs, p).catch(() => null);
    return exact ?? scaledEstimate(estimate(msgs, specs, p), c.id);
  }, { used, includeStripped: prefs.compactMode === 'strip' });
  if (!plan) return false;
  signal?.throwIfAborted();
  const { ids, maxChars, maxTokens } = plan;
  const prompt = useStoredPrompt(strippedSummaryPrompt(history, ids, maxChars, maxTokens, false, prefs.compactMode), c, p, { kind: 'stripped-summary', ...plan });
  const text = (await withCompactionTarget(c, compactingTurns(history, ids), () =>
    askOnce(prompt, p, maxTokens, prefs.samplingMode, signal, { limitOutput: true, summary: true })))?.trim();
  signal?.throwIfAborted();
  if (!text) throw new Error('The model returned an empty summary.');
  if (c.strippedSummary !== previous || c.messages.at(-1)?.id !== lastMessage) return false;
  c.strippedSummary = { text, ids: [...covered, ...ids] };
  saveChats();
  return true;
}

/* Reuse a note covering the requested rounds when one exists. */
async function compactRounds(c, p, a, { generate = false, keep = rawRounds(c), from = a?.roundsFrom || 0, signal } = {}) {
  signal?.throwIfAborted();
  if (!a || a.role !== 'assistant' || !a.rounds?.length) return false;
  if (typeof a.contextAnswerOnly === 'string' && a.contextResumeFrom == null) return false;
  const upto = a.rounds.length - keep;
  if (upto <= from) return false; // nothing new since the last rounds-compaction

  if (generate && a.aborted) {
    const pending = prefetchJobs.get(`${a.id}:${upto}`);
    if (pending) await pending;
  }

  // A prefetched note covering this boundary — or a deeper one, which folds
  // more — attaches instantly without a completion request.
  const cache = a.prefetched || {};
  const deep = Object.keys(cache).map(Number).filter((k) => k > from && k >= upto).sort((x, y) => x - y)[0];
  if (deep != null) {
    applyToolCompaction(a, { kind: 'summary', upto: deep }, cache[deep]);
    saveChats();
    return true;
  }

  if (generate) {
    let text;
    try {
      const label = compactingRounds(c, a, from, upto, { numberedTurn: !chatHistoryOffset(c) });
      text = await withCompactionTarget(c, label, () => createRoundsSummary(c, p, a, from, upto, signal));
      signal?.throwIfAborted();
    } catch (err) {
      signal?.throwIfAborted();
      toast(`Could not summarise this tool turn: ${err.message}`, 'err');
      return false;
    }
    applyToolCompaction(a, { kind: 'summary', upto }, text);
    saveChats();
    return true;
  }

  return false;
}

async function shortenNotes(c, p, prefs, limit, signal) {
  let changed = false;
  for (const note of replayNotes(c, prefs.compactMode)) {
    if (new TextEncoder().encode(note.text).length <= SUMMARY_THRESHOLD) continue;
    const source = { kind: 'shorten-summary', field: note.field, assistantId: note.assistantId };
    const probe = blank => requestTokens(useStoredPrompt([{ role: 'user', content: blank ? '' : note.text }],
      c, p, { ...source, blank }), null, p).catch(() => null);
    const count = await probe(false);
    const tokens = count == null ? scaledEstimate(textTokens(note.text, p), c.id) : count - (await probe(true) ?? 0);
    if (tokens <= SUMMARY_THRESHOLD) continue;
    const last = c.messages.at(-1);
    const text = await withCompactionTarget(c, compactingTurns(c, note.ids), () =>
      summarizeParts(note.text, limit,
        part => useStoredPrompt(summaryPart(note.text, part, true), c, p, { ...source, part }),
        async messages => (await requestTokens(messages, null, p).catch(() => null)) ?? scaledEstimate(estimate(messages, null, p), c.id),
        messages => askOnce(messages, p, 2048, prefs.samplingMode, signal, { limitOutput: true, summary: true })));
    signal?.throwIfAborted();
    if (c.messages.at(-1) !== last) throw new Error('The chat changed during compaction.');
    if (text.length >= note.text.length) throw new Error('The model did not shorten the summary.');
    replaceNote(c, note, text);
    saveChats();
    changed = true;
  }
  return changed;
}

/* Use saved tool handoffs first, then summarize whole older turns. The
   current turn's tool rounds are the last place to free space. */
async function compactNow(c, p = prov(c), { tools = null, activeTurn = false, force = false, manual = false, required = false, signal, threshold } = {}) {
  signal?.throwIfAborted();
  notify('Compacting the conversation…', 'wait', { id: 'compact-' + c.id, title: `Compacting ${c.title || 'chat'}` });
  const caps = capsOf(p);
  const b = budget(p, caps, c);
  if (!b.window) return false;
  armTokens(p);
  const target = Math.min(compactAllowance(b.window, c), threshold ?? b.limit, required ? b.threshold : b.limit);
  const mode = compactMode(requestPrefs(c).compactMode);
  const foldRounds = mode === 'background' ? (message, opts) => compactRounds(c, p, message, opts) : (message, { keep, complete }) => {
    const rounds = message.rounds || [];
    const lastTool = rounds.reduce((latest, round, index) => round.calls?.length ? index : latest, -1);
    const upto = complete ? lastTool + 1 : Math.max(0, rounds.length - keep);
    if ((!complete && upto <= (message.contextFold?.upto || 0))
      || (message.contextFold?.upto === upto && message.contextFold?.complete === complete)) return false;
    message.contextFold = { upto, complete };
    delete message.contextResumeFrom;
    return true;
  };
  const live = activeTurn || manual ? lastAssistant(c) : null;

  const body = async () => {
    const msgs = useStoredPrompt(buildMessages(c, p), c, p, { kind: 'chat' });
    const n = await requestTokens(msgs, tools, p).catch(() => null);
    const stored = n == null && chatHistoryOffset(c) ? await estimateSavedPrompt(msgs, tools).catch(() => null) : null;
    return n ?? anchoredEstimate(stored ?? estimate(msgs, tools, p), c.id);
  };

  let changed = false;
  // Stop a stalled tokenizer probe from holding the run indefinitely.
  const deadline = Date.now() + 10 * 60_000;
  const outOfTime = () => Date.now() > deadline;

  const prefs = requestPrefs(c);
  const first = checkpointIndex(c) + 1;
  const currentStart = c.messages.findLastIndex(startsChatTurn);
  const covered = new Set(c.strippedSummary?.ids || []);
  for (let i = first; i < currentStart && !outOfTime(); i++) {
    const a = c.messages[i];
    if (!covered.has(a.id) && useSavedToolSummary(a, prefs)) changed = true;
  }
  if (changed) saveChats();
  if (chatHistoryOffset(c) && !outOfTime() && await compactEarlierChatTurns(c)) changed = true;
  if (await shortenNotes(c, p, prefs, Math.min(b.limit, Math.floor(b.window * 0.8)), signal)) changed = true;

  let used = await body();
  let omitRollingSummary = true;
  while (used > target && !outOfTime()) {
    const summarized = await summarizeStrippedTurns(c, p, caps, target, used, tools, signal, omitRollingSummary);
    if (summarized) {
      changed = true;
      used = await body();
    } else if (!omitRollingSummary) break;
    omitRollingSummary = false;
    if (used <= target) break;
  }

  // At this point no complete older turn remains available for compaction.
  const last = lastAssistant(c);
  if (last?.aborted && used > target && hasToolCalls(last) && !outOfTime()) {
    const foldAborted = mode === 'strip' ? foldRounds : (message, opts) => compactRounds(c, p, message, opts);
    if (await foldAborted(last, { generate: true, keep: 0, complete: true, signal })) changed = true;
    used = await body();
  }

  // An active tool turn has no completed answer yet. If it is itself over the
  // target, summarize its older rounds and leave the configured fresh rounds raw.
  if (live && !live.aborted && hasToolCalls(live) && !outOfTime() && used > target) {
    if (mode === 'submit' || required) {
      // A hard limit can require folding the last raw round as well.
      const plan = planToolCompaction(live, requestPrefs(c), { required });
      if (plan?.kind === 'strip') {
        applyToolCompaction(live, plan);
        changed = true;
      } else if (plan) {
        const keep = live.rounds.length - plan.upto;
        if (await compactRounds(c, p, live, { generate: true, keep, from: plan.from, signal })) changed = true;
      }
    } else if (await foldRounds(live, { generate: true, keep: rawRounds(c), complete: false, signal })) changed = true;
    if (await body() > b.limit) {
      const folded = await (mode === 'strip' ? foldRounds(live, { keep: 0, complete: false })
        : compactRounds(c, p, live, { generate: true, keep: 0, signal }));
      if (folded) changed = true;
    }
  }

  if (changed) saveChats();
  return changed;
}

/* A run can ask for its next request while compaction is in flight. Every
   compact goes through here, and prepareMessages waits for the replay update. */
const compactions = new WeakMap();
export function compact(c, p = prov(c), opts = {}) {
  const job = (compactions.get(c) || Promise.resolve()).catch(() => {}).then(() => compactNow(c, p, opts));
  // the notification is the visible "compacting" state for auto-compacts that
  // have no button of their own
  const tracked = job.finally(() => {
    if (compactions.get(c) === tracked) { compactions.delete(c); dismiss('compact-' + c.id); }
  });
  compactions.set(c, tracked);
  return tracked;
}

/* The still-running job, awaited by prepareMessages so a request never goes
   out on the pre-compaction history (see the gate above). */
export const compactionInFlight = (c) => compactions.get(c);

/* ------------------------- background summaries -------------------------
   Optional background summaries are cached on the message. Compaction never
   waits for them: when one is missing, the turn replays as its prompt and final
   answer only. */

const prefetchJobs = new Map(); // `${a.id}:${upto}` -> in-flight job (dedup)

/* Summarise one assistant message's rounds [0, upto) in the background.
   Fire-and-forget safe: never rejects, dedups concurrent calls for the same
   span, and persists the note when it lands. */
export function prefetchTurn(c, a, p = prov(c), upto = (a?.rounds?.length || 0) - rawRounds(c)) {
  if (compactMode(requestPrefs(c).compactMode) !== 'background') return Promise.resolve(false);
  if (!a || !a.rounds?.length) return Promise.resolve(false);
  upto = Math.min(upto, a.rounds.length);
  if (upto <= (a.roundsFrom || 0) || a.prefetched?.[upto]) return Promise.resolve(false);
  const key = `${a.id}:${upto}`;
  if (prefetchJobs.has(key)) return prefetchJobs.get(key);
  const job = (async () => {
    let text = '';
    try {
      text = await createRoundsSummary(c, p, a, 0, upto);
    } catch { return false; }
    if (!text) return false;
    a.prefetched = a.prefetched || {};
    a.prefetched[upto] = text;
    saveChats();
    return true;
  })();
  const tracked = job.finally(() => prefetchJobs.delete(key));
  prefetchJobs.set(key, tracked);
  return tracked;
}

/* Sweep older tool turns for notes in the background, one completion at a time.
   The two newest completed tool turns stay raw. Called when a turn ends, so by
   the time the threshold hits, the notes needed for compaction may already exist. */
export function prefetchChat(c, p = prov(c)) {
  if (compactMode(requestPrefs(c).compactMode) !== 'background') return Promise.resolve(false);
  const live = [...(c.messages || [])].reverse().find((m) => m.role === 'assistant' && m.rounds?.length);
  const protectedTurns = new Set(recentToolTurns(c, live));
  const covered = new Set(c.strippedSummary?.ids || []);
  let q = Promise.resolve(false);
  for (const a of c.messages || []) {
    if (covered.has(a.id)) continue;
    if (a.aborted) {
      if (a.contextStripped || !a.rounds?.length || !hasToolCalls(a) || a.prefetched?.[a.rounds.length]) continue;
      q = q.then(() => prefetchTurn(c, a, p, a.rounds.length));
      continue;
    }
    if (a === live || a.contextStripped || protectedTurns.has(a) || !a.rounds?.length || !hasToolCalls(a)) continue;
    const upto = a.rounds.length - toolFoldKeep(a);
    if (upto <= (a.roundsFrom || 0) || a.prefetched?.[upto]) continue;
    q = q.then(() => prefetchTurn(c, a, p, upto));
  }
  return q;
}
