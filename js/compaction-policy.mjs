import { assistantContext, checkpointIndex, strippedMessageIds, stripSummaryTokenLimit } from './prompt-data.mjs';
import { startsChatTurn } from './chat-window.mjs';
import { compactMode } from './submission.mjs';

export const KEEP_ROUNDS = 1;

export function contextBudget(prefs, detectedWindow) {
  const override = Number(prefs.contextWindow);
  const window = override > 0 ? override : Number(detectedWindow);
  if (!Number.isFinite(window) || window <= 0) return { window: 0, limit: 0, reserve: 0, threshold: 0, target: 0 };
  const maxTokens = prefs.samplingMode === 'custom' ? Number(prefs.maxTokens) : 0;
  const reserve = maxTokens > 0 ? maxTokens : Math.min(1024, Math.floor(window * 0.15));
  const limit = Math.max(256, window - reserve - Math.floor(window * 0.03));
  return {
    window, limit, reserve,
    threshold: Math.min(limit, Math.floor(window * (Number(prefs.compactAt) || 85) / 100)),
    target: Math.min(limit, compactionAllowance(window, prefs)),
  };
}

export function compactionAllowance(window, prefs) {
  return Math.max(1024, Math.floor(window * (Number(prefs.compactKeep) || 24) / 100));
}

export function keptToolRounds(prefs) {
  return Math.max(1, Math.min(12, Math.floor(Number(prefs.compactRounds)) || KEEP_ROUNDS));
}

export async function planEarlierTurnSummary(chat, prefs, limit, measure, { used, includeStripped = false } = {}) {
  const covered = strippedMessageIds(chat);
  const checkpoint = checkpointIndex(chat);
  const starts = chat.messages.flatMap((message, index) => startsChatTurn(message) ? [index] : []);
  const maxTokens = Math.min(stripSummaryTokenLimit(prefs.stripSummaryTokens), Math.floor(limit / 2));
  const maxChars = Math.min(24000, (limit - maxTokens) * 2);
  if (maxTokens < 1 || maxChars < 1) return null;
  const earlier = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    if (starts[i] <= checkpoint) continue;
    const fresh = chat.messages.slice(starts[i], starts[i + 1]).filter(({ id }) => !covered.has(id));
    if (!fresh.length) continue;
    const alreadyStripped = fresh.every(({ contextStripped }) => contextStripped);
    if (!alreadyStripped || includeStripped) earlier.push({ start: starts[i], fresh, alreadyStripped });
  }
  if (!earlier.length) return null;

  const current = starts.at(-1);
  let keepFrom = current;
  const visible = earlier.filter((turn) => !turn.alreadyStripped);
  if (visible.length && await measure(current, true) <= limit * 0.7) {
    const keepLimit = Math.floor(limit * 0.9);
    if (used <= keepLimit) {
      keepFrom = visible[0].start;
    } else {
      for (const { start } of visible.toReversed()) {
        if (await measure(start, false) > keepLimit) break;
        keepFrom = start;
      }
    }
  }
  const ids = earlier.flatMap(({ start, fresh, alreadyStripped }) =>
    start < keepFrom || alreadyStripped ? fresh.map(({ id }) => id) : []);
  return ids.length ? { ids: ids.slice(0, Math.max(1, Math.floor(maxChars / 128))), maxChars, maxTokens } : null;
}

export function useSavedToolSummary(message, prefs) {
  if (message.role !== 'assistant' || message.contextStripped) return false;
  const mode = compactMode(prefs.compactMode);
  const rounds = message.rounds || [];
  const upto = rounds.findLastIndex(({ calls }) => calls?.length) + 1;
  const replay = assistantContext(message, mode);
  if (replay?.rawFrom === Infinity) return false;
  const submitted = mode === 'submit' && !message.aborted && message.turnSummary?.trim()
    && (upto || rounds.some(({ think }) => think)) && rounds.slice(upto).some(({ text }) => text?.trim());
  if (submitted || (mode === 'strip' && upto)) {
    applyToolCompaction(message, { kind: 'submitted', upto });
    return true;
  }
  if (!upto) return false;
  const cached = Object.keys(message.prefetched || {}).map(Number)
    .filter((count) => count >= upto && count <= rounds.length && message.prefetched[count]?.trim())
    .sort((a, b) => a - b).find((count) => message.aborted || !rounds.slice(upto, count).some(({ text }) => text));
  const summary = cached != null ? message.prefetched[cached] : message.roundsFrom === upto ? message.earlySummary : null;
  if (!summary?.trim()) return false;
  if (message.aborted) {
    if (cached == null || cached <= (replay?.rawFrom ?? 0)) return false;
    applyToolCompaction(message, { kind: 'summary', upto: cached }, summary);
    return true;
  }
  // Keep the final answer in the replay even if its round had reasoning.
  applyToolCompaction(message, { kind: 'summary', upto }, summary);
  message.contextFold = { upto, complete: true };
  return true;
}

// Prefer the configured tail. When compaction is required and that tail
// leaves nothing to fold, keep at least the newest tool round available for generation.
export function planToolCompaction(message, prefs, { completed = false, required = false } = {}) {
  const rounds = message?.rounds || [];
  const mode = compactMode(prefs.compactMode);
  const replay = message && assistantContext(message, mode);
  const rawFrom = replay?.rawFrom ?? 0;
  const toolIndexes = [];
  for (let index = rawFrom; index < rounds.length; index++) {
    if (rounds[index].calls?.length) toolIndexes.push(index);
  }
  if (!toolIndexes.length) return null;
  if (completed && mode === 'submit' && message.turnSummary?.trim()) {
    return { kind: 'submitted', upto: toolIndexes.at(-1) + 1 };
  }
  const keep = keptToolRounds(prefs);
  const upto = required && toolIndexes.length <= keep
    ? toolIndexes.at(-1)
    : toolIndexes.at(-keep);
  if (upto == null || upto <= rawFrom) return null;
  return { kind: mode === 'strip' ? 'strip' : 'summary', from: replay?.field === 'earlySummary' ? replay.upto : 0, upto };
}

export function applyToolCompaction(message, plan, summary) {
  if (plan.kind === 'summary') {
    message.earlySummary = summary;
    message.roundsFrom = plan.upto;
    delete message.contextFold;
    delete message.contextAnswerOnly;
  } else {
    message.contextFold = { upto: plan.upto, complete: plan.kind === 'submitted' };
  }
  delete message.contextResumeFrom;
  delete message.preContinueSummary;
}

export function setTurnSummary(message, summary) {
  if (message.contextResumeFrom != null && !Object.hasOwn(message, 'preContinueSummary')) {
    message.preContinueSummary = message.turnSummary ?? null;
  }
  message.turnSummary = summary;
}

export function retainCompactionAfterRoundCut(message) {
  const inside = (end) => Number.isInteger(end) && end >= 0 && end <= message.rounds.length;
  const fold = message.contextFold;
  // A complete fold covers the reply that existed before Continue, including
  // its final answer. Without a resume boundary, a cut touches that reply.
  const completeRetained = message.contextResumeFrom > 0 && inside(message.contextResumeFrom);
  if (fold && (!inside(fold.upto) || (fold.complete && !completeRetained))) delete message.contextFold;
  if (completeRetained && Object.hasOwn(message, 'preContinueSummary')) {
    if (message.preContinueSummary == null) delete message.turnSummary;
    else message.turnSummary = message.preContinueSummary;
  }
  delete message.preContinueSummary;
  if (!completeRetained) {
    delete message.contextResumeFrom;
    delete message.contextAnswerOnly;
    delete message.turnSummary;
  }
  if (!(message.roundsFrom > 0 && inside(message.roundsFrom))) {
    if (message.roundsFrom != null || !message.contextFold?.complete) delete message.earlySummary;
    delete message.roundsFrom;
  }
  if (message.prefetched) {
    const saved = Object.entries(message.prefetched).filter(([end]) => Number(end) > 0 && inside(Number(end)));
    if (saved.length) message.prefetched = Object.fromEntries(saved);
    else delete message.prefetched;
  }
  if (message.contextSummaryUndo) {
    const undo = Object.entries(message.contextSummaryUndo)
      .filter(([field, entry]) => message[field] === entry?.applied && inside(entry?.scope?.[0]));
    if (undo.length) message.contextSummaryUndo = Object.fromEntries(undo);
    else delete message.contextSummaryUndo;
  }
}
