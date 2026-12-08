import { replayChat, replaySummary, roundsTranscript, stripSummaryTokenLimit, strippedSummaryPrompt, SUMMARIZE_NUDGE } from './prompt-data.mjs';
/* Compaction — older completed tool turns use a cached summary note when
   available, otherwise replay only the user prompt and final answer. Aborted
   and oversized active turns are summarized; old pairs are omitted oldest-first
   if more room is needed:

     rounds — older tool rounds use a cached assistant summary note when
              available, otherwise only the turn's final answer is replayed;
     turns — old user/assistant messages are omitted from replay (contextStripped).

   The chat's messages and summaries are retained for display; only prompt
   replay is shortened. prepareMessages awaits the in-flight replay update
   before building its request. */

import { capsOf, chatHistoryOffset, compactEarlierChatTurns, flushServerChats, prov, requestPrefs, saveChats } from './state.js';
import { api } from './server-api.js';
import { startsChatTurn } from './chat-window.mjs';
import { compactMode } from './submission.mjs';
import { apiBase, headers, readSse } from './chat.js';
import { dismiss, notify, toast } from './util.js';
import { CPT, anchoredEstimate, armTokens, estimate, requestTokens } from './context-tokens.js';
import { ANSWER_CAPS, TOOL_CAPS, buildMessages, capAnswers, capToolOutput, dropOldAttachments, turnStarts } from './context-history.js';

export const KEEP_ROUNDS = 1;      // the shipped default: a fold leaves only the freshest tool
                                   // round raw. Settings → General raises it ("Fold keeps raw");
                                   // background summaries may retain more rounds.
const KEEP_TOOL_TURNS = 2;

/* How many of the freshest tool rounds a fold leaves verbatim. Raising it keeps
   the model's own recent tool work word-for-word — at the cost of a deeper fold
   into the older turns to reach the compact-keep allowance. */
const rawRounds = (c) => Math.max(1, Math.min(12, Number(requestPrefs(c).compactRounds) || KEEP_ROUNDS));

const lastAssistant = (c) => c.messages.findLast((m) => m.role === 'assistant');

function activeRoundsToKeep(c, a) {
  let remaining = rawRounds(c);
  for (let i = a.rounds.length - 1; i >= 0; i--) {
    if (a.rounds[i].calls?.length && --remaining === 0) return a.rounds.length - i;
  }
  return a.rounds.length;
}

export function hasFoldableActiveRounds(c) {
  const a = lastAssistant(c);
  return a?.rounds?.slice(a.roundsFrom || 0, a.rounds.length - activeRoundsToKeep(c, a))
    .some((round) => round.calls?.length);
}

/* How much of the window remains after compaction (Settings → General, default
   24%). Old tool work is summarized first, then old user/assistant turns are
   omitted until the request reaches this allowance. */
export const compactAllowance = (window, c) => Math.max(1024, Math.floor((window * (Number(requestPrefs(c).compactKeep) || 24)) / 100));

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
  const prefs = requestPrefs(c);
  const window = Number(prefs.contextWindow) > 0 ? Number(prefs.contextWindow) : Number(caps.ctx) || 0;
  if (!window) return { window: 0, limit: 0, reserve: 0 };
  const maxTokens = prefs.samplingMode === 'custom' ? Number(prefs.maxTokens) : 0;
  const reserve = maxTokens > 0 ? maxTokens : Math.min(1024, Math.floor(window * 0.15));
  const margin = Math.floor(window * 0.03);
  return { window, reserve, limit: Math.max(256, window - reserve - margin) };
}

const hasToolCalls = (m) => m.role === 'assistant' && (m.rounds?.some((r) => r.calls?.length) || m.toolCalls?.length);

function recentToolTurns(c, omit = null, completedOnly = false) {
  return c.messages.filter((m) => m !== omit && (!completedOnly || !m.aborted) && hasToolCalls(m)).slice(-KEEP_TOOL_TURNS);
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

export async function askOnce(messages, p = prov(), maxTokens = 900, samplingMode = 'provider', signal, { limitOutput = false } = {}) {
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
    return j.choices?.[0]?.message?.content || j.choices?.[0]?.text || '';
  }
  let out = '';
  for await (const chunk of readSse(res, signal)) {
    const d = chunk.choices?.[0]?.delta || chunk.choices?.[0]?.message;
    if (typeof d?.content === 'string') out += d.content;
  }
  return out;
}

/* Keep the user request, previous handoff and completed tool rounds in their
   original roles when possible. Fall back to a sized transcript if they do not fit. */
async function summaryRequest(c, p, a, from, upto, signal, { history = c, head } = {}) {
  const source = { kind: 'summary', assistantId: a.id, from, upto, passes: [] };
  const caps = capsOf(p);
  const { limit } = budget(p, caps, c);
  const req = useStoredPrompt(replaySummary(history, requestPrefs(c), caps, a, from, upto), c, p, source, head);
  if (limit <= 0) return req;
  const measure = async (messages) => {
    signal?.throwIfAborted();
    const exact = await requestTokens(messages, null, p).catch(() => null);
    return exact ?? estimate(messages, null, p);
  };
  let used = await measure(req);
  for (let i = 0; i < TOOL_CAPS.length && used > limit; i++) {
    dropOldAttachments(req);
    capToolOutput(req, TOOL_CAPS[i]);
    source.passes.push(['attachments'], ['tools', TOOL_CAPS[i]]);
    if (ANSWER_CAPS[i]) {
      capAnswers(req, ANSWER_CAPS[i]);
      source.passes.push(['answers', ANSWER_CAPS[i]]);
    }
    used = await measure(req);
  }
  if (used <= limit) return req;

  const transcript = roundsTranscript(history, a, from, upto);
  let flatLength = Math.min(transcript.length, Math.floor(limit * 0.9) * CPT);
  while (true) {
    const content = transcript.slice(0, flatLength) + '\n\n' + SUMMARIZE_NUDGE;
    const flat = useStoredPrompt([{ role: 'user', content }], c, p, { ...source, passes: [], flatLength }, head);
    const cost = await measure(flat);
    if (cost <= limit) return flat;
    if (!flatLength) throw new Error('The context window is too small to fit a summary request.');
    flatLength = Math.floor(flatLength * Math.min(0.8, limit / cost * 0.9));
  }
}

async function createRoundsSummary(c, p, a, from, upto, signal) {
  const req = await summaryRequest(c, p, a, from, upto, signal);
  const text = (await askOnce(req, p, 0, requestPrefs(c).samplingMode, signal) || '').trim();
  if (!text) throw new Error('The model returned an empty tool-round summary.');
  return text;
}

export async function regenerateContextSummary(c, { value: history, head }, entry, signal) {
  const p = prov(c);
  const prefs = requestPrefs(c);
  let request;
  let maxTokens = 0;
  if (entry.assistantId) {
    const a = history.messages.find(({ id }) => id === entry.assistantId);
    request = await summaryRequest(c, p, a, 0, entry.upto, signal, { history, head });
  } else {
    const { limit } = budget(p, capsOf(p), c);
    maxTokens = Math.min(stripSummaryTokenLimit(prefs.stripSummaryTokens), limit ? Math.max(128, Math.floor(limit / 4)) : Infinity);
    const maxChars = limit ? Math.min(24000, Math.max(1, (limit - maxTokens) * 2)) : 24000;
    const prompt = strippedSummaryPrompt(history, entry.ids, maxChars, maxTokens, true);
    request = useStoredPrompt(prompt, c, p, { kind: 'original-context-summary', key: entry.key, maxChars, maxTokens }, head);
  }
  const text = (await askOnce(request, p, maxTokens, prefs.samplingMode, signal, { limitOutput: true }))?.trim();
  signal.throwIfAborted();
  if (!text) throw new Error('The model returned an empty summary.');
  return text;
}

async function summarizeStrippedTurns(c, p, caps, limit, used, signal) {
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
  const checkpoint = history.messages.findIndex(message => message.id === history.summaryTo);
  const protectedTurns = new Set(recentToolTurns(history, null, true));
  const starts = history.messages.flatMap((message, index) => startsChatTurn(message) ? [index] : []);
  const ids = [];
  const needsSpace = used > limit;
  const maxTokens = Math.min(stripSummaryTokenLimit(prefs.stripSummaryTokens), Math.floor(limit / 2));
  const reserve = maxTokens;
  for (let t = 0; t < starts.length - 1; t++) {
    if (starts[t] <= checkpoint) continue;
    const turn = history.messages.slice(starts[t], starts[t + 1]);
    const fresh = turn.filter(message => !covered.has(message.id));
    if (!fresh.length) continue;
    const alreadyStripped = turn.every(message => message.contextStripped);
    if (!alreadyStripped && (!needsSpace || used <= limit - reserve || turn.some(message => protectedTurns.has(message)))) continue;
    ids.push(...fresh.map(message => message.id));
    if (!alreadyStripped) used -= estimate(replayChat({ messages: fresh }, { ...prefs, systemPrompt: '' }, caps), null, p);
  }
  if (!ids.length) return false;
  signal?.throwIfAborted();
  const maxChars = Math.min(24000, (limit - maxTokens) * 2);
  const prompt = useStoredPrompt(strippedSummaryPrompt(history, ids, maxChars, maxTokens), c, p, { kind: 'stripped-summary', ids, maxChars, maxTokens });
  const text = (await askOnce(prompt, p, maxTokens, prefs.samplingMode, signal, { limitOutput: true }))?.trim();
  signal?.throwIfAborted();
  if (!text) throw new Error('The model returned an empty summary.');
  if (c.strippedSummary !== previous || c.messages.at(-1)?.id !== lastMessage) return false;
  c.strippedSummary = { text, ids: [...covered, ...ids] };
  saveChats();
  return true;
}

/* Fold tool rounds with a cached note when possible. Generation is reserved
   for aborted turns and oversized active turns; ordinary cache misses use an
   answer-only replay instead. */
async function compactRounds(c, p, a, { allowAnswerOnly = false, generate = false, keep = rawRounds(c), signal } = {}) {
  signal?.throwIfAborted();
  if (!a || a.role !== 'assistant' || !a.rounds?.length) return false;
  if (typeof a.contextAnswerOnly === 'string' && a.contextResumeFrom == null) return false;
  const from = a.roundsFrom || 0;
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
    a.earlySummary = cache[deep];
    a.roundsFrom = deep;
    delete a.contextFold;
    delete a.contextAnswerOnly;
    delete a.contextResumeFrom;
    saveChats();
    return true;
  }

  if (generate) {
    let text;
    try {
      text = await createRoundsSummary(c, p, a, from, upto, signal);
      signal?.throwIfAborted();
    } catch (err) {
      signal?.throwIfAborted();
      toast(`Could not summarise this tool turn: ${err.message}`, 'err');
      return false;
    }
    a.earlySummary = text;
    a.roundsFrom = upto;
    delete a.contextFold;
    delete a.contextAnswerOnly;
    delete a.contextResumeFrom;
    saveChats();
    return true;
  }

  if (!allowAnswerOnly) return false;
  const lastCall = a.rounds.reduce((last, r, i) => r.calls?.length ? i : last, -1);
  const answer = a.rounds.slice(lastCall + 1)
    .filter((r) => !r.calls?.length && r.text)
    .map((r) => r.text)
    .join('\n\n')
    .trim();
  if (!answer) return false;
  a.contextAnswerOnly = answer;
  delete a.contextFold;
  delete a.contextResumeFrom;
  saveChats();
  return true;
}

/* ------------------------------- compacting -------------------------------
   A compacted conversation replays as:

     user (verbatim request, unless stripped for space)
     assistant: [SummaryTool] + final answer, or final answer only on a cache miss
     …
     user (verbatim request)
     assistant: [SummaryTool] + freshest raw rounds  ← oversized active turn

  1. aborted turns become a summary note with no invented final answer;
  2. an oversized active turn summarizes older rounds and keeps its configured
     freshest rounds raw;
  3. older completed turns use a cached note or answer-only replay;
  4. old user/assistant turns are omitted oldest-first until the request fits.
  The allowance is the smaller of the configured target and hard limit. */
async function compactNow(c, p = prov(c), { tools = null, activeTurn = false, force = false, signal, threshold } = {}) {
  signal?.throwIfAborted();
  notify('Compacting the conversation…', 'wait', { id: 'compact-' + c.id, title: `Compacting ${c.title || 'chat'}` });
  const caps = capsOf(p);
  const b = budget(p, caps, c);
  if (!b.window) return false;
  const target = Math.min(compactAllowance(b.window, c), threshold ?? b.limit);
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
  const live = activeTurn ? lastAssistant(c) : null;

  // Measure the replay after cached notes and answer-only fallbacks are applied.
  // The provider's tokenizer is preferred; its estimate can read low on plain
  // ASCII, while a compact that trusts it stops above the intended allowance.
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

  // An aborted turn has no final answer to preserve, so summarize all of its
  // completed tool work into a single note. This only happens once per turn.
  const foldAborted = mode === 'submit' ? (message, opts) => compactRounds(c, p, message, opts) : foldRounds;
  for (const a of c.messages) {
    if (!a.aborted || a.contextStripped || !hasToolCalls(a)) continue;
    if (outOfTime()) break;
    if (await foldAborted(a, { generate: true, keep: 0, complete: true, signal })) changed = true;
  }

  // Older completed tool turns use a cached note when available, otherwise
  // discard their tool-call rounds from replay while retaining the final answer.
  const protectedTurns = new Set(recentToolTurns(c, live, mode !== 'background'));
  for (const a of c.messages) {
    if (a === live || a.aborted || a.contextStripped || !hasToolCalls(a) || protectedTurns.has(a)) continue;
    if (outOfTime()) break;
    if (await foldRounds(a, { allowAnswerOnly: true, keep: toolFoldKeep(a), complete: true })) changed = true;
  }

  // An active tool turn has no completed answer yet. If it is itself over the
  // target, summarize its older rounds and leave the configured fresh rounds raw.
  if (live && hasToolCalls(live) && !outOfTime() && (await body()) > target) {
    if (mode === 'submit') {
      // A hard limit can require folding the last raw round as well.
      const keep = force ? 0 : activeRoundsToKeep(c, live);
      if (await compactRounds(c, p, live, { generate: true, keep, signal })) changed = true;
    } else if (await foldRounds(live, { generate: true, keep: rawRounds(c), complete: false, signal })) changed = true;
  }

  // Omit old user/assistant turns oldest-first as complete pairs. Keep the
  // current turn and the two newest completed tool turns intact.
  const omitLimit = mode === 'background' || threshold != null ? target : b.limit;
  if (mode === 'strip') {
    try {
      if (!outOfTime() && await summarizeStrippedTurns(c, p, caps, omitLimit, await body(), signal)) changed = true;
    } catch (error) {
      signal?.throwIfAborted();
      toast(`Could not summarize stripped turns: ${error.message}`, 'err');
    }
    if (changed) saveChats();
    return changed;
  }
  if (chatHistoryOffset(c) && !outOfTime() && await compactEarlierChatTurns(c, omitLimit, caps)) changed = true;
  const keptTurns = new Set([...protectedTurns, ...(live ? [live] : [])]);
  const summaryIndex = c.summaryTo ? c.messages.findIndex((m) => m.id === c.summaryTo) : -1;
  const starts = turnStarts(c).filter((i) => i > summaryIndex);
  for (let t = 0; t < starts.length - 1; t++) {
    if (outOfTime() || (await body()) <= omitLimit) break;
    const turn = c.messages.slice(starts[t], starts[t + 1]);
    if (turn.some((m) => keptTurns.has(m)) || turn.every((m) => m.contextStripped)) continue;
    for (const m of turn) m.contextStripped = true;
    changed = true;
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
      const request = await summaryRequest(c, p, a, 0, upto);
      text = (await askOnce(request, p, 0, requestPrefs(c).samplingMode) || '').trim();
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
  let q = Promise.resolve(false);
  for (const a of c.messages || []) {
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
