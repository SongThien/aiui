import { assistantContext } from './prompt-data.mjs';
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

// Prefer the configured tail. When compaction is required and that tail
// leaves nothing to fold, keep at most the newest round verbatim.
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
    ? toolIndexes.at(-1) + (toolIndexes.length === 1 ? 1 : 0)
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
}
