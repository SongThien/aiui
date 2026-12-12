import { agentFor, agentPrefs, normalizeAgentSettings } from './agents.mjs';
/* App state: settings, providers, chats, persistence, capabilities. */
import { renderFollowUps, stopRun } from './chat.js';
import { closePops, fillSettings, renderModelPop, renderToolGroups, stampActiveProvider } from './settings.js';
import { $, dismiss, notify, uid } from './util.js';
import { renderAttachments } from './attachments.js';
import { autoGrow } from './main.js';
import { canvasLive, loadCanvas } from './canvas.js';
import { canvasDocDelete, canvasDocGet, forgetServerCanvas } from './canvas-store.js';
import { migrateLocalMedia } from './media-store.js';
import { mediaDeleteAll, mediaDeleteChat } from './media.js';
import { renderChatList, renderHints, renderLiveProgress, renderThread, renderTokenHint, setStickToBottom } from './render.js';
import { onSync } from './sync.js';
import { EMPTY_SAMPLING_NUMS, normalizeSampling } from './sampling.js';
import { modelReasoning } from './sampling-core.mjs';
import { api, guestMode, serverMode } from './server-api.js';
import { createChatSync } from './chat-sync.js';
import { connectLiveChats } from './live-socket.js';

const serverChats = createChatSync(dropServerChat);
let watchLiveChat;
let serverSettingsTimer;
let serverSettingsPending = Promise.resolve();


/* ------------------------------- presets ------------------------------- */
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

const LS = { settings: 'aiui.settings', chats: 'aiui.chats', provStamp: 'aiui.provStamp', migrated: 'aiui.chats.migrated' };

/* -------------------------------- state -------------------------------- */
/* A provider is one saved OpenAI-compatible endpoint. Several can be stored and
   switched from the top bar; generation options below them are global. */
const EMPTY_PROVIDER = {
  id: '', name: 'No provider', preset: 'custom', baseUrl: '', apiKey: '', useProxy: true,
  models: [],   // [{id, vision, audio, video, tools, src, manual, ctx, ctxManual}] — capabilities live per model, not per provider
  model: '',
};

let settings = {
  providers: [],
  active: '',
  // general
  theme: 'system',      // 'system' follows the OS; see applyUiPrefs()
  titleMode: 'first',   // conversation titles: 'first' non-empty line of your message, or 'model'-generated after the first reply
  titlePrompt: '',      // custom wording for the model-title request; {conversation} = first exchange, empty = built-in prompt
  pasteAsFile: 0,       // pasted text longer than this many characters becomes an attachment (0 = never)
  enterToSend: true,    // off: Enter = newline, Ctrl+Enter sends
  continueButton: true, // offer a fresh tool budget when the agentic limit is hit
  notifySound: true,    // brief chimes for completed turns and approval requests
  // context
  maxTokens: 0,
  contextWindow: 0,   // 0 = use the window detected for the current model
  compactMode: 'background',
  compactAt: 85,      // start compacting at this % of the window
  compactKeep: 24,    // how much of the window stays raw after a compact (verbatim requests, answers, fresh tool slice)
  compactRounds: 1,   // freshest tool rounds a fold leaves verbatim (1 = only the newest tool result)
  stripSummaryTokens: 1024,
  autoCompact: true,  // off = only warn, never rewrite history on its own
  // agentic
  mcpTimeout: 300,    // seconds an MCP tool call may take (a server can override it)
  parallelTools: true,// one round's tool calls run at the same time; off = one at a time
  earlyParallelTools: true,
  pinnedModels: {},   // provider id → model ids shown first in the model picker
  // display
  showStats: false,       // tokens + time under each reply
  showTurnStats: false,   // per agentic round inside a reply
  showThinking: true,     // stream the reasoning trace while the model writes it
  expandTools: false,     // tool cards start open instead of folded
  compactSteps: true,     // thinking + tool calls as flat one-line rows (no cards)
  userMarkdown: false,    // render your own messages as markdown
  thinkingMarkdown: false,
  fullCode: false,        // code blocks fill the thread height
  noAutoScroll: false,
  alwaysSidebar: false,   // off: desktop starts with the sidebar collapsed to the icon rail
  modelCaps: true,        // capability chips in the model selector
  micButton: true,
  canvasEngine: 'live', // canvas pane preview engine: 'live' iframe or 'image' raster
  canvasNet: false,     // on: canvas documents may fetch the internet (CSP connect-src); CORS still applies
  // media — attachments and how they reach the model and the store
  pdfRender: 'image',  // how PDF attachments are sent: rasterized 'image' pages, 'text' extraction, or the raw 'file'
  imageStore: 'dynamic', // how images from tools/attachments are stored: 'original' bytes, 'fit' target edge, or 'dynamic' shrink-on-overflow
  imageMaxEdge: 1568,    // longest edge images are shrunk to (px) — 'fit', and the model's copy
  sendOriginalVideo: true, // use native video input when the model supports it
  videoFps: 4,           // video frames sampled per second of video for the model (0 = no frames)
  videoAskSeconds: 30,   // videos longer than this ask before every frame is sampled (0 = never ask)
  samplingMode: 'provider',
  ...EMPTY_SAMPLING_NUMS,
  samplers: 'top_k;typ_p;top_p;min_p;temperature',
  autoSamplers: true,   // use the provider's sampler order in custom mode
  backend_sampling: false,
  // developer
  noReasoning: false,      // ignore reasoning_content / reasoning deltas entirely
  dropReasoning: false,    // do not replay earlier thinking to the model
  customJson: '',          // merged into chat requests in custom mode
  customCss: '',           // applied to this page
  agents: [],
  ttsProviders: [],
};
/* Snapshot of the shipped defaults — Settings → “Reset to default” restores this.
   load() only ever mutates `settings`, never this. */
const DEFAULTS = structuredClone(settings);
let chats = [];
let activeId = null;
let busy = false;
const busyChats = new Set();
const drafts = new Map();
const running = (id = activeId) => busyChats.has(id);
function composerDraft(id = activeId) {
  if (!drafts.has(id)) drafts.set(id, { text: '', files: [] });
  return drafts.get(id);
}
const getPending = () => composerDraft().files;
const setPending = (files) => { composerDraft().files = files; };
const reasoningOf = (c = chat()) => modelReasoning(prov(c), c || composerDraft(null));
const runPrefs = new WeakMap();
const requestPrefs = (c) => runPrefs.get(c) || agentPrefs(settings, c || composerDraft(null));
function snapshotRequestPrefs(c) {
  const prefs = { ...agentPrefs(settings, c) };
  runPrefs.set(c, prefs);
  return prefs;
}
const releaseRequestPrefs = (c) => runPrefs.delete(c);

export function withoutLegacyChatSettings(chat) {
  const { requestSettings, ...record } = chat;
  return record;
}

// Conversation approvals belong to this browser and stay outside chat imports and exports.
const toolApprovalsKey = (chatId) => `aiui.toolApprovals.${chatId}`;
function savedToolApprovals(chatId) {
  try {
    const grants = JSON.parse(localStorage.getItem(toolApprovalsKey(chatId)));
    if (Array.isArray(grants)) return grants;
  } catch { /* storage unavailable or invalid */ }
  return [];
}

export function hasToolApproval(chatId, agentId, toolName) {
  return savedToolApprovals(chatId).includes(JSON.stringify([agentId, toolName]));
}

export function saveToolApproval(chatId, agentId, toolName) {
  const grants = new Set(savedToolApprovals(chatId));
  grants.add(JSON.stringify([agentId, toolName]));
  try {
    localStorage.setItem(toolApprovalsKey(chatId), JSON.stringify([...grants]));
    return true;
  } catch { return false; }
}

function clearToolApprovals(chatId) {
  try { localStorage.removeItem(toolApprovalsKey(chatId)); } catch { /* storage unavailable */ }
}

/* ------------------------------ persistence ------------------------------ */
/* Chats live in IndexedDB, not localStorage: the ~5 MB localStorage quota
   cannot hold a long conversation plus its attachments, while IndexedDB gets a
   large share of disk (hundreds of MB at least). One record per chat, keyed by
   id; an `order` field keeps the sidebar sequence. localStorage remains the
   fallback for browsers without IndexedDB (some private modes), and the old
   key is migrated into the database on first run. */
const DB = { name: 'aiui', version: 1, store: 'chats' };
let db = null;           // IDBDatabase once open; null → localStorage mode
let chatsReady = false;  // nothing is written until the boot read finishes

const dbOpen = () => new Promise((resolve) => {
  let req;
  try { req = indexedDB.open(DB.name, DB.version); } catch { return resolve(null); }
  req.onupgradeneeded = () => { try { req.result.createObjectStore(DB.store, { keyPath: 'id' }); } catch { /* concurrent open */ } };
  req.onsuccess = () => resolve(req.result);
  req.onerror = req.onblocked = () => resolve(null);
});
const dbAll = (d) => new Promise((resolve) => {
  const r = d.transaction(DB.store).objectStore(DB.store).getAll();
  r.onsuccess = () => resolve(r.result || []);
  r.onerror = () => resolve(null);
});

/* Read chats from the database. The first run of this build adopts whatever
   the old localStorage build left behind, then frees that key — it was very
   likely the reason saves were failing. A marker key (not the record count)
   decides whether migration already happened, so an auto-created empty chat
   never masks the legacy history. */
async function loadChats() {
  if (serverMode()) {
    await serverChats.pull(chats, () => false, new Set());
    if (!guestMode() && !localStorage.getItem('aiui.serverMigration')) {
      const known = new Set(chats.map((item) => item.id));
      for (const id of known) await canvasDocGet(id, { migrate: true });
      await migrateLocalMedia(known);
      localStorage.setItem('aiui.serverMigration', '1');
    }
    chatsReady = true;
    return;
  }
  db = await dbOpen();
  if (!db) {
    try { chats = JSON.parse(localStorage.getItem(LS.chats) || '[]').map(withoutLegacyChatSettings); } catch { chats = []; }
    chatsReady = true;
    return;
  }
  const recs = (await dbAll(db)) || [];
  chats = recs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (b.created ?? 0) - (a.created ?? 0))
    .map(({ order, ...record }) => {
      const c = withoutLegacyChatSettings(record);
      savedSnap.set(c.id, { snap: JSON.stringify(c), order });
      for (const m of c.messages) delete m.remoteLive;
      return c;
    });
  const legacy = localStorage.getItem(LS.chats);
  if (!localStorage.getItem(LS.migrated)) {
    let old = [];
    try { old = JSON.parse(legacy || '[]'); } catch { /* unreadable → start fresh */ }
    // legacy chats keep their position; a same-id record from the DB wins
    const ids = new Set(chats.map((c) => c.id));
    chats = [...old.filter((c) => c && c.id && !ids.has(c.id)).map(withoutLegacyChatSettings), ...chats];
    chatsReady = true;
    if (await writeChats()) {
      localStorage.removeItem(LS.chats);   // free the quota the old build was fighting for
      try { localStorage.setItem(LS.migrated, '1'); } catch { /* quota — retried next boot, harmless */ }
    }
  } else {
    chatsReady = true;
  }
}

async function load() {
  let saved = {};
  if (!guestMode()) {
    try { saved = JSON.parse(localStorage.getItem(LS.settings) || '{}'); } catch { /* first run */ }
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  if (serverMode()) {
    const remote = await api('settings');
    if (remote) saved = remote;
    else {
      const { providers, active, apiKey, ...prefs } = saved;
      await api('settings', 'PUT', prefs);
    }
  }
  normalizeSampling(saved);
  delete saved.reasoningEffort;
  delete saved.sendReasoningEffort;
  settings = normalizeAgentSettings({ ...settings, ...saved });
  // the canvas preview engine used to live in its own key — adopt it once, then drop the old key
  if (saved.canvasEngine == null && localStorage.getItem('aiui.canvasEngine')) {
    settings.canvasEngine = localStorage.getItem('aiui.canvasEngine') === 'image' ? 'image' : 'live';
  }
  localStorage.removeItem('aiui.canvasEngine');
  if (!Array.isArray(settings.providers)) settings.providers = [];
  if (!settings.pinnedModels || typeof settings.pinnedModels !== 'object' || Array.isArray(settings.pinnedModels)) settings.pinnedModels = {};
  for (const k of Object.keys(settings.pinnedModels)) if (!Array.isArray(settings.pinnedModels[k])) delete settings.pinnedModels[k];
  settings.providers = settings.providers.filter((p) => p && p.id);
  if (!settings.providers.length) migrateProvider(settings);
  settings.providers.forEach(normalizeModels);
  if (!settings.providers.some((p) => p.id === settings.active)) settings.active = settings.providers[0]?.id || '';
  if (!serverMode()) localStorage.setItem(LS.settings, JSON.stringify(settings));
  applyUiPrefs();
  await loadChats();
  activeId = chats[0]?.id ?? null;
}

/* Settings that change the page itself: theme (system follows the OS), custom
   CSS, full-height code blocks, the mic button. Called at boot and whenever
   settings are saved. */
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
function applyUiPrefs() {
  document.documentElement.dataset.theme =
    settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : (darkMQ.matches ? 'dark' : 'light');
  let st = $('customCssStyle');
  if (!st) { st = document.createElement('style'); st.id = 'customCssStyle'; document.head.appendChild(st); }
  st.textContent = String(settings.customCss || '');
  $('thread')?.classList.toggle('full-code', !!settings.fullCode);
  document.documentElement.classList.toggle('compact-steps', settings.compactSteps !== false);
  $('btnAudio')?.classList.toggle('hidden', settings.micButton === false);
}
darkMQ.addEventListener('change', () => { if (settings.theme === 'system' || settings.theme == null) applyUiPrefs(); });

/* Older builds kept one provider directly on the settings object. */
function migrateProvider(s) {
  if (s.baseUrl) {
    s.providers.push({
      id: uid(),
      name: PRESETS[s.preset]?.label || 'Default',
      preset: s.preset || 'custom',
      baseUrl: s.baseUrl,
      apiKey: s.apiKey || '',
      useProxy: s.useProxy !== false,
      defCaps: { vision: s.supportsVision !== false, audio: s.supportsAudio !== false, tools: s.supportsTools !== false },
      models: Array.isArray(s.models) ? s.models : [],
      model: s.model || '',
    });
  }
  for (const k of ['preset', 'baseUrl', 'apiKey', 'useProxy', 'model', 'models', 'supportsVision', 'supportsAudio', 'supportsTools']) delete s[k];
  s.active = s.providers[0]?.id || '';
}

/* ------------------------- per-model capabilities -------------------------
   Capabilities belong to a model, not to a provider, so they are resolved in
   this order: manual override → provider /models metadata → name heuristics →
   preset defaults. Nothing has to be ticked by hand. The context window uses
   the same chain (manual → /models metadata → provider /props → heuristics). */

/* Keep model names and metadata the UI reads. A fetched /models list can
   carry hundreds of entries and OpenRouter-style metas drag pricing tables,
   descriptions and architecture blobs along — 465 of them ≈ 800 KB, which
   quietly eats the localStorage quota the chats need. One level deep, plus the
   nested `meta` llama.cpp reports. */
const META_KEEP = new Set([
  'name', 'display_name', 'displayName',
  'architecture', 'input_modalities', 'modalities', 'supported_parameters', 'supportedParameters', 'capabilities',
  'vision', 'audio', 'video', 'tools', 'supports_vision', 'supports_audio', 'supports_video', 'supports_tools',
  'n_ctx', 'context_length', 'context_window', 'max_context_length', 'max_model_len',
  'default_context_window', 'window_size', 'meta',
  'supported_reasoning_efforts', 'default_reasoning_effort',
]);
function slimMeta(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!META_KEEP.has(k)) continue;
    if (k === 'architecture') {
      out[k] = { modality: v?.modality, input_modalities: v?.input_modalities };
    } else if (k === 'meta' && v && typeof v === 'object') {
      out[k] = slimMeta(v);   // llama.cpp nests one level under `meta`
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Older saves stored plain model-id strings; upgrade them in place.
function normalizeModels(p) {
  if (!Array.isArray(p.models)) p.models = [];
  p.models = p.models.map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && m.id);
  for (const m of p.models) {
    m.meta = slimMeta(m.meta);   // strip bloat saved before the slimming landed
    const d = detectCaps(p, m);
    if (!m.manual) { m.vision = d.vision; m.audio = d.audio; m.video = d.video; m.tools = d.tools; m.src = d.src; }
    if (!m.ctxManual) { m.ctx = d.ctx; m.ctxSrc = d.ctxSrc; }
  }
  return p.models;
}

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

const defaultProvider = () =>
  settings.providers.find((p) => p.id === settings.active) ||
  settings.providers[0] || EMPTY_PROVIDER;

function prov(c = chat()) {
  const selection = c || composerDraft(null);
  const p = settings.providers.find((provider) => provider.id === selection.providerId);
  if (!p) return defaultProvider();
  return selection.modelId ? { ...p, model: selection.modelId } : p;
}
function saveSettings() {
  if (serverMode()) {
    clearTimeout(serverSettingsTimer);
    serverSettingsTimer = setTimeout(flushServerSettings, 200);
    syncProviders();
    return true;
  }
  let saved = true;
  try {
    localStorage.setItem(LS.settings, JSON.stringify(settings));
  } catch (err) {
    notify('Settings could not be saved in this browser: ' + err.message, 'err', { id: 'save', title: 'Save failed' });
    saved = false;
  }
  syncProviders(); // keep the server-side copy (providers.json) in step
  return saved;
}

/* Providers live on the server (providers.json) so they survive a browser data
   wipe and are shared across browsers; localStorage stays as the instant cache.
   Fire-and-forget, debounced — every mutation goes through saveSettings(). */
function flushServerSettings() {
  if (!serverSettingsTimer) return serverSettingsPending;
  clearTimeout(serverSettingsTimer);
  serverSettingsTimer = 0;
  const { providers, active, apiKey, ...prefs } = settings;
  const keepalive = new TextEncoder().encode(JSON.stringify(prefs)).length < 60_000;
  serverSettingsPending = serverSettingsPending.catch(() => {}).then(() => api('settings', 'PUT', prefs, { keepalive }));
  serverSettingsPending.catch((error) => notify(error.message, 'err', { id: 'settings-sync', title: 'Settings were not saved' }));
  return serverSettingsPending;
}

let agentSettingsRead;
export async function refreshAgentSettings() {
  if (!serverMode()) return;
  if (agentSettingsRead) return agentSettingsRead;
  const refresh = async () => {
    // A checkbox clicked in this tab must be saved before reading the workspace copy.
    const pending = flushServerSettings();
    await pending;
    const remote = await api('settings');
    // A newer local save takes precedence over this read.
    if (!remote || serverSettingsTimer || pending !== serverSettingsPending) return;
    const { agents, defaultAgentId, ttsProviders } = normalizeAgentSettings(remote);
    if (settings.defaultAgentId === defaultAgentId && JSON.stringify(settings.agents) === JSON.stringify(agents)
      && JSON.stringify(settings.ttsProviders) === JSON.stringify(ttsProviders)) return;
    Object.assign(settings, { agents, defaultAgentId, ttsProviders });
    renderHints();
    renderToolGroups();
  };
  agentSettingsRead = refresh().finally(() => { agentSettingsRead = undefined; });
  return agentSettingsRead;
}

let syncTimer = 0;
let providerWrite = Promise.resolve();
let provStamp = Number(localStorage.getItem(LS.provStamp) || 0); // when the local provider list last changed
function syncProviders() {
  if (guestMode()) return;
  clearTimeout(syncTimer);
  provStamp = Date.now();
  if (!serverMode()) try { localStorage.setItem(LS.provStamp, String(provStamp)); } catch { /* quota */ }
  syncTimer = setTimeout(flushProviderChanges, 400);
}

function flushProviderChanges() {
  if (!syncTimer) return providerWrite;
  clearTimeout(syncTimer);
  syncTimer = 0;
  const body = { active: settings.active, providers: settings.providers, savedAt: provStamp };
  providerWrite = providerWrite.catch(() => {}).then(() => api('providers', 'PUT', body));
  providerWrite.catch((err) => notify('Providers were not saved on the server: ' + err.message, 'err', { id: 'save', title: 'Save failed' }));
  return providerWrite;
}

/* Boot: whichever copy was touched more recently wins. If a save failed while
   the server was down, the local copy is newer and gets pushed back up instead
   of being overwritten (that used to silently revert model switches). */
async function loadProviders() {
  let r;
  try { r = await fetch('/api/providers'); } catch { return; } // offline/static hosting → stay local
  if (!r.ok) {
    notify(`The server's saved providers could not be read (HTTP ${r.status}) — using the local copy.`, 'warn', { id: 'providers', title: 'Providers' });
    return;
  }
  const store = await r.json().catch(() => null);
  if (!store || !Array.isArray(store.providers)) return;
  if (serverMode()) {
    if (store.providers.length || store.savedAt) {
      settings.providers = store.providers;
      settings.active = store.active || store.providers[0]?.id || "";
      settings.providers.forEach(normalizeModels);
    } else {
      let legacy = {};
      try { legacy = JSON.parse(localStorage.getItem(LS.settings) || '{}') || {}; } catch { /* unreadable */ }
      if (!Array.isArray(legacy.providers)) legacy.providers = [];
      if (!legacy.providers.length) migrateProvider(legacy);
      if (legacy.providers.length) {
        settings.providers = legacy.providers.filter((p) => p?.id);
        settings.active = legacy.active || settings.providers[0]?.id || "";
        settings.providers.forEach(normalizeModels);
        await api('providers', 'PUT', { active: settings.active, providers: settings.providers, savedAt: Date.now() });
      }
    }
    renderModelPop(); fillSettings(); renderHints(); stampActiveProvider();
    return;
  }
  const serverStamp = Number(store.savedAt || 0);
  if (store.providers.length && serverStamp >= provStamp) {
    settings.providers = store.providers;
    if (!store.providers.some((p) => p.id === settings.active)) settings.active = store.active || store.providers[0].id;
    settings.providers.forEach(normalizeModels);
    provStamp = serverStamp;
    try { localStorage.setItem(LS.provStamp, String(provStamp)); } catch { /* non-fatal */ }
    saveSettings(); renderModelPop(); fillSettings(); renderHints(); stampActiveProvider();
  } else if (settings.providers.length) {
    syncProviders(); // local is newer (or the server is empty) → push it up
  }
}
/* Debounced: streaming fires this after every agentic round, and each keystroke
   in the title field fires it too. One flush writes every *changed* record and
   drops deleted chats in a single transaction. */
let flushTimer = 0;
const savedSnap = new Map();   // chat id → {snap, order} last written; unchanged chats are skipped
const deletedChats = new Set();
let nextOrder = -Date.now();

function saveChats() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { flushTimer = 0; writeChats(); }, 200);
}

function writeChats() {
  if (serverMode()) return flushServerChats();
  if (!chatsReady) return Promise.resolve(false);
  if (!db) return Promise.resolve(saveChatsLocal());
  return new Promise((resolve) => {
    const tx = db.transaction(DB.store, 'readwrite');
    const store = tx.objectStore(DB.store);
    const deleted = [...deletedChats];
    let ok = true;
    tx.oncomplete = () => {
      for (const id of deleted) deletedChats.delete(id);
      if (ok) dismiss('save');
      resolve(ok);
    };
    tx.onerror = () => { ok = false; };   // the abort handler does the talking
    tx.onabort = () => {
      savedSnap.clear();   // retry everything next time — a record may be half-written
      notify('Chat history could not be stored — browser storage is full or blocked. Export it from Settings.', 'err', { id: 'save', title: 'Save failed' });
      resolve(false);
    };
    for (const id of deleted) { store.delete(id); savedSnap.delete(id); }
    nextOrder = Math.min(nextOrder, -Date.now());
    for (const c of [...chats].reverse()) {
      if (isRemoteRunning(c.id)) continue;
      const snap = JSON.stringify(c);
      const prev = savedSnap.get(c.id);
      if (prev?.snap === snap) continue;
      const order = prev?.order ?? --nextOrder;
      savedSnap.set(c.id, { snap, order });
      store.put({ ...c, order });
    }
  });
}

/* No IndexedDB (or it failed to open) → the old localStorage path, with the
   emergency trim of oversized attachments. */
function saveChatsLocal() {
  try {
    localStorage.setItem(LS.chats, JSON.stringify(chats));
    dismiss('save');   // a good write clears any earlier trim/failure notice
    return true;
  } catch (err) {
    // strip oversized blobs that would blow the localStorage quota, then retry
    const slim = chats.map((c) => ({ ...c, messages: c.messages.map((m) => ({ ...m, files: (m.files || []).map((f) => ({ ...f, dataUrl: f.dataUrl.length > 400_000 ? '' : f.dataUrl })) })) }));
    try {
      localStorage.setItem(LS.chats, JSON.stringify(slim));
      notify('Chat history was too large — big attachments were dropped from storage, but this session keeps them.', 'warn', { id: 'save', title: 'Chats trimmed to fit' });
      return true;
    } catch {
      notify('Chat history could not be stored at all — it will be lost when this tab closes. Export it from Settings.', 'err', { id: 'save', title: 'Save failed' });
      return false;
    }
  }
}

/* A debounced write must not ride a timer through tab close — flush it while
   the page is still alive and the browser still commits transactions. */
export async function flushServerChats(keepalive = false, runningChatId = null) {
  if (!serverMode() || !chatsReady) return true;
  try {
    // Active turns write at prompt and completion checkpoints. Other flushes
    // must leave the saved assistant snapshot stable for a detached stream.
    const writable = chats.filter(({ id }) => !isRemoteRunning(id) && (!running(id) || id === runningChatId));
    await serverChats.push(writable, deletedChats, {
      keepalive,
      trim: (item) => !keepalive && !running(item.id) && chats.includes(item),
      onTrim: (item) => { if (chat() === item) { renderThread(); renderHints(); } },
    });
    dismiss('chat-sync');
    return true;
  } catch (error) {
    notify(error.message, 'err', { id: 'chat-sync', title: 'Chat changes have not synced' });
    return false;
  }
}

export async function savedPromptHead(c, refresh = false) {
  if (refresh) await serverChats.rebase(c);
  await Promise.all([flushServerSettings(), flushProviderChanges()]);
  if (!await flushServerChats(false, c.id)) throw new Error('Save the chat before generating a prompt.');
  const head = serverChats.head(c.id);
  if (!head) throw new Error('The chat is unavailable on the server.');
  return head;
}

export function startServerChatSync() {
  if (!serverMode()) return;
  let checkingRuns = false;
  let refreshPending = false;
  let lastPull = 0;
  let pendingSnapshot;
  async function refresh() {
    try {
      const before = { ...chat() };
      const offset = chatHistoryOffset(before);
      const updated = await serverChats.pull(chats, (id) => running(id) && !serverRuns.get(id)?.managed, deletedChats);
      lastPull = Date.now();
      if (updated.size) {
        if (activeId && !chat()) newChat();
        renderChatList();
        if (updated.has(activeId)) {
          $('chatTitle').value = chat()?.title || '';
          stampActiveProvider(); renderModelPop();
          const { messages, ...meta } = chat();
          const { messages: previous, ...previousMeta } = before;
          const msgId = (serverRuns.get(activeId) || tabRuns.get(activeId))?.msgId;
          const onlyLiveReplyChanged = msgId && before.id === activeId && offset === chatHistoryOffset(chat())
            && previous?.length === messages.length && previous.at(-1)?.id === msgId && messages.at(-1)?.id === msgId
            && JSON.stringify(previousMeta) === JSON.stringify(meta)
            && messages.slice(0, -1).every((message, i) => JSON.stringify(message) === JSON.stringify(previous[i]));
          if (!onlyLiveReplyChanged || !renderLiveProgress(activeId, msgId)) renderThread();
          renderHints();
        }
        if (!activeId) renderThread();
      }
      const live = serverRuns.get(activeId);
      const previewing = live?.managed && live.cur?.calls?.some((call) => call.name === 'canvas__create' && call.result == null);
      if ((!running(activeId) || live?.managed) && !previewing) await loadCanvas({ silent: true });
      if (!flushTimer) await flushServerChats();
    } catch (error) {
      if (error.status === 401) location.reload();
    }
  }

  async function checkRuns(force = false) {
    if (document.hidden) return;
    if (checkingRuns) {
      refreshPending ||= force;
      return;
    }
    checkingRuns = true;
    const watching = activeId;
    let indexChanged = false;
    let replyChanged = false;
    try {
      const now = Date.now();
      for (const [id, run] of tabRuns) {
        if (now - run.at > REMOTE_STALE) { tabRuns.delete(id); indexChanged = true; }
      }
      if (pendingSnapshot) {
        const { watch, runs } = pendingSnapshot;
        pendingSnapshot = undefined;
        if (watch === (watching || '')) {
          const next = new Map(runs.filter((run) => run.managed || !running(run.chatId)).map((run) => {
            const previous = serverRuns.get(run.chatId);
            const observedAt = previous?.id === run.id ? previous.observedAt : now;
            const startedAt = Number.isFinite(run.elapsedMs) ? now - run.elapsedMs : undefined;
            const roundStartedAt = run.roundStreaming ? now - run.roundElapsedMs : undefined;
            return [run.chatId, { ...run, observedAt, startedAt, roundStartedAt }];
          }));
          const before = serverRuns.get(watching);
          const after = next.get(watching);
          indexChanged ||= next.size !== serverRuns.size || [...next].some(([id, run]) => serverRuns.get(id)?.id !== run.id);
          force ||= before?.id !== after?.id || before?.roundCount !== after?.roundCount;
          replyChanged = before?.id !== after?.id || before?.version !== after?.version || before?.msgId !== after?.msgId;
          serverRuns = next;
        }
      }
      if (force || indexChanged || now - lastPull >= 4000) await refresh();
      if (force || indexChanged) renderChatList();
      if (force || indexChanged || replyChanged) {
        paintBusy();
        if (replyChanged || !activeId || force) {
          const msgId = (serverRuns.get(activeId) || tabRuns.get(activeId))?.msgId;
          if (!renderLiveProgress(activeId, msgId)) renderThread();
          else renderTokenHint();
          const preview = serverRuns.get(activeId)?.cur?.calls?.find((call) => call.name === 'canvas__create' && call.result == null);
          if (preview) canvasLive(preview.name, preview.args, activeId);
        }
      }
    } finally {
      checkingRuns = false;
      if (refreshPending || pendingSnapshot) {
        const force = refreshPending;
        refreshPending = false;
        void checkRuns(force);
      }
    }
  }

  const catchUp = () => void checkRuns(true);
  watchLiveChat = connectLiveChats(activeId, (snapshot, reconnected) => {
    pendingSnapshot = snapshot;
    void checkRuns(reconnected);
  }, () => location.reload());
  void checkRuns(true);
  setInterval(() => void checkRuns(), 1000);
  addEventListener('online', catchUp);
  document.addEventListener('visibilitychange', catchUp);
  onSync((ev) => {
    if (running(ev.chatId)) return;
    if (ev.type === 'turn-start' || ev.type === 'turn-progress') {
      tabRuns.set(ev.chatId, ev);
      if (ev.type === 'turn-progress') { paintRemote(ev.chatId); return; }
    } else if (ev.type === 'turn-end' || ev.type === 'turn-abort') {
      tabRuns.delete(ev.chatId);
    } else return;
    catchUp();
  });
}

export function flushSettings() {
  return Promise.all([flushServerSettings(), serverMode() && flushProviderChanges()]);
}

export async function flushSettingsAndChats() {
  clearTimeout(flushTimer);
  flushTimer = 0;
  const [saved] = await Promise.all([writeChats(), flushSettings()]);
  return saved;
}

const flushNow = () => {
  if (serverMode()) {
    clearTimeout(flushTimer);
    flushTimer = 0;
    void flushServerSettings();
    void flushServerChats(true);
    return;
  }
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; writeChats(); }
};
addEventListener('pagehide', flushNow);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });
const chat = () => chats.find((c) => c.id === activeId);

/* ------------------------------- url routing -------------------------------
   #c=<id> names the conversation: a reload (or a pasted link) lands on it. A
   missing or unknown id routes to a new chat. The hash is written through
   replaceState — switching chats must not grow the back-button history. */
const chatFromHash = () => (/^#c=(\w+)/.exec(location.hash) || [])[1] || '';
const hasChat = (id) => !!id && chats.some((c) => c.id === id);
function syncHash(id) {
  const want = id ? '#c=' + id : '';
  if (location.hash !== want) history.replaceState(null, '', want || location.pathname + location.search);
  watchLiveChat?.(id);
}
function routeFromHash() {
  const id = chatFromHash();
  if (hasChat(id)) switchChat(id);
  else newChat();
}
addEventListener('hashchange', () => {          // manual edits / shared links
  const id = chatFromHash();
  if (hasChat(id)) { if (id !== activeId) switchChat(id); }
  else newChat();
});

function newChat() {
  // A fresh chat stays a draft: no id and no history entry. It only becomes a
  // real chat — an id, a sidebar card, a routed url — when the first message is
  // sent (startChat, from the send path), so empty "New chat" records never
  // pile up in the history.
  switchChat(null);
}

/* The draft becomes a real chat: an id, a history entry, a routed url. Called
   from the send path (and by tests that seed history) — never on its own. */
export const chatHistoryOffset = (c) => c && serverMode() ? serverChats.offset(c.id) : 0;
export const chatPromptRevision = (c) => chatHistoryOffset(c) ? serverChats.head(c.id) : undefined;

export async function loadOlderChatTurns(c) {
  if (!await flushServerChats()) throw new Error('Could not save the current chat before loading earlier turns.');
  return serverChats.loadOlder(c);
}

export async function updateSavedContextSummary(c, head, edit) {
  await flushServerSettings();
  if (!await flushServerChats()) throw new Error('Could not save the chat before updating the summary.');
  await serverChats.rebase(c);
  return serverChats.updateSummary(c, head, edit);
}

export async function compactEarlierChatTurns(c) {
  if (!chatHistoryOffset(c)) return false;
  if (!await flushServerChats()) return false;
  try { return await serverChats.compactEarlier(c); }
  catch (error) {
    notify(error.message, 'warn', { id: 'compact-earlier-' + c.id, title: 'Earlier turns could not be compacted' });
    return false;
  }
}

export async function fullChatsForExport(items) {
  if (!serverMode()) return items;
  if (!await flushServerChats()) throw new Error('Could not save the current chat before export.');
  const records = [];
  for (const c of items) {
    const result = await api('chats/' + encodeURIComponent(c.id) + '?all=1');
    if (!result.value) throw new Error('The chat is unavailable on the server.');
    records.push(result.value);
  }
  return records;
}

export function markChatReplacement(c) {
  clearToolApprovals(c.id);
  if (serverMode()) serverChats.trackReplacement(c.id);
}

export function trackNewChat(c) {
  if (serverMode()) serverChats.trackNew(c.id);
}

function dropServerChat(id) {
  stopRun(id);
  clearToolApprovals(id);
  const index = chats.findIndex((item) => item.id === id);
  if (index >= 0) chats.splice(index, 1);
  if (activeId === id) newChat();
  else if (index >= 0) renderChatList();
  drafts.delete(id);
  forgetServerCanvas(id);
}

function startChat() {
  const c = { id: uid(), title: 'New chat', messages: [], created: Date.now() };
  c.agentId = agentFor(settings, activeId === null ? composerDraft(null) : null).id;
  const p = activeId === null ? prov(null) : defaultProvider();
  if (p.id) {
    c.providerId = p.id;
    c.modelId = p.model || '';
  }
  if (activeId === null) {
    const { effort } = reasoningOf(null);
    if (effort) c.reasoningEffort = effort;
  }
  trackNewChat(c);
  chats.unshift(c);
  const from = activeId;
  if (!from) {
    drafts.set(c.id, composerDraft(null));
    drafts.delete(null);
  } else {
    composerDraft().text = $('input').value;
    $('input').value = '';
  }
  activeId = c.id;
  syncHash(c.id);
  if (from) { autoGrow(); renderAttachments(); }
  return c;
}

export function importSettings(prefs) {
  const merged = { ...settings, ...prefs };
  if (Object.hasOwn(prefs, 'agents')) {
    merged.defaultAgentId = prefs.defaultAgentId;
    merged.independentAgentTools = prefs.independentAgentTools;
  }
  settings = normalizeAgentSettings(merged);
}

function switchChat(id) {
  if (id !== activeId) {
    composerDraft().text = $('input').value;
    $('input').value = composerDraft(id).text;
    closeBusySendMenu();
  }
  activeId = id;
  syncHash(id);
  const c = chat();
  setStickToBottom(true); // switching chats shows the latest — re-pin
  closePops();
  paintBusy(); stampActiveProvider(); renderModelPop(); renderHints();
  renderFollowUps(c);
  saveChats(); renderChatList(); renderThread(); renderAttachments(); autoGrow();
  loadCanvas().catch(() => {});
  $('chatTitle').value = c?.title ?? '';
}

async function deleteChat(id) {
  // the canvas document is one record with the chat in this browser, so deleting
  // the chat has to delete it — one stray ✕ must not leave a document behind
  if (!confirm('Delete this chat? Its canvas and stored media are deleted too.')) return;
  // a turn still running in this chat dies with it: un-aborted, its tool calls
  // would keep writing canvas documents under whatever chat is active next
  stopRun(id);
  clearToolApprovals(id);
  deletedChats.add(id);
  chats = chats.filter((x) => x.id !== id);
  // deleting the active chat jumps to a fresh draft — never to another chat
  if (activeId === id) newChat();
  else {
    syncHash(activeId);
    saveChats(); renderChatList(); renderThread();
    $('chatTitle').value = chat()?.title ?? '';
  }
  drafts.delete(id);
  if (serverMode()) { await flushServerChats(); return; }
  // await the record delete before the pane re-reads, so the next chat's
  // loadCanvas can't race ahead of it and paint the doomed document
  await canvasDocDelete(id).catch(() => {});
  // and the media its tool calls stored in this browser (media that another
  // chat also quotes is kept, minus this chat's name on it)
  mediaDeleteChat(id).catch(() => {});
  loadCanvas().catch(() => {});
}

/* The settings clean-up button: every chat, its canvas document and the whole
   media store go in one sweep. deleteChat per chat would still leave the parts
   no chat references anymore — rewinds keep those on purpose — so the store is
   wiped itself. */
async function deleteAllChats() {
  const ids = chats.map((c) => c.id);
  for (const id of ids) { stopRun(id); deletedChats.add(id); }
  chats = [];
  newChat();
  for (const id of ids) {
    drafts.delete(id);
    clearToolApprovals(id);
  }
  if (serverMode()) {
    if (await flushServerChats()) await mediaDeleteAll().catch((error) => notify(error.message, "err"));
    return;
  }
  // per-chat server working copies, then the documents stored in this browser
  // (see deleteChat: the server copy goes before anything re-reads it)
  await Promise.all(ids.map(async (id) => {
    await canvasDocDelete(id).catch(() => {});
  }));
  await mediaDeleteAll().catch(() => {});
}

function setBusy(on, id = activeId) {
  if (on) busyChats.add(id);
  else busyChats.delete(id);
  if (id === activeId) { paintBusy(); renderHints(); }
  renderChatList();
}

function paintBusy() {
  busy = running();
  const remote = isRemoteRunning(activeId);
  const managedRemote = remote && !!serverManagedRun(activeId);
  const hasDraft = !!($('input').value.trim() || getPending().length);
  const showFollowUp = hasDraft && (busy || managedRemote);
  // the last message's Continue button is for an idle chat — see thread.css
  document.body.classList.toggle('run-active', busy || remote);
  $('btnSend').classList.toggle('hidden', busy || remote);
  $('btnSend').disabled = remote;
  $('btnStop').classList.toggle('hidden', !(busy || remote) || showFollowUp);
  $('btnBusySend').classList.toggle('hidden', !showFollowUp);
  if (!showFollowUp) closeBusySendMenu();
  $('input').placeholder = busy || managedRemote ? 'Message while the agent is working…' : remote ? 'Answering…'
    : settings.enterToSend === false ? 'Message… (Ctrl+Enter to send)'
    : 'Message… (Enter to send, Shift+Enter for a new line)';
}

function closeBusySendMenu() {
  $('busySendMenu').classList.add('hidden');
  $('btnBusySend').setAttribute('aria-expanded', 'false');
}

function refreshComposerSendState() { paintBusy(); }

/* Keep model ID namespaces visible and use the basename for absolute paths. */
function tidyModelName(id) {
  if (!id) return { name: '', tags: [] };
  const raw = String(id);
  const path = /^(?:[a-z]:)?[\\/]/i.test(raw) ? raw.split(/[\\/]/).pop() : raw;
  const slash = path.lastIndexOf('/');
  const namespace = path.slice(0, slash + 1);
  let s = path.slice(slash + 1).replace(/\.gguf$/i, '');
  const colon = s.indexOf(':');
  let tags = [];
  if (colon !== -1) {
    tags = s.slice(colon + 1).split('-').map((tag) => tag.replace(/_/g, ' ').trim()).filter(Boolean);
    s = s.slice(0, colon);
  }
  s = s.replace(/[-_]+/g, ' ').trim().replace(/^\w/, (c) => c.toUpperCase());
  return { name: s ? namespace + s : raw, tags };
}

export function modelDisplay({ id, meta }) {
  const { name, tags } = tidyModelName(id);
  const serverName = [meta?.display_name, meta?.displayName, meta?.name]
    .find((value) => typeof value === 'string' && value.trim() && value !== id);
  return { name: serverName || name, tags };
}

/* ---------------------- turns running in other tabs ----------------------
   A turn belongs to the tab that started it, but the chat should look the
   same everywhere in this browser. The owner broadcasts its progress (see
   chat.js); the other tabs fold it into their own copy of the message, so an
   answer that is still streaming — and still collecting tool results — stays
   on screen instead of looking finished or empty. */
const remoteRuns = new Map();   // chat id → { msgId, at } of the turn mirrored from another tab
const tabRuns = new Map();
let serverRuns = new Map();
const isRemoteRunning = (id) => !running(id) && (remoteRuns.has(id) || serverRuns.has(id) || tabRuns.has(id));
export const remoteServerRunId = (id) => serverRuns.get(id)?.id || '';

export const serverManagedRun = (id) => serverRuns.get(id)?.managed ? serverRuns.get(id).id : '';
export function serverRoundContext(chatId, msgId) {
  const run = serverRuns.get(chatId);
  return run?.managed && run.msgId === msgId ? run : null;
}
export async function finishServerTurn(c, id) {
  if (!chats.includes(c)) return;
  await serverChats.rebase(c);
  if (serverRuns.get(c.id)?.id === id) serverRuns.delete(c.id);
  if (activeId === c.id) {
    paintBusy();
    void loadCanvas({ silent: true });
  }
}
export function serverLiveMessage(chatId, message) {
  const run = serverRuns.get(chatId);
  const tabRun = tabRuns.get(chatId);
  if ((running(chatId) && !run?.managed) || (run?.msgId !== message.id && tabRun?.msgId !== message.id)) return message;
  const live = { ...message };
  const rounds = message.rounds || [];
  if (run?.msgId === message.id && run.cur) {
    live.serverLive = true;
    live.liveStartedAt = run.startedAt ?? ((message.serverRunIds?.length ?? 0) <= 1 && Number.isFinite(message.ts) ? message.ts : run.observedAt);
    const cur = (run.managed ? rounds.length === run.roundCount : rounds.length <= run.roundCount) ? run.cur : null;
    if (cur && Number.isFinite(run.roundElapsedMs)) {
      live.liveRound = {
        index: rounds.length, usage: run.usage, ms: run.roundElapsedMs, startedAt: run.roundStartedAt,
        chars: (cur.text?.length || 0) + (cur.think?.length || 0),
      };
    }
    applyRemoteProgress(live, { rounds, cur });
  } else {
    applyRemoteProgress(live, { rounds: tabRun?.rounds || rounds, cur: tabRun?.cur });
  }
  return live;
}
const REMOTE_STALE = 10 * 60 * 1000; // no news for this long → the owning tab is gone

function forgetRemote(chatId) {
  remoteRuns.delete(chatId);
  const c = chats.find((x) => x.id === chatId);
  if (!c) return;
  for (const m of c.messages) if (m.remoteLive) delete m.remoteLive;
}

/* Progress carries the finished rounds plus the round still in flight; the
   follower rebuilds one message out of them. `content` stays empty on purpose:
   the rounds already hold every line, so nothing is drawn twice. */
function applyRemoteProgress(m, ev) {
  const rounds = (ev.rounds || []).map((r) => ({ ...r, calls: r.calls || [] }));
  const cur = ev.cur;
  if (cur && (cur.text || cur.think || cur.calls?.length)) {
    rounds.push({ text: cur.text || '', think: cur.think || '', field: cur.field, defaultReasoningEffort: cur.defaultReasoningEffort, calls: cur.calls || [] });
  }
  m.rounds = rounds;
  m.toolCalls = rounds.flatMap((r) => r.calls);
  m.content = '';
  m.remoteLive = true;
}

let remotePaintAt = 0, remotePaintTimer = 0;
function paintRemote(chatId) {
  if (activeId !== chatId) return;           // that chat is not the one on screen
  const fire = () => {
    remotePaintTimer = 0;
    if (activeId !== chatId) return;
    remotePaintAt = Date.now();
    const msgId = (serverRuns.get(chatId) || tabRuns.get(chatId) || remoteRuns.get(chatId))?.msgId;
    if (!renderLiveProgress(chatId, msgId)) renderThread();
    renderHints();
  };
  const wait = 200 - (Date.now() - remotePaintAt);
  if (wait <= 0) fire();
  else if (!remotePaintTimer) remotePaintTimer = setTimeout(fire, wait);
}

onSync((ev) => {
  if (serverMode()) return;
  const now = Date.now();
  // a tab closed mid-turn leaves its flag behind — clear it once it goes quiet
  for (const [id, r] of remoteRuns) if (now - r.at > REMOTE_STALE) forgetRemote(id);

  const c = chats.find((x) => x.id === ev.chatId);
  if (!c) return;

  if (ev.type === 'turn-start') {
    // the other tab already pushed the user turn; mirror both messages here
    for (const m of [ev.user, ev.msg]) {
      if (m?.id && !c.messages.some((x) => x.id === m.id)) c.messages.push(m);
    }
    const i = ev.msg?.id ? c.messages.findIndex((x) => x.id === ev.msg.id) : -1;
    if (i >= 0) {
      if (ev.continued) c.messages[i] = ev.msg;
      c.messages[i].remoteLive = true;
    }
    remoteRuns.set(c.id, { msgId: ev.msg?.id || '', at: now });
    if (ev.title) c.title = ev.title;
    saveChats(); renderChatList();
  } else if (ev.type === 'turn-progress') {
    const m = c.messages.find((x) => x.id === ev.msgId);
    if (!m) return;                          // the message was deleted here meanwhile
    applyRemoteProgress(m, ev);
    remoteRuns.set(c.id, { msgId: m.id, at: now });
  } else if (ev.type === 'turn-end') {
    if (ev.msg?.id) {
      const i = c.messages.findIndex((x) => x.id === ev.msg.id);
      const { remoteLive, ...msg } = ev.msg; // the marker is ours, not part of the message
      if (i >= 0) c.messages[i] = msg;
      else c.messages.push(msg);
    }
    if (ev.title) c.title = ev.title;
    forgetRemote(c.id);
    saveChats(); renderChatList();
  } else if (ev.type === 'turn-abort') {
    // the tab running this turn went away: stop mirroring, let the chat be used
    forgetRemote(c.id);
  } else if (ev.type === 'chat-title') {
    if (!ev.title) return;
    c.title = ev.title;
    saveChats(); renderChatList();
  } else return;

  if (activeId === c.id) paintBusy();
  paintRemote(c.id);
});

// a tab that was in the background skipped the paints — catch up when it is looked at
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !remoteRuns.size) return;
  renderThread(); renderHints();
});

export { CTX_TABLE, DEFAULTS, EMPTY_PROVIDER, LS, PRESETS, activeId, applyUiPrefs, busy, capsOf, chat, chats, composerDraft, deleteAllChats, deleteChat, detectCaps, getPending, guessCaps, guessCtx, isRemoteRunning, load, loadProviders, metaCaps, metaCtx, migrateProvider, newChat, normalizeModels, presetCaps, prov, reasoningOf, refreshComposerSendState, releaseRequestPrefs, requestPrefs, routeFromHash, running, saveChats, saveSettings, setBusy, setPending, settings, snapshotRequestPrefs, startChat, suffixCtx, switchChat, syncProviders, syncTimer, tidyModelName };
