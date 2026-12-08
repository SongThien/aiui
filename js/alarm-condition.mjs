/* A number comparison reads the first number in the output — "BUILD FAILED AT
   42" compared with gt 10 means 42 > 10. */
function firstNumber(s) {
  const m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

export function evalCondition(condition, expected, output, previous) {
  const raw = String(output == null ? '' : output);
  const want = String(expected == null ? '' : expected);
  const hay = raw.toLowerCase();
  const needle = want.toLowerCase();
  switch (condition) {
    case 'always': return { matched: true };
    case 'never': return { matched: false };
    case 'changed': return { matched: previous != null && raw !== previous };
    case 'contains': return { matched: hay.includes(needle) };
    case 'not_contains': return { matched: !hay.includes(needle) };
    case 'regex': {
      try { return { matched: new RegExp(want, 'i').test(raw) }; }
      catch (e) { return { matched: false, bad: `invalid regex: ${e.message}` }; }
    }
    case 'eq': return { matched: raw.trim() === want.trim() };
    case 'ne': return { matched: raw.trim() !== want.trim() };
    case 'gt': case 'lt': case 'gte': case 'lte': {
      const x = firstNumber(raw);
      const y = Number(want.trim());
      if (!Number.isFinite(x)) return { matched: false, bad: 'the output has no number to compare' };
      if (!Number.isFinite(y)) return { matched: false, bad: `"${want}" is not a number` };
      const ok = condition === 'gt' ? x > y : condition === 'lt' ? x < y : condition === 'gte' ? x >= y : x <= y;
      return { matched: ok };
    }
    default: return { matched: false, bad: `unknown condition "${condition}"` };
  }
}

