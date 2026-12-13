const PRESETS = {
  openai:      { label: 'OpenAI',                 base: 'https://api.openai.com/v1', vision: true,  audio: true,  tools: true },
  azure:       { label: 'Azure OpenAI',           base: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1', vision: true, audio: false, tools: true },
  groq:        { label: 'Groq',                   base: 'https://api.groq.com/openai/v1', vision: true, audio: true, tools: true },
  openrouter:  { label: 'OpenRouter',             base: 'https://openrouter.ai/api/v1', vision: true, audio: false, tools: true },
  deepseek:    { label: 'DeepSeek',               base: 'https://api.deepseek.com/v1', vision: false, audio: false, tools: true },
  mistral:     { label: 'Mistral',                base: 'https://api.mistral.ai/v1', vision: true, audio: false, tools: true },
  xai:         { label: 'xAI (Grok)',             base: 'https://api.x.ai/v1', vision: true, audio: false, tools: true },
  together:    { label: 'Together AI',            base: 'https://api.together.xyz/v1', vision: true, audio: false, tools: true },
  github:      { label: 'GitHub Models',          base: 'https://models.inference.ai.azure.com', vision: true, audio: false, tools: true },
  ollama:      { label: 'Ollama (local)',         base: 'http://localhost:11434/v1', vision: false, audio: false, tools: true },
  lmstudio:    { label: 'LM Studio (local)',      base: 'http://localhost:1234/v1', vision: true, audio: false, tools: true },
  custom:      { label: 'Custom / other',         base: '', vision: false, audio: false, tools: true },
};

/* `think` is the odd one out among the flags: it defaults to on, because a
   provider that does not understand the field simply ignores it, while one that
   wants it back breaks without it (DeepSeek answers 400 when a tool request
   drops the reasoning of an earlier turn). */
const presetCaps = (p) => {
  if (p.defCaps) return { vision: !!p.defCaps.vision, audio: !!p.defCaps.audio, video: !!p.defCaps.video, tools: !!p.defCaps.tools, think: p.defCaps.think !== false };
  const pre = PRESETS[p.preset] || PRESETS.custom;
  return { vision: pre.vision, audio: pre.audio, video: false, tools: pre.tools, think: true };
};

// What the provider itself said, if anything (OpenRouter, Ollama, OpenAI-style fields).
function metaCaps(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const out = {};
  const arch = entry.architecture || {};
  const mods = [].concat(arch.modality || [], arch.input_modalities || [], entry.modalities || []);
  if (mods.length) {
    const s = mods.join(',').toLowerCase();
    out.vision = /\bimage\b/.test(s);
    out.audio = /\baudio\b/.test(s);
  }
  const inputMods = [].concat(arch.input_modalities || entry.input_modalities ||
    (typeof arch.modality === 'string' ? arch.modality.split('->')[0] : arch.modality) || entry.modalities || []);
  if (inputMods.length) out.video = /\bvideo\b/i.test(inputMods.join(','));
  const params = [].concat(entry.supported_parameters || entry.supportedParameters || []);
  if (params.length) out.tools = params.some((x) => /tools|function_call/i.test(String(x)));
  for (const k of ['vision', 'audio', 'video', 'tools']) {
    const flag = entry['supports_' + k] ?? entry[k];
    if (typeof flag === 'boolean') out[k] = flag;
  }
  // Ollama-style string list, e.g. capabilities: ["vision","tools"]
  const caps = [].concat(entry.capabilities || []);
  if (caps.length && caps.every((c) => typeof c === 'string')) {
    const s = caps.join(',').toLowerCase();
    if (/vision|images/.test(s)) out.vision = true;
    if (/audio/.test(s)) out.audio = true;
    if (out.video === undefined && caps.some((c) => /^videos?$/i.test(c))) out.video = true;
    if (/tools/.test(s)) out.tools = true;
  }
  return Object.keys(out).length ? out : null;
}

/* The same idea for the context window: what the provider itself reported.
   Keys differ wildly between servers (OpenAI-style, Ollama, llama.cpp, vLLM) and
   are sometimes nested a level deeper (llama.cpp puts them under `meta`), so
   walk two levels and take the first plausible one. */
const CTX_KEY = /^(n_ctx|context_length|context_window|max_context_length|max_model_len|default_context_window|window_size)$/i;

function metaCtx(entry, depth = 0) {
  if (!entry || typeof entry !== 'object' || depth > 2) return 0;
  for (const [k, v] of Object.entries(entry)) {
    if (/train|total/i.test(k)) continue; // n_ctx_train is the training length, not the window
    if (CTX_KEY.test(k)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 512) return Math.floor(n);
    }
  }
  for (const v of Object.values(entry)) {
    if (v && typeof v === 'object') { const r = metaCtx(v, depth + 1); if (r) return r; }
  }
  return 0;
}

// Name heuristics. Returns null when the name says nothing about the family, so
// the preset default can answer instead of a made-up guess.
function guessCaps(id) {
  const s = String(id || '').toLowerCase();
  if (!/(gpt-4|gpt-3|gpt-5|o[134][-. ]|gemini|claude|grok|qwen|llava|pixtral|internvl|minicpm|cogvlm|moondream|banana|vision|audio|whisper|tts|dall|embed|llama|mistral|deepseek|phi-|glm|command-r|nova-)/.test(s)) return null;
  return {
    vision: /vision|gpt-4o|gpt-4t|gpt-5|gemini|claude|grok|qwen-vl|llava|pixtral|internvl|minicpm-v|cogvlm|moondream|banana/.test(s),
    audio: /audio|whisper|gemini|gpt-4o/.test(s),
    tools: !/^(text-|davinci|babbage|embed|whisper|tts|dall|image|bge-|nomic-embed)/.test(s),
    think: true, // a name never rules reasoning out — only a chip does
  };
}

/* Windows for the common families, used only when the provider says nothing.
   A wrong-but-plausible number is harmless: it decides when older turns get
   compacted, and it can be overridden per model in Settings. */
const CTX_TABLE = [
  [/gpt-4\.1|gpt-41/i, 1_000_000],
  [/gpt-4o|chatgpt-4o|gpt-4-turbo|gpt-4-1106|gpt-4-0125/i, 128_000],
  [/gpt-4-32k/i, 32_768],
  [/^gpt-4($|[^0-9])/i, 8192],
  [/gpt-3\.5-turbo-16k/i, 16_384],
  [/gpt-3\.5/i, 4096],
  [/^(gpt-5|o[134]([-. ]|$))/i, 200_000],
  [/claude/i, 200_000],
  [/gemini-(1\.5|[23])/i, 1_000_000],
  [/grok-[234]/i, 131_072],
  [/llama-[34]/i, 131_072],
  [/qwen/i, 32_768],
  [/deepseek/i, 163_840],
  [/mistral-large|devstral|magistral|codestral/i, 128_000],
  [/(^|-)(mistral|mixtral|ministral|pixtral)(-|$)/i, 32_768],
  [/gemma-[34]/i, 131_072],
  [/gemma-2/i, 8192],
  [/command-r/i, 128_000],
  [/(glm|kimi|moonshot)/i, 128_000],
  [/phi-[34]/i, 16_384],
  [/(ernie|pangu|yi-|spark)/i, 32_768],
];

// Local GGUF names often carry the trained window: …-128k-instruct, …-1m-q4_k_m
function suffixCtx(id) {
  const s = String(id || '').toLowerCase();
  let m = /[-_ ](\d{1,4})k\b/.exec(s);
  if (m && +m[1] >= 4 && +m[1] <= 2048) return +m[1] * 1024;
  m = /[-_ ](\d{1,2})m\b/.exec(s);
  if (m && +m[1] >= 1 && +m[1] <= 10) return +m[1] * 1_000_000;
  return 0;
}

function guessCtx(id) {
  const s = String(id || '');
  return suffixCtx(s) || (CTX_TABLE.find(([re]) => re.test(s)) || [null, 0])[1];
}

// Combine metadata + name heuristics + preset defaults for one model entry.
// `entry.meta` holds whatever the provider's /models endpoint reported for it.
function detectCaps(p, entry) {
  const id = typeof entry === 'string' ? entry : entry?.id;
  const meta = metaCaps(typeof entry === 'string' ? null : entry?.meta);
  const guess = guessCaps(id);
  const def = presetCaps(p);
  const src = meta ? 'meta' : guess ? 'guess' : 'preset';
  // a chip the user clicked for this model outranks anything detected
  const pinned = (k) => (entry?.manual && typeof entry[k] === 'boolean' ? entry[k] : undefined);
  const from = (k) => pinned(k) ?? (meta && typeof meta[k] === 'boolean' ? meta[k] : guess?.[k] ?? def[k]);
  // Context window: manual override → the server's own report (llama.cpp /props,
  // the window it actually loaded) → this model's metadata → name heuristics.
  // /props outranks /models metadata: the metadata can carry the model's trained
  // context (n_ctx_train), which is much larger than the window the server offers.
  const manual = typeof entry === 'string' ? 0 : (entry.ctxManual && Number(entry.ctx) >= 512 ? Number(entry.ctx) : 0);
  const metaWin = typeof entry === 'string' ? 0 : metaCtx(entry.meta);
  const props = Number(p?.propsCtx) || 0;
  const ctx = manual || props || metaWin || guessCtx(id);
  const ctxSrc = manual ? 'manual' : props ? 'props' : metaWin ? 'meta' : ctx ? 'guess' : 'none';
  return { vision: !!from('vision'), audio: !!from('audio'), video: !!from('video'), tools: !!from('tools'), think: !!from('think'), src, ctx, ctxSrc };
}

// The caps in force for a model id.
function capsOf(p, modelId = p.model) {
  const m = (p.models || []).find((x) => x.id === modelId);
  const guess = guessCaps(modelId);
  const d = m ? detectCaps(p, m) : { ...presetCaps(p), ...(guess || {}), src: guess ? 'guess' : 'preset', ctx: guessCtx(modelId), ctxSrc: guessCtx(modelId) ? 'guess' : 'none' };
  return {
    vision: m?.manual ? !!m.vision : !!d.vision,
    audio: m?.manual ? !!m.audio : !!d.audio,
    video: !!d.video,
    tools: m?.manual ? !!m.tools : !!d.tools,
    think: m?.manual && typeof m.think === 'boolean' ? !!m.think : !!d.think,
    src: m?.manual ? 'manual' : d.src,
    ctx: Number(d.ctx) || 0,
    ctxSrc: d.ctxSrc,
  };
}

export { PRESETS, CTX_TABLE, capsOf, detectCaps, guessCaps, guessCtx, metaCaps, metaCtx, presetCaps, suffixCtx };
