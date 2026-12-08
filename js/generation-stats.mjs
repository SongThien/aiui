export const inputTokens = (usage) => usage?.prompt_tokens ?? usage?.prompt_eval_count;
export const outputTokens = (usage) => usage?.completion_tokens ?? usage?.eval_count ?? usage?.decode_tokens;
const totalTokens = (usage) => usage.total_tokens ?? (inputTokens(usage) || 0) + (outputTokens(usage) || 0);

export function readGenerationUsage(previous, { usage, timings }) {
  if (!usage && !timings) return previous;
  const next = { ...previous, ...usage };
  if (Number.isFinite(timings?.predicted_n)) {
    next.decode_tokens = timings.predicted_n;
  }
  if (Number.isFinite(timings?.predicted_ms) && timings.predicted_ms > 0) {
    next.decode_ms = timings.predicted_ms;
    const rate = timings.predicted_per_second ?? (timings.predicted_n * 1000 / timings.predicted_ms);
    if (Number.isFinite(rate) && rate >= 0) next.decode_rate = rate;
  }
  return next;
}

export function sumGenerationUsage(previous, next) {
  if (!previous) return next;
  if (!next) return previous;
  const sum = {
    prompt_tokens: (inputTokens(previous) || 0) + (inputTokens(next) || 0),
    completion_tokens: (outputTokens(previous) || 0) + (outputTokens(next) || 0),
    total_tokens: totalTokens(previous) + totalTokens(next),
  };
  if (previous.decode_ms > 0 && next.decode_ms > 0 && previous.decode_rate != null && next.decode_rate != null) {
    sum.decode_ms = previous.decode_ms + next.decode_ms;
    sum.decode_rate = (previous.decode_rate * previous.decode_ms + next.decode_rate * next.decode_ms) / sum.decode_ms;
  }
  return sum;
}
