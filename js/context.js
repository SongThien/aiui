/* Context manager — entry points. What a request costs, and what to do about it.

   The window itself comes from state.js (provider metadata → llama.cpp /props →
   name heuristics → manual override). Against that budget the run uses two
   passes, cheapest first:

     strip   — no model call. Old attachments are dropped from the request, old
               tool output and long answers are shortened. Only the outgoing
               request is touched; stored message contents stay intact.
               (context-history.js)

     compact — older completed turns use cached notes or answer-only replay;
               aborted turns and oversized active tool turns are summarized;
               old pairs are omitted oldest-first if more room is needed.
               Stored messages remain visible in chat. (context-compact.js)

   Counting/calibration lives in context-tokens.js. Both passes stop as soon as
   the estimate is under the limit. */

import { capsOf, chatHistoryOffset, prov, requestPrefs, running, serverManagedRun, serverRoundContext } from './state.js';
import { CPT, anchoredEstimate, armTokens, estimate, primeTokens, reqCacheOf, reqKey, requestTokens } from './context-tokens.js';
import { ANSWER_CAPS, TOOL_CAPS, buildMessages, capAnswers, capToolOutput, dropOldAttachments } from './context-history.js';
import { budget, compact as compactHistory, compactionInFlight, hasFoldableActiveRounds } from './context-compact.js';
import { estimateSavedPrompt, useStoredPrompt } from './prompt-source.js';
import { inputTokens } from './generation-stats.mjs';

export {
  ANSWER_CAPS, KEEP_ATTACHMENTS, TOOL_CAPS,
  buildMessages, capAnswers, capToolOutput, cut, dropOldAttachments, foldTarget,
  compactedCalls, compactedCallList,
  renderTranscript, turnStarts,
} from './context-history.js';
export {
  CPT, IMAGE_TOKENS, AUDIO_BYTES_PER_TOKEN,
  anchoredEstimate, calibrate, scaleFactor, scaledEstimate, primeImageDims,
} from './context-tokens.js';
export { budget, compactAllowance, askOnce, KEEP_ROUNDS, prefetchChat, prefetchTurn } from './context-compact.js';

const emptyStats = { used: 0, window: 0, limit: 0, pct: 0, stripped: 0, compacted: false, cache: null };
const statsByChat = new WeakMap();
let last = emptyStats;

/* ------------------------- prefix fingerprint -------------------------
   A provider reuses its cached prefill only while the request's prefix is
   byte-stable; a full re-read (llama.cpp log: prompt eval over the whole
   prompt, reuse a few thousand tokens) means some early message changed
   between sends — a strip cap, a compact fold, an edit, a dropped part.
   To make that visible, every outgoing request is fingerprinted per message
   (role, length, head+tail bytes — one cheap djb2 each) and compared with the
   previous send of the same chat: last.cache then names the first message
   that changed and roughly how many tokens the server could still reuse. */
const prevPrefix = new Map(); // chatId -> fingerprints of the previous send
function fingerprint(msgs) {
  const fp = (s) => {
    let h = 5381;
    const head = Math.min(s.length, 160);
    for (let i = 0; i < head; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    if (s.length > 200) for (let i = s.length - 60; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return `${h.toString(36)}:${s.length}`;
  };
  return msgs.map((m) => {
    let s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    if (m.tool_calls?.length) s += JSON.stringify(m.tool_calls);
    return `${m.role}|${fp(s)}`;
  });
}
function cacheStats(chatId, msgs) {
  const fps = fingerprint(msgs);
  const prev = prevPrefix.get(chatId);
  prevPrefix.set(chatId, { fps });
  if (!prev) return null;
  let kept = Math.min(prev.fps.length, fps.length);
  for (let i = 0; i < kept; i++) if (prev.fps[i] !== fps[i]) { kept = i; break; }
  // the reusable share ≈ the characters of the untouched prefix at the 4-chars-per-token guess
  const chars = fps.slice(0, kept).reduce((s, f) => s + (Number(f.split(':').pop()) || 0), 0);
  return { kept, total: fps.length, reuse: Math.round(chars / CPT) };
}
export const ctxStats = (c) => c ? statsByChat.get(c) || emptyStats : last;
export const resetContextStats = (c) => statsByChat.delete(c);
const contexts = new WeakMap();

export function contextFor(chat) {
  let context = contexts.get(chat);
  if (!context) {
    context = new ContextManager(chat);
    contexts.set(chat, context);
  }
  return context;
}

class ContextManager {
  #lastCompactAt = 0;
  #preparedPrompts = new WeakMap();

  constructor(chat) {
    this.chat = chat;
  }

  appendMessage(message) {
    this.chat.messages.push(message);
  }

  appendAssistantRound(assistant, round) {
    assistant.rounds.push(round);
    if (round.calls.length) assistant.toolCalls = [...assistant.toolCalls, ...round.calls];
  }

  recordToolResult(call, result) {
    call.result = result.content;
    call.isError = result.isError;
    if (result.images?.length) call.images = result.images;
    if (result.media?.length) call.media = result.media;
  }

  compact(p, options) {
    return compactHistory(this.chat, p, options);
  }

  recoverOverflow({ p, tools, signal }) {
    return this.compact(p, { force: true, tools, activeTurn: true, signal });
  }

  async #compactAtThreshold(raw, threshold, prefs, p, opts, rewound) {
    if (raw < threshold) return false;
    const now = Date.now();
    const canFold = prefs.compactMode !== 'strip' && opts.activeTurn && hasFoldableActiveRounds(this.chat);
    if (!rewound && !canFold && now - this.#lastCompactAt <= 60_000) return false;
    if (!await this.compact(p, opts)) return false;
    this.#lastCompactAt = now;
    return true;
  }

  // Prepare one request after the latest user message or completed tool batch.
  async prepareRequest({
    p = prov(this.chat), caps = capsOf(p), tools = [], extraMessages = [], previous, signal, rewound = false,
  } = {}) {
    const c = this.chat;
    signal?.throwIfAborted();
    // a summary triggered from the UI may still be running: its result belongs in
    // this request, not in the next one (see compact in context-compact.js)
    const pending = compactionInFlight(c);
    if (pending) await pending.catch(() => {});
    signal?.throwIfAborted();
    armTokens(p); // a message is being sent: this model may be counted (and loaded) from here on
    const b = budget(p, caps, c);
    const [draft] = extraMessages;
    let recovery = draft ? {
      id: draft.tool_calls[0].id, draft: draft.content,
      reasoning: draft.reasoning_content ?? draft.reasoning, field: draft.reasoning_content ? 'reasoning_content' : 'reasoning',
    } : undefined;
    const prior = this.#preparedPrompts.get(previous);
    let { base = buildMessages(c, p), passes = [], stripped = 0 } = prior || {};
    const withReminder = () => useStoredPrompt(base.concat(extraMessages), c, p, { kind: 'chat', passes, recovery });
    const rebuildPrompt = () => {
      base = buildMessages(c, p);
      passes = [];
      return withReminder();
    };
    let msgs = withReminder();
    const attachments = () => {
      passes.push(['attachments']);
      stripped += dropOldAttachments(base);
    };
    const cap = (kind, n) => {
      passes.push([kind, n]);
      stripped += (kind === 'tools' ? capToolOutput : capAnswers)(base, n);
    };
    await primeTokens(msgs, tools, p);
    // what this request really costs: the provider's own count when it has one
    // (exact — see requestTokens), the calibrated estimate otherwise
    let exact = false;
    let rawEstimate = 0;
    const measure = async () => {
      const n = await requestTokens(msgs, tools, p);
      exact = n != null;
      const storedEstimate = !exact && chatHistoryOffset(c) ? await estimateSavedPrompt(msgs, tools).catch(() => null) : null;
      rawEstimate = storedEstimate ?? (chatHistoryOffset(c) && exact ? n : estimate(msgs, tools, p));
      return n ?? anchoredEstimate(rawEstimate, c.id);
    };
    let used = await measure();
    let compacted = false;

    // Drop the failed draft and its reasoning before changing any earlier messages.
    if (b.window && used > b.limit && recovery && (recovery.draft || recovery.reasoning)) {
      recovery = { ...recovery, draft: null, reasoning: undefined };
      extraMessages = [{ role: 'assistant', content: null, tool_calls: draft.tool_calls }, extraMessages[1]];
      msgs = withReminder();
      used = await measure();
    }
    // A submission reminder can reuse the already prepared prefix while it fits.
    if (b.window && (!prior || used > b.limit)) {
      if (prior) {
        stripped = 0;
        msgs = rebuildPrompt();
        used = await measure();
      }
      // the untrimmed request — the same number the meter shows. This is what
      // the compact threshold watches: the stored chat is what keeps growing,
      // and strip alone is not allowed to absorb the overshoot forever.
      const raw = used;
      // strip, cheapest first, until the request fits
      for (const pass of [attachments, ...TOOL_CAPS.map((n) => () => cap('tools', n)), ...ANSWER_CAPS.map((n) => () => cap('answers', n))]) {
        if (used <= b.limit) break;
        pass();
        used = await measure();
      }
      const prefs = requestPrefs(c);
      const rebuild = async () => {
        msgs = rebuildPrompt();
        if (prefs.compactMode == null || prefs.compactMode === 'background' || (await measure()) > b.limit) attachments();
        for (const n of TOOL_CAPS) { if ((await measure()) <= b.limit) break; cap('tools', n); }
        for (const n of ANSWER_CAPS) { if ((await measure()) <= b.limit) break; cap('answers', n); }
        used = await measure();
      };
      if (prefs.autoCompact) {
        const opts = { tools, activeTurn: running(c.id), signal, threshold: rewound ? b.threshold : undefined };
        if (await this.#compactAtThreshold(raw, b.threshold, prefs, p, opts, rewound)) {
          compacted = true;
          await rebuild();
        }
        // still over the hard limit once measured, run one more compaction pass
        if (used > b.limit && await this.compact(p, { ...opts, force: true })) {
          compacted = true;
          await rebuild();
        }
      }
      // nothing left to compact (or auto-compact off) and still over the limit:
      // say so instead of sending a request the server is guaranteed to refuse.
      if (used > b.limit) {
        const over = used - b.limit;
        throw new Error(`Context window exceeded: request needs ${used} tokens but only ${b.limit} fit (${over} over). Trim or clear older files and messages, compact manually, or lower the tool/answer caps in Settings.`);
      }
    }

    signal?.throwIfAborted();
    const assistant = c.messages.at(-1);
    const liveStart = assistant?.role === 'assistant' ? {
      id: assistant.id, text: assistant.content?.length || 0,
      thinking: assistant.thinking?.length || 0, rounds: assistant.rounds?.length || 0,
    } : null;
    last = { used, exact, rawEstimate, window: b.window, limit: b.limit, pct: b.window ? Math.min(100, Math.round((used / b.window) * 100)) : 0, stripped, compacted, cache: cacheStats(c.id, msgs), liveStart };
    statsByChat.set(c, last);
    this.#preparedPrompts.set(msgs, { base, passes, stripped });
    return { messages: msgs, tools };
  }
}

// Keep the messages-only interface for callers that already have their tools.
export async function prepareMessages(c, options) {
  const { messages } = await contextFor(c).prepareRequest(options);
  return messages;
}

export function compact(c, p, options) {
  return contextFor(c).compact(p, options);
}

/* A provider refused the request because it was too long: compact hard and let
   the caller retry once. */
export const isOverflow = (err) => /context|too long|maximum context|n_ctx|token.{0,20}(limit|exceed)|exceeds?.{0,20}(context|length)/i.test(String(err?.message || ''));

// Cheap synchronous read for the UI: what the next request would cost, before
// any stripping. Exact when the provider's own count for this very request is
// already cached (async refresh or a measured round), the calibrated estimate
// otherwise. Falls back to the last real request when there is no chat yet.
export function lastHostedPrompt(c) {
  const assistant = c?.messages?.findLast((m) => m.role === 'assistant');
  if (!assistant?.serverRunIds?.length) return null;
  return inputTokens(assistant.rounds?.findLast(({ usage }) => inputTokens(usage) != null)?.usage) ?? null;
}

export function peek(c, p = prov(c), tools = []) {
  const b = budget(p, capsOf(p), c);
  // mid-run the meter describes the request in flight, growing with its output
  const stats = statsByChat.get(c) || emptyStats;
  const msg = c?.messages?.at(-1);
  if (serverManagedRun(c?.id)) {
    const round = serverRoundContext(c.id, msg?.id);
    const exactInput = inputTokens(round?.usage) ?? (round?.context?.exact ? round.context.used : null);
    const used = exactInput ?? round?.context?.used;
    if (used == null) return { ...emptyStats, ...b, live: true, pending: true, compacting: round?.compacting };
    return {
      ...emptyStats, ...b, used, exact: exactInput != null,
      live: true, hosted: true, compacting: round?.compacting,
      pct: contextPercent(used, b.window),
    };
  }
  if (running(c?.id) && msg?.role === 'assistant' && stats.liveStart && stats.liveStart.id === msg.id) return liveTokens(msg, stats);
  const msgs = c ? buildMessages(c, p) : null;
  const exact = msgs ? reqCacheOf().get(reqKey(msgs, tools, p)) : undefined;
  const used = c ? (exact ?? anchoredEstimate(estimate(msgs, tools, p), c.id)) : 0;
  return { ...stats, used, exact: exact != null, window: b.window, limit: b.limit, pct: contextPercent(used, b.window) };
}

const contextPercent = (used, window) => window ? Math.min(100, Math.round(used / window * 100)) : 0;

/* ----------------------------- the live lane -----------------------------
   While a round streams, the meter shows that round's measured prompt plus the
   tokens being generated: answer text, thinking, and the tool-call names and
   JSON the model has written. The output delta is a local characters-per-token
   guess by design — no tokenize call rides the stream; textTokens()'s lazy
   exact fills converge the count when the next round is measured. */
function liveTokens(msg, stats) {
  const start = stats.liveStart;
  const text = Math.max(0, (msg.content?.length || 0) - start.text);
  const thinking = Math.max(0, (msg.thinking?.length || 0) - start.thinking);
  const calls = (msg.rounds || []).slice(start.rounds).flatMap((round) => round.calls || []).concat(msg._liveCalls || []);
  const callsLen = calls.reduce((length, tc) => length + (tc.args?.length || 0) + (tc.name?.length || 0), 0);
  const used = stats.used + Math.ceil((text + thinking + callsLen) / CPT);
  return { ...stats, used, exact: false, live: true, pct: stats.window ? Math.min(100, Math.round((used / stats.window) * 100)) : 0 };
}

/* The meter's async path: detect the tokenizer, then ask the provider for the
   exact cost of the next request. Cheap when nothing changed — the whole
   request count is cached by shape, and every text piece individually. */
export async function peekAsync(c, p = prov(c), tools = []) {
  const b = budget(p, capsOf(p), c);
  if (!c || !b.window) return peek(c, p, tools);
  const msgs = useStoredPrompt(buildMessages(c, p), c, p, { kind: 'chat' });
  await primeTokens(msgs, tools, p);
  const n = await requestTokens(msgs, tools, p);
  const approximation = n == null && chatHistoryOffset(c) ? await estimateSavedPrompt(msgs, tools).catch(() => null) : null;
  if (n == null && approximation == null) return peek(c, p, tools);
  const used = n ?? anchoredEstimate(approximation, c.id);
  return { ...ctxStats(c), used, exact: n != null, window: b.window, limit: b.limit, pct: Math.min(100, Math.round((used / b.window) * 100)) };
}
