const LEGACY_DEFAULTS = {
  temperature: 0.7, dynatemp_range: 0, dynatemp_exponent: 1,
  top_k: 40, top_p: 1, min_p: 0, typical_p: 1,
  xtc_probability: 0, xtc_threshold: 0.1,
  penalty_last_n: 64, penalty_repeat: 1,
  presence_penalty: 0, frequency_penalty: 0,
  dry_multiplier: 0, dry_base: 1.075, dry_allowed_length: 2, dry_penalty_last_n: -1,
};

export const SAMPLING_NUMS = Object.keys(LEGACY_DEFAULTS);
export const EMPTY_SAMPLING_NUMS = Object.fromEntries(SAMPLING_NUMS.map((id) => [id, '']));

const validEffort = (value) => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,31}$/i.test(value);

export function modelReasoning(provider, prefs = {}) {
  const models = Array.isArray(provider.models) ? provider.models : [];
  const meta = models.find((model) => model?.id === provider.model)?.meta;
  const advertised = meta?.supported_reasoning_efforts;
  const choices = Array.isArray(advertised) ? [...new Set(advertised.filter(validEffort))] : null;
  const defaultEffort = validEffort(meta?.default_reasoning_effort) ? meta.default_reasoning_effort : '';
  const saved = prefs.reasoningEffort;
  const effort = prefs.sendReasoningEffort !== false && validEffort(saved) && (!choices || choices.includes(saved)) ? saved : '';
  return { effort, enabled: !!effort, defaultEffort, choices };
}

export const effortLabel = (effort) => effort.charAt(0).toUpperCase() + effort.slice(1);

// Older saves used these numbers to represent fields that were omitted.
export function normalizeSampling(prefs) {
  if (prefs.samplingMode === 'provider' || prefs.samplingMode === 'custom') return;
  prefs.samplingMode = 'provider';
  for (const id of SAMPLING_NUMS) {
    if (prefs[id] === LEGACY_DEFAULTS[id]) prefs[id] = '';
  }
}

/* llama.cpp accepts `samplers` either as an array of full names or as a string
   of one-char codes (k=top_k, y=typ_p, p=top_p, m=min_p, t=temperature, d=dry,
   x=xtc, s=top_n_sigma, i=infill, e=penalties, a=adaptive_p). A string of names
   gets parsed char by char — every 'o', '_', ';' logs "unable to match sampler
   by char" and the chain degrades to those valid letters — so the settings list
   is split and sent as an array of canonical names instead. */
const SAMPLER_ALIASES = {
  dry: 'dry', top_k: 'top_k', typ_p: 'typ_p', typ: 'typ_p', top_p: 'top_p', nucleus: 'top_p',
  top_n_sigma: 'top_n_sigma', min_p: 'min_p', temperature: 'temperature', temp: 'temperature',
  xtc: 'xtc', infill: 'infill', penalties: 'penalties', adaptive_p: 'adaptive_p',
};
function samplerChain(raw, warn) {
  const parts = (raw || '').split(';').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return null;
  if (parts.every(s => s.length === 1)) return parts.join(''); // already char codes
  const names = [], dropped = [];
  for (const p of parts) (SAMPLER_ALIASES[p] ? names : dropped).push(p);
  if (dropped.length) warn('Unknown samplers skipped: ' + dropped.join(', '));
  return names.length ? names : null;
}
export function samplingOptions(prefs, reasoning = {}, warn = () => {}) {
  const b = {};
  if (prefs.samplingMode === 'custom') {
    for (const k of SAMPLING_NUMS) {
      const v = Number(prefs[k]);
      if (prefs[k] !== '' && prefs[k] != null && Number.isFinite(v)) b[k] = v;
    }
    if (Number(prefs.maxTokens) > 0) b.max_tokens = Math.round(Number(prefs.maxTokens));
    const chain = prefs.autoSamplers ? null : samplerChain(prefs.samplers, warn);
    if (chain) b.samplers = chain;
    if (prefs.backend_sampling) b.backend_sampling = true;
  }
  const cj = prefs.samplingMode === 'custom' ? (prefs.customJson || '').trim() : '';
  if (cj) {
    try { Object.assign(b, JSON.parse(cj)); }
    catch { warn('Extra JSON body is not valid JSON.'); }
  }
  const { effort, enabled } = reasoning;
  if (enabled && effort) b.reasoning_effort = effort;
  else delete b.reasoning_effort;
  return b;
}

