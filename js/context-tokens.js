import { estimatePrompt, CPT, IMAGE_TOKENS } from './prompt-estimate.mjs';
import { modelImageLimit } from './prompt-data.mjs';
export { CPT, MSG_OVERHEAD, IMAGE_TOKENS, AUDIO_BYTES_PER_TOKEN, TOOL_CALL_OVERHEAD } from './prompt-estimate.mjs';
/* Exact tokens — counting what a request costs, and calibrating the guess.

   A characters-per-token guess is always a little wrong per model, and being
   wrong is exactly what the window management tries to avoid. So when the
   provider can count tokens itself, we ask it to. Two shapes, tried in order:

     request — llama.cpp's /v1/chat/completions/input_tokens takes the very
               messages (+tools) we are about to send and reports the exact
               input cost: chat-template framing, tool schemas and mmproj
               image tiles included. prepareMessages and the meter use this.
     text    — llama.cpp /tokenize, vLLM /tokenize, Ollama /api/tokenize count
               one string at a time. Every text piece of the request is
               counted exactly through a cache; only the small per-message
               framing constants stay estimated (calibration absorbs them).

   Providers with neither (OpenAI, hosted gateways, …) use the character
   estimate + calibration. Endpoint choices survive reloads. A failed endpoint
   triggers rediscovery, and a provider with no match is probed again after a
   cooldown. All counts are LRU-cached: the synchronous
   estimate() (strip loops, compact fit-finding, the meter) reads them for
   free and only falls back to the guess for strings never counted. */

import { apiBase, headers } from './chat.js';

/* The fallback guess for providers with no tokenizer endpoint of their own. */
import { providerFetch } from './provider-delta.js';
import { serverMode } from './server-api.js';
import { storedPromptOf } from './prompt-source.js';

const PX_PER_TOKEN = 28 * 28;      // 28px vision patches (Qwen-VL family): one token each
const IMAGE_TOKEN_MAX = 4096;      // sanity ceiling — aiui already shrinks to imageMaxEdge

const TOK_RETRY_MS = 5 * 60_000;  // re-probe a provider that had no tokenizer
const TOK_CACHE_MAX = 1200;       // tokenized strings kept (Map order = LRU)
const TOK_BATCH = 8;              // concurrent tokenizer requests per burst
const REQ_CACHE_MAX = 6;          // exact whole-request counts kept by shape

const tokCache = new Map();       // provider/model and text -> exact count
const tokPending = new Map();     // provider/model and text -> in-flight count
const reqCache = new Map();       // request key -> exact token count
const reqPending = new Map();     // request key -> in-flight count
const tokenizers = new Map();
const tokProbes = new Map();

const provTokId = (p) => JSON.stringify([p?.id, p?.baseUrl, p?.model, !!p?.useProxy, serverMode()]);

/* Counting is armed per provider+model by the first real request for it: a
   llama.cpp-style server loads the model a tokenize or input_tokens call
   names, so a count fired "just to paint the meter" preloads a model the user
   may be about to switch away from (and the swap blocks everything meanwhile).
   Until a message is actually sent to this exact provider+model, every
   counting path stays local — cached counts and the character estimate; a
   model or provider switch stands the guard back up for the new one. */
const armedTokenizers = new Set();
export function armTokens(p) { armedTokenizers.add(provTokId(p)); }

/* Endpoint candidates: the OpenAI base and the server root (llama.cpp serves
   /tokenize at the root even when the base URL ends in /v1; Ollama serves
   /api/tokenize at the root of an .../v1 base), all through the same CORS
   proxy mapping apiBase() applies to chat requests. */
function tokCandidates(p) {
  const raw = (p?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return [];
  let root = '';
  try { root = new URL(raw).origin; } catch { root = ''; } // scheme-less base: no root to derive
  const urls = [];
  for (const b of [raw, root]) {
    const u = apiBase({ ...p, baseUrl: b, useProxy: serverMode() || p.useProxy });
    if (u && !urls.includes(u)) urls.push(u);
  }
  const native = urls[0]?.replace(/\/v1$/, '');      // Ollama: native API beside the /v1 one
  if (native && native !== urls[0] && !urls.includes(native)) urls.push(native);
  return urls;
}

async function probeUrl(url, body, check, p) {
  try {
    const r = await fetch(url, { method: 'POST', headers: headers(p), body: JSON.stringify(body) });
    if (!r.ok) return false;
    return check(await r.json().catch(() => null));
  } catch { return false; }                          // 404 / CORS / network → no endpoint here
}

/* One body that every known tokenizer accepts: llama.cpp reads `content`,
   vLLM and Ollama read `prompt` (+ `model`), and both special-token flags are
   spelled per family so no endpoint counts a per-piece BOS the template adds
   only once. No special tokens → just the text's own count. */
const tokBody = (s, model) => ({ content: s, prompt: s, model: model || undefined, add_special: false, add_special_tokens: false });

function tokenizerEndpoints(p) {
  const urls = tokCandidates(p);
  return {
    count: urls.map((url) => url + '/chat/completions/input_tokens'),
    text: serverMode() ? [] : [
      ...urls.map((url) => url + '/tokenize'),
      ...urls.map((url) => url + '/api/tokenize'),
    ],
  };
}

function rememberTokenizer(id, p, { countUrl, textUrl, checkedAt }) {
  const tok = {
    id, countUrl, textUrl, checkedAt, model: p?.model || '',
    misses: new Set(), missTimer: 0,
  };
  tokenizers.set(id, tok);
  return tok;
}

function detectTokenizer(p, retry = false) {
  const id = provTokId(p);
  if (tokProbes.has(id)) return tokProbes.get(id);
  const current = tokenizers.get(id);
  if (!retry && current && (current.textUrl || current.countUrl || Date.now() - current.checkedAt < TOK_RETRY_MS)) {
    return Promise.resolve(current);
  }
  const endpoints = tokenizerEndpoints(p);
  const storageKey = 'aiui.tokenizer.' + id;
  if (!current && !retry) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (saved && Number.isFinite(saved.checkedAt)
        && (saved.countUrl === null || endpoints.count.includes(saved.countUrl))
        && (saved.textUrl === null || endpoints.text.includes(saved.textUrl))
        && (saved.countUrl || saved.textUrl || Date.now() - saved.checkedAt < TOK_RETRY_MS)) {
        return Promise.resolve(rememberTokenizer(id, p, saved));
      }
    } catch { /* storage unavailable */ }
  }
  const promise = (async () => {
    const model = p?.model || '';
    const countBody = { model: model || undefined, messages: [{ role: 'user', content: 'ping' }] };
    const probe = (urls, body, count) => Promise.all(urls.map(async (url) => (
      await probeUrl(url, body, (j) => Number.isFinite(count(j)), p) ? url : null
    )));
    const [counts, texts] = await Promise.all([
      probe(endpoints.count, countBody, wholeTokenCount),
      probe(endpoints.text, tokBody('ping', model), textTokenCount),
    ]);
    const saved = {
      checkedAt: Date.now(),
      countUrl: counts.find(Boolean) || null,
      textUrl: texts.find(Boolean) || null,
    };
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch { /* storage unavailable */ }
    return rememberTokenizer(id, p, saved);
  })().finally(() => tokProbes.delete(id));
  tokProbes.set(id, promise);
  return promise;
}

function rememberTok(s, n) {
  if (tokCache.size >= TOK_CACHE_MAX) tokCache.delete(tokCache.keys().next().value);
  tokCache.set(s, n);
}

function wholeTokenCount(body) {
  const count = Number(body?.input_tokens ?? body?.count ?? (Array.isArray(body?.tokens) ? body.tokens.length : NaN));
  return count >= 0 ? count : NaN;
}

function textTokenCount(body) {
  const count = Array.isArray(body?.tokens) ? body.tokens.length : body?.count;
  return count >= 0 ? count : NaN;
}

async function countWithTokenizer(p, tok, field, send, readCount) {
  const url = tok[field];
  if (!url) return null;
  const read = async (endpoint) => {
    const response = await send(endpoint);
    // These statuses can describe a particular prompt instead of the endpoint.
    if ([400, 409, 413, 422, 429].includes(response.status)) return null;
    if (!response.ok) throw new Error('Tokenizer HTTP ' + response.status);
    const count = readCount(await response.json());
    if (!Number.isFinite(count)) throw new Error('Invalid tokenizer response');
    return count;
  };
  try { return await read(url); }
  catch (error) {
    if (error?.code === 'PROMPT_SAVE') throw error;
    const latest = await detectTokenizer(p, tokenizers.get(tok.id) === tok);
    const next = latest[field];
    if (next && next !== url) return read(next).catch((retryError) => {
      if (retryError?.code === 'PROMPT_SAVE') throw retryError;
      return null;
    });
    return null;
  }
}

/* Image parts are priced from their real pixel size — one token per 28×28
   patch (the dynamic resolution the Qwen-VL family's template targets), not a
   flat guess: a 1568px screenshot costs ~3.1k tokens, a 96px thumbnail 12, and
   both used to read as 1000. Dimensions are decoded once (Image()) and cached
   by the URL's ends, the same way reqKey samples blobs; primeImageDims() fills
   the cache on the async paths, and estimate() only reads it, falling back to
   IMAGE_TOKENS while a size is unknown (or in Node, where there is no Image). */
const imgDims = new Map();         // imgKey -> {w, h}
const IMG_DIMS_MAX = 4096;
const imgKey = (url) => { const s = String(url || ''); return `${s.length}:${s.slice(0, 80)}|${s.slice(-60)}`; };
const imageTokens = (url) => {
  const d = imgDims.get(imgKey(url));
  if (!d?.w || !d?.h) return IMAGE_TOKENS;
  return Math.min(IMAGE_TOKEN_MAX, Math.max(1, Math.ceil((d.w * d.h) / PX_PER_TOKEN)));
};
function decodeDims(url) {
  return new Promise((resolve) => {
    const done = (w, h) => {
      if (imgDims.size >= IMG_DIMS_MAX) imgDims.delete(imgDims.keys().next().value);
      imgDims.set(imgKey(url), { w, h });
      resolve();
    };
    try {
      const im = new Image();
      im.onload = () => done(im.naturalWidth, im.naturalHeight);
      im.onerror = () => done(0, 0);
      im.src = url;
    } catch { done(0, 0); }
  });
}
export async function primeImageDims(messages) {
  const urls = [];
  for (const m of messages || []) {
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      if (String(part?.image_url?.url || '').startsWith('aiui-media://')) continue;
      if (part?.type === 'image_url' && !imgDims.has(imgKey(part.image_url?.url))) urls.push(part.image_url.url);
    }
  }
  if (!urls.length || typeof Image === 'undefined') return;
  // bounded wait: a stalled decode must not hold a send — it fills the cache
  // anyway whenever it lands, and the next estimate gets it
  await Promise.race([Promise.all(urls.map(decodeDims)), new Promise((r) => setTimeout(r, 4000))]);
}

/* Exact count of one string, deduplicated and cached. */
async function tokenizeText(s, tok, p) {
  if (!s) return 0;
  const key = tok.id + '/' + s;
  const hit = tokCache.get(key);
  if (hit != null) { tokCache.delete(key); tokCache.set(key, hit); return hit; }
  let q = tokPending.get(key);
  if (!q) {
    q = detectTokenizer(p)
      .then((latest) => countWithTokenizer(p, latest, 'textUrl', (url) => fetch(url, {
        method: 'POST', headers: headers(p), body: JSON.stringify(tokBody(s, latest.model)),
      }), textTokenCount))
      .then((n) => { if (Number.isFinite(n)) rememberTok(key, n); return n; })
      .finally(() => tokPending.delete(key));
    tokPending.set(key, q);
  }
  return q;
}

/* Synchronous count for estimate(): exact when the string was ever counted,
   the character guess otherwise. A miss queues a background fill only for the
   provider and model being estimated after its tokenizer has been probed. */
export function textTokens(s, p) {
  if (!s) return 0;
  const id = provTokId(p);
  const key = id + '/' + s;
  const hit = tokCache.get(key);
  if (hit != null) { tokCache.delete(key); tokCache.set(key, hit); return hit; }
  const tok = tokenizers.get(id);
  if (!serverMode() && tok?.textUrl && !tokPending.has(key) && tok.misses.size < 64) {
    tok.misses.add(s);
    if (!tok.missTimer) tok.missTimer = setTimeout(() => flushMisses(tok, p), 40);
  }
  return Math.ceil(s.length / CPT);
}

async function flushMisses(tok, p) {
  tok.missTimer = 0;
  const batch = [...tok.misses];
  tok.misses.clear();
  for (let i = 0; i < batch.length; i += TOK_BATCH) {
    await Promise.all(batch.slice(i, i + TOK_BATCH).map((s) => tokenizeText(s, tok, p)));
  }
}

/* Count every text piece of this request exactly, in bounded bursts, before
   the synchronous estimate runs over it. Skipped when the provider counts
   whole requests (requestTokens) — then the per-string counts are only filled
   lazily, for the strings the synchronous paths actually touch. */
export async function primeTokens(messages, tools, p) {
  await primeImageDims(messages);           // local decode, no network — see primeImageDims
  if (serverMode() || !armedTokenizers.has(provTokId(p))) return;
  const t = await detectTokenizer(p);
  if (!t.textUrl || t.countUrl) return;
  const seen = new Set();
  const want = [];
  const add = (s) => { if (typeof s === 'string' && s && !seen.has(s)) { seen.add(s); want.push(s); } };
  for (const m of messages) {
    if (typeof m.content === 'string') add(m.content);
    else if (Array.isArray(m.content)) for (const part of m.content) if (part?.type === 'text') add(part.text || '');
    add(m.reasoning_content ?? m.reasoning);
    for (const tc of m.tool_calls || []) add((tc.function?.arguments || '') + (tc.function?.name || ''));
  }
  if (tools?.length) add(JSON.stringify(tools));
  for (let i = 0; i < want.length; i += TOK_BATCH) {
    await Promise.all(want.slice(i, i + TOK_BATCH).map((s) => tokenizeText(s, t, p)));
  }
}

/* Cheap rolling hash of the request shape: role, text, reasoning, tool calls,
   media blobs (sampled by ends + length — hashing megabytes of base64 on
   every meter paint would cost more than the count is worth). */
function reqKey(messages, tools, p) {
  let h = 5381;
  const mix = (s) => { for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; };
  const blob = (s) => { const t = String(s || ''); mix(`${t.length}:${t.slice(0, 96)}|${t.slice(-96)}`); };
  for (const m of messages) {
    mix(`\u0002${m.role || ''}`);
    const c = m.content;
    if (c == null) mix('\u0003');
    else if (typeof c === 'string') mix(c);
    else if (Array.isArray(c)) for (const part of c) {
      if (part?.type === 'text') mix(`\u0004${part.text || ''}`);
      else if (part?.type === 'image_url') { mix('\u0005'); blob(part.image_url?.url); }
      else if (part?.type === 'input_audio') { mix('\u0006'); blob(part.input_audio?.data); }
      else if (part?.type === 'file') { mix('\u0007'); blob(part.file?.file_data); }
      else if (part?.type === 'video_url') { mix('\u000d'); blob(part.video_url?.url); }
      else mix('\u0008');
    }
    else mix(JSON.stringify(c) || '');
    const r = m.reasoning_content ?? m.reasoning;
    if (typeof r === 'string' && r) mix(`\u0009${r}`);
    for (const tc of m.tool_calls || []) mix(`\u000a${tc.function?.name || ''}\u000b${tc.function?.arguments || ''}`);
  }
  if (tools?.length) mix(`\u000c${JSON.stringify(tools)}`);
  return `${provTokId(p)}/${modelImageLimit(p)}/${h.toString(36)}`;
}

/* The exact cost of the whole outgoing request, straight from the provider:
   chat template, tool schemas and image tiles included. Cached by request
   shape, so repeated meter paints and re-measures are free. Null when this
   provider cannot count whole requests (or the call failed) — callers fall
   back to the per-text/character estimate. */
export async function requestTokens(messages, tools, p) {
  if (!armedTokenizers.has(provTokId(p)) || (serverMode() && !storedPromptOf(messages))) return null;
  const t = await detectTokenizer(p);
  if (!t.countUrl) return null;
  const revision = storedPromptOf(messages)?.revision();
  const key = reqKey(messages, tools, p) + (revision ? "/" + revision : "");
  const hit = reqCache.get(key);
  if (hit != null) { reqCache.delete(key); reqCache.set(key, hit); return hit; }
  let q = reqPending.get(key);
  if (!q) {
    q = (async () => {
      const body = { messages, tools: tools?.length ? tools : undefined };
      if (t.model) body.model = t.model;
      const n = await countWithTokenizer(p, t, 'countUrl', (url) => (
        providerFetch(url, body, { headers: headers(p), provider: p })
      ), wholeTokenCount);
      if (n === null) return null;
      if (reqCache.size >= REQ_CACHE_MAX) reqCache.delete(reqCache.keys().next().value);
      reqCache.set(key, n);
      return n;
    })().finally(() => reqPending.delete(key));
    reqPending.set(key, q);
  }
  return q;
}

export const reqCacheOf = () => reqCache;
export { reqKey };

/* ------------------------------- estimating -------------------------------
   Synchronous by design (strip passes and compact fit-finding call it in
   loops). Every text piece is exact once the tokenizer has counted it; the
   framing constants below stay as the estimated part. */
export function estimate(messages, tools, p) {
  return estimatePrompt(messages, tools, (text) => textTokens(text, p), imageTokens);
}

/* ------------------------------ calibration ------------------------------
   For providers that cannot count tokens themselves (no tokenizer endpoint —
   see above), estimate() stays a characters-per-token guess, but every
   completion reports the real prompt cost (usage.prompt_tokens). Each round
   feeds the ratio actual/estimated into an EMA that estimate() then applies,
   so the meter and the compaction thresholds track the server's own count.
   Without it the estimate drifts low (chat-template framing, server-side tool
   definitions, mmproj image cost) and the run dies on a window the UI said
   was fine. */
const calibrations = new Map();
const SCALE_MIN = 0.5, SCALE_MAX = 3, SCALE_EMA = 0.35;
/* Server-anchored baseline: after each completion we know the exact prompt cost
   the server processed. Instead of estimating the whole request from scratch,
   we anchor to that number and only estimate the delta (new messages since).
   Both baselines are RAW (unscaled) so the delta isn't distorted by scale
   changes between rounds. */
export function calibrate(rawEstimate, actual, chatId = '') {
  const est = Number(rawEstimate), act = Number(actual);
  const ratio = Number.isFinite(est) && est > 0 && Number.isFinite(act) && act > 0 ? act / est : 0;
  const scale = scaleFactor(chatId);
  const next = ratio > 0 ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, scale + SCALE_EMA * (ratio - scale))) : scale;
  if (Number.isFinite(act) && act > 0) {
    calibrations.set(chatId, { actual: act, estimate: Number.isFinite(est) && est > 0 ? est : 0, scale: next });
  }
  return next;
}
export const scaleFactor = (chatId = '') => calibrations.get(chatId)?.scale || 1;
/* Apply the calibrated scale to a raw estimate. */
export function scaledEstimate(raw, chatId) {
  return Math.ceil(raw * scaleFactor(chatId));
}
/* Use the server's own count as the baseline; only the delta since the last
   completion is estimated. A request far below its chat's anchor (after a
   rewind or compact) uses the scaled estimate until the next completion. */
export function anchoredEstimate(raw, chatId = '') {
  const base = calibrations.get(chatId);
  if (base?.estimate > 0 && raw >= base.estimate * 0.5) {
    return Math.max(0, base.actual + scaledEstimate(raw - base.estimate, chatId));
  }
  return scaledEstimate(raw, chatId);
}
