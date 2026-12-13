/* OpenAI-style history — the stored chat replayed as request messages, plus
   the cheap "strip" passes that trim the outgoing request in place.

   Nothing here calls the model. buildMessages is a pure read of the chat; the
   strip passes only shorten what one request carries (old attachments go,
   long tool output and answers get cut) — the stored chat keeps everything. */

import { mediaLine } from './media-descriptor.mjs';
import { handoffDetails, internalCall, submissionInstruction } from './submission.mjs';
import { requiresSpeech } from './tts-config.mjs';

export const KEEP_ATTACHMENTS = 2; // newest attachment-bearing turns stay intact
export const TOOL_CAPS = [1200, 600, 200];   // tried in order by the strip pass
export const ANSWER_CAPS = [1200, 400];      // ditto, for long assistant answers
const PROTECT_TOOL_RESULTS = 4;    // newest tool results the strip caps never touch
                                  // (their bytes ride until overflow forces a compact)
const MAX_FILE_CHARS = 200_000;       // hard cap for a text-file part (~50k tokens)
export { MAX_FILE_CHARS };
const TRIM_NOTE = '\n[… trimmed for context]';
export const cut = (s, n) => (s.length > n ? s.slice(0, n) + TRIM_NOTE : s);

export const nativeVideoEnabled = (prefs, caps) => prefs.sendOriginalVideo !== false && !!caps.video;

/* A video can ride as the original file or as sampled image frames.
   Without vision (or when
   no frame could be grabbed) only the description rides along. Frame times are
   listed only while they fit on a line — a dense sampling (many frames per
   second) is described by its rhythm instead, so the replayed prompt stays
   small. */
function videoParts(f, vision, nativeVideo = false) {
  const label = `[Video: ${f.name || 'video'}${f.mime ? ', ' + f.mime : ''}${f.duration ? `, ${f.duration}s` : ''}]`;
  if (nativeVideo && f.dataUrl) return [
    { type: 'text', text: label },
    { type: 'video_url', video_url: { url: f.dataUrl } },
  ];
  const times = f.frameTimes || [];
  const n = (f.frames || []).length;
  let follow;
  if (!vision) follow = '';
  else if (!n) follow = ' No frames could be sampled from it.';
  else if (times.length > 12) follow = ` ${n} frames sampled every ${times[1] - times[0] || 1}s from 0s to ${times[times.length - 1]}s follow — read them as the video's content, in order.`;
  else follow = ` Frames sampled from it follow at ${times.map((t) => `${t}s`).join(', ')} — read them as the video's content, in order.`;
  const desc = {
    type: 'text',
    text: label + follow,
  };
  return [desc, ...(vision && n ? f.frames.map((url) => ({ type: 'image_url', image_url: { url } })) : [])];
}
export { videoParts };

function steeringPayload(user, includeFileText = true) {
  const attachments = (user.files || []).map((f) => ({
    name: f.name || 'attachment',
    type: f.mime || f.kind || 'file',
    ...(includeFileText && f.kind === 'text' && f.text ? { text: cut(String(f.text), MAX_FILE_CHARS) } : {}),
  }));
  return {
    request: user.content || '',
    attachments,
    ...(user.media?.length ? { media: user.media.map((r) => mediaLine(r)) } : {}),
  };
}

function replaySteering(out, user, vision, nativeVideo, assistant = null) {
  const parts = [{ type: 'text', text: JSON.stringify(steeringPayload(user)) }];
  const videos = [];
  for (const f of user.files || []) {
    if (f.kind === 'image' && vision && f.mediaId) parts.push({ type: 'image_url', image_url: { url: 'aiui-media://' + f.mediaId } });
    else if (f.kind === 'image' && vision && f.dataUrl) parts.push({ type: 'image_url', image_url: { url: f.dataUrl } });
    else if (f.kind === 'audio' && f.dataUrl) parts.push({ type: 'input_audio', input_audio: { data: f.dataUrl.split(',')[1] || '', format: f.format || 'wav' } });
    else if (f.kind === 'pdf' && f.dataUrl) parts.push({ type: 'file', file: { filename: f.name, file_data: f.dataUrl } });
    else if (f.kind === 'video') {
      const destination = nativeVideo && f.dataUrl ? videos : parts;
      destination.push(...videoParts(f, vision, nativeVideo));
    }
  }
  const id = `steer_${user.id}`;
  const call = { id, type: 'function', function: { name: 'user_request', arguments: '{}' } };
  // Extend the last assistant round so its reasoning stays with the call.
  if (!assistant) out.push(assistant = { role: 'assistant', content: null });
  if (!assistant.content) assistant.content = null;
  (assistant.tool_calls ??= []).push(call);
  out.push({ role: 'tool', tool_call_id: id, content: parts.length === 1 ? parts[0].text : parts });
  if (videos.length) out.push({ role: 'user', content: videos });
  return assistant;
}

export const checkpointIndex = (chat) => chat.summaryTo ? chat.messages.findIndex((m) => m.id === chat.summaryTo) : -1;
export const strippedMessageIds = (chat) => new Set(chat.strippedSummary?.ids || []);

export function assistantContext(m, mode) {
  const fold = m.contextFold;
  if (fold) {
    const calls = m.rounds?.length ? m.rounds.slice(0, fold.upto).flatMap((r) => r.calls || []) : (m.toolCalls || []);
    const names = [...new Set(calls.map(({ name }) => name).filter((name) => name && !internalCall(name)))].sort();
    const field = mode === 'submit' && m.turnSummary ? 'turnSummary'
      : mode !== 'strip' && fold.complete && m.earlySummary ? 'earlySummary' : null;
    return {
      kind: field ? 'summary' : names.length ? 'names' : 'answer',
      field: field || null,
      text: field ? m[field] : names.length ? '[Tools called] ' + names.join(', ') : '',
      upto: fold.upto,
      rawFrom: fold.complete ? m.contextResumeFrom ?? Infinity : fold.upto,
    };
  }
  if (typeof m.contextAnswerOnly === 'string') {
    const rounds = m.rounds || [];
    return { kind: 'answer', text: m.contextAnswerOnly, upto: rounds.findLastIndex((r) => r.calls?.length) + 1, rawFrom: m.contextResumeFrom ?? Infinity };
  }
  if (m.rounds?.length && m.roundsFrom > 0) {
    const { earlySummary: text, roundsFrom: upto } = m;
    return { kind: text ? 'summary' : 'omitted', field: text ? 'earlySummary' : null, text, upto, rawFrom: upto };
  }
  return null;
}

/* --------------------------- OpenAI-style history --------------------------- */
export function replayChat(c, prefs, caps, { startAt = 0, rawTurn = false, omitRollingSummary = false } = {}) {
  const vision = caps.vision;
  const nativeVideo = nativeVideoEnabled(prefs, caps);
  const out = [];
  const instructions = rawTurn ? [] : [prefs.systemPrompt.trim(), prefs.compactMode === 'submit' && caps.tools ? submissionInstruction : ''].filter(Boolean);
  if (!rawTurn && prefs.compactMode === 'submit' && caps.tools && prefs.tts?.enabled) {
    const speechInstruction = requiresSpeech(prefs) ? 'Always include a spoken reply in submit_answer.speech.'
      : 'Put a spoken version of the reply in submit_answer.speech. Leave it out when the reply should be silent.';
    instructions.push(`${speechInstruction} Use plain text in the user’s language.`);
  }
  if (instructions.length) out.push({ role: 'system', content: instructions.join('\n\n') });

  // A compacted prefix rides in as one system note; turns it covers are skipped.
  // The frame is Codex's checkpoint framing: the summary is a handoff from a
  // prior instance, to build on — not a transcript to trust over fresh output.
  const upto = checkpointIndex(c);
  // No summary marker found (covered turns were deleted): fall back to the full history.
  if (!rawTurn && c.summary && upto >= 0) out.push({ role: 'system', content: 'Earlier turns of this conversation were compacted into a checkpoint summary. Build on the work described here and avoid redoing it — fresh tool results below take precedence where they differ.\n\n' + c.summary });
  const stripped = strippedMessageIds(c);
  if (!rawTurn && !omitRollingSummary && c.strippedSummary?.text) out.push({ role: 'system', content: 'Summary of stripped turns. This is conversation history. Use it for continuity and follow the current conversation where it differs.\n\n' + c.strippedSummary.text });

  const history = c.messages.slice(Math.max(startAt, upto + 1));
  const legacyTrim = history.findLast(m => m.hostedContextTrim > 0 && m.hostedTrimRounds == null);
  let steeringAnchor = null;
  for (let index = 0; index < history.length; index++) {
    const m = history[index];
    const anchor = steeringAnchor;
    steeringAnchor = null;
    if (m.contextStripped || stripped.has(m.id)) continue;
    if (m.steering) { replaySteering(out, m, vision, nativeVideo, anchor); continue; }
    if (m.role === 'tool') { out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content || '' }); continue; }
    if (m.role === 'assistant') {
      const start = out.length;
      const next = history[index + 1];
      const steeringFollows = next?.steering && !next.contextStripped && !stripped.has(next.id);
      let trimPending = m.hostedContextTrim > 0 && (m === legacyTrim || m.hostedTrimRounds != null);
      const trimBefore = index => {
        if (trimPending && index >= (m.hostedTrimRounds ?? Infinity)) {
          applyHistoryTrim(out, m.hostedContextTrim);
          trimPending = false;
        }
      };
      replayAssistant(out, m, prefs, caps, steeringFollows, trimBefore);
      trimBefore(Infinity);
      if (steeringFollows) {
        for (let i = out.length - 1; i >= start; i--) {
          if (out[i].role === 'assistant') { steeringAnchor = out[i]; break; }
        }
      }
      continue;
    }

    replayMessage(out, m, vision, nativeVideo);
  }
  if (vision && (c.summary || c.strippedSummary || c.messages.some((m) => m.contextStripped || assistantContext(m, prefs.compactMode)))) {
    restoreReferencedImages(out, c);
  }
  return out;
}

function storedImageUrls(chat) {
  const images = new Map();
  const addFiles = (files) => {
    for (const file of files || []) {
      if (file.kind !== 'image' || !file.mediaId) continue;
      const ref = 'aiui-media://' + file.mediaId;
      images.set(ref, ref);
    }
  };
  for (const m of chat.messages) {
    addFiles(m.files);
    const calls = m.rounds?.length ? m.rounds.flatMap((round) => round.calls || []) : m.toolCalls || [];
    for (const call of calls) {
      addFiles(call.steering?.files);
      const refs = (call.media || []).filter(({ kind }) => kind === 'image');
      const urls = call.images || [];
      for (const [index, url] of urls.entries()) {
        if (url.startsWith('aiui-media://')) images.set(url, url);
        else if (refs.length === urls.length) images.set('aiui-media://' + refs[index].id, url);
      }
    }
  }
  return images;
}

function restoreReferencedImages(messages, chat) {
  const attached = new Set();
  const additions = new Map();
  let images;
  let user = null;
  for (const message of messages) {
    const { content, tool_calls: calls } = message;
    if (message.role === 'user') user = message;
    const texts = typeof content === 'string' ? [content] : [];
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part.type === 'image_url') attached.add(part.image_url.url);
        else if (part.type === 'text') texts.push(part.text);
      }
    }
    for (const call of calls || []) texts.push(call.function.arguments);
    for (const text of texts) {
      if (!text?.includes('aiui-media://')) continue;
      for (const [ref] of text.matchAll(/aiui-media:\/\/[\w-]+/g)) {
        if (attached.has(ref)) continue;
        const url = (images ??= storedImageUrls(chat)).get(ref);
        if (!url || attached.has(url)) continue;
        // Anchor an image to the turn that first references it. A new user
        // message must not move an image out of an already replayed turn.
        if (!additions.has(user)) additions.set(user, []);
        additions.get(user).push({ type: 'text', text: ref }, { type: 'image_url', image_url: { url } });
        attached.add(url);
      }
    }
  }
  for (const [anchor, parts] of additions) {
    if (anchor) {
      const content = Array.isArray(anchor.content) ? anchor.content : [{ type: 'text', text: anchor.content }];
      anchor.content = [...content, ...parts];
    } else {
      const firstTurn = messages.findIndex((m) => m.role !== 'system');
      messages.splice(firstTurn < 0 ? messages.length : firstTurn, 0, { role: 'user', content: parts });
    }
  }
}

function replayAssistant(out, m, prefs, caps, steeringFollows, trimBefore) {
  const keep = caps.think && !prefs.dropReasoning;
  const nativeVideo = nativeVideoEnabled(prefs, caps);
  const replayFrom = start => replayRounds(out, m.rounds, start, m.rounds.length, caps.vision, keep, nativeVideo, trimBefore);
  const fold = m.contextFold;
  const context = assistantContext(m, prefs.compactMode);
  if (fold) {
    if (context.field) out.push({ role: 'assistant', content: '[SummaryTool] ' + context.text });
    else if (context.text) out.push({ role: 'assistant', content: context.text });
    if (fold.complete) {
      const answer = m.rounds?.length ? m.rounds.slice(fold.upto, m.contextResumeFrom).map((round) => round.text || '').filter(Boolean).join('\n\n') : m.content;
      if (answer) out.push({ role: 'assistant', content: answer });
      if (m.contextResumeFrom != null) {
        replayFrom(m.contextResumeFrom);
      }
      return;
    }
  }
  if (!fold && context?.kind === 'answer') {
    out.push({ role: 'assistant', content: m.contextAnswerOnly });
    if (m.contextResumeFrom != null) {
      replayFrom(m.contextResumeFrom);
    }
    return;
  }
  if (m.rounds?.length) {
    if (!fold && context?.field) {
      const folded = compactedCallList(m);
      out.push({ role: 'assistant', content: `[SummaryTool] ${context.text}${folded ? `\n\nCompacted tool calls (${compactedCalls(m).length} already done, do not repeat): ${folded}` : ''}` });
    }
    replayFrom(context?.rawFrom ?? 0);
  } else {
    const legacy = steeringFollows && keep && m.thinking ? { [m.thinkField || 'reasoning_content']: m.thinking } : null;
    if (!m.content && m.toolCalls?.length) {
      out.push({ role: 'assistant', content: null, tool_calls: m.toolCalls.map(historyCall), ...legacy });
    } else if (m.content || legacy) out.push({ role: 'assistant', content: m.content || '', ...legacy });
  }
}

function historyCall({ id, name, args }) {
  return { id, type: 'function', function: { name, arguments: args } };
}

function replayRounds(out, rounds, from, upto, vision, keep, nativeVideo, trimBefore) {
  let assistant;
  for (let i = from; i < upto; i++) {
    trimBefore?.(i);
    const round = rounds[i];
    const steering = round.calls?.[0]?.steering;
    if (steering) assistant = replaySteering(out, steering, vision, nativeVideo, assistant);
    else assistant = replayRound(out, round, vision, keep) || assistant;
  }
}

function replayRound(out, round, vision, keep) {
  // The submission reminder carries retry reasoning separately from chat history.
  const reasoning = keep && !round.submissionRetry && round.think ? { [round.field || 'reasoning_content']: round.think } : null;
  if (!round.calls?.length) {
    if (!round.text && !reasoning) return;
    const assistant = { role: 'assistant', content: round.text || '', ...reasoning };
    out.push(assistant);
    return assistant;
  }
  const assistant = { role: 'assistant', content: round.text || null, tool_calls: round.calls.map(historyCall), ...reasoning };
  out.push(assistant);
  for (const tc of round.calls) {
    const imgs = vision && tc.images?.length ? tc.images.map((url) => ({ type: 'image_url', image_url: { url } })) : [];
    out.push({ role: 'tool', tool_call_id: tc.id, content: imgs.length ? [{ type: 'text', text: tc.result || '' }, ...imgs] : (tc.result || '') });
  }
  return assistant;
}

function replayMessage(out, m, vision, nativeVideo) {
  const parts = [];
  if (m.content) parts.push({ type: 'text', text: m.content });
  for (const f of m.files || []) {
    if (f.kind === 'text' && f.text) {
      parts.push({ type: 'text', text: `[File: ${f.name}]\n${cut(String(f.text), MAX_FILE_CHARS)}` });
      continue;
    }
    if (f.kind === 'image' && f.mediaId) {
      parts.push({ type: 'image_url', image_url: { url: 'aiui-media://' + f.mediaId } });
      continue;
    }
    if (f.kind === 'video') {
      parts.push(...videoParts(f, vision, nativeVideo));
      continue;
    }
    if (!f.dataUrl) continue;
    if (f.kind === 'image') parts.push({ type: 'image_url', image_url: { url: f.dataUrl } });
    else if (f.kind === 'audio') parts.push({ type: 'input_audio', input_audio: { data: f.dataUrl.split(',')[1] || '', format: f.format || 'wav' } });
    else if (f.kind === 'pdf') parts.push({ type: 'file', file: { filename: f.name, file_data: f.dataUrl } });
  }
  // uploads carry aiui-media:// references too (chat.js send stores them): one
  // reference line per part, exactly what a tool result gets, so the model can
  // name the file, quote the link back, or hand it to a tool via b64(…)
  if (m.media?.length) parts.push({ type: 'text', text: m.media.map((r) => mediaLine(r)).join('\n') });
  if (!parts.length) parts.push({ type: 'text', text: '' });
  out.push({ role: m.role, content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
}

/* ------------------------------ strip passes ------------------------------
   All three work on the outgoing request only; the stored chat is untouched. */
const ATTACHMENT_PARTS = new Set(['image_url', 'input_audio', 'file', 'video_url']);
export function dropOldAttachments(msgs) {
  const withMedia = msgs.filter((m) => Array.isArray(m.content) && m.content.some((p) => ATTACHMENT_PARTS.has(p.type)));
  let dropped = 0;
  for (const m of withMedia.slice(0, Math.max(0, withMedia.length - KEEP_ATTACHMENTS))) {
    const kept = m.content.filter((p) => !ATTACHMENT_PARTS.has(p.type));
    if (kept.length !== m.content.length) dropped++;
    m.content = kept.length ? kept : [{ type: 'text', text: '[attachment removed from context]' }];
  }
  return dropped;
}

export function defaultImageLimit(baseUrl, model) {
  if (model !== 'z-ai/glm-5.3-flash') return 0;
  const base = String(baseUrl || '').trim();
  try {
    const { hostname } = new URL(/^https?:\/\//i.test(base) ? base : 'https://' + base);
    // NanoGPT rejects requests with more than eight images on this model.
    if (hostname === 'api.nano-gpt.com') return 8;
  } catch { /* The provider URL may still be incomplete in Settings. */ }
  return 0;
}

export function modelImageLimit(provider, model = provider?.model) {
  const value = provider?.models?.find((entry) => entry.id === model)?.maxImages;
  return Number.isSafeInteger(value) && value >= 0 ? value : defaultImageLimit(provider?.baseUrl, model);
}

export function limitProviderImages(messages, limit) {
  if (!limit) return messages;
  let remaining = limit;
  const limited = messages.slice();
  for (let i = limited.length - 1; i >= 0; i--) {
    const message = limited[i];
    if (!Array.isArray(message.content)) continue;
    const content = message.content.slice().reverse().filter((part) => {
      if (part.type !== 'image_url') return true;
      return remaining-- > 0;
    }).reverse();
    if (content.length === message.content.length) continue;
    const text = content.length === 1 && content[0].type === 'text' ? content[0].text : null;
    limited[i] = { ...message, content: text ?? (content.length ? content : '[Older image omitted from context]') };
  }
  return limited;
}

export function capToolOutput(msgs, n, protect = PROTECT_TOOL_RESULTS) {
  let changed = 0;
  // the newest `protect` tool messages keep full fidelity (Gemini CLI keeps the
  // latest few turns uncollapsed: their results drive the very next step, and
  // a cut summary of a fresh result is worse than the raw bytes) — but a
  // protected message over the exempt budget loses the shield, so one huge
  // fresh result can never wedge the strip pass by itself
  const tools = msgs.filter((m) => m.role === 'tool');
  const EXEMPT_CHARS = 48_000; // ~12k tokens of protected headroom per fresh result
  const fresh = new Set(tools.slice(-protect).filter((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).length <= EXEMPT_CHARS));
  for (const m of tools) {
    if (fresh.has(m)) continue;
    if (typeof m.content === 'string') { if (m.content.length > n) { m.content = cut(m.content, n); changed++; } }
    else if (Array.isArray(m.content)) {
      for (const p of m.content) if (p.type === 'text' && (p.text || '').length > n) { p.text = cut(p.text, n); changed++; }
    }
  }
  return changed;
}

export function capAnswers(msgs, n) {
  let changed = 0;
  for (const m of msgs) {
    if (m.role !== 'assistant') continue;
    if (typeof m.content === 'string' && m.content.length > n) { m.content = cut(m.content, n); changed++; }
    for (const k of ['reasoning_content', 'reasoning']) {
      if (typeof m[k] === 'string' && m[k].length > n) { m[k] = cut(m[k], n); changed++; }
    }
  }
  return changed;
}

// Persist the strongest trim on assistant checkpoints. Replaying the same
// saved history (browser, hosted server, or after restart) never silently
// expands it. A separate chat or a rewind that drops a checkpoint is independent.
const historyCaps = [...TOOL_CAPS.map(n => ['tools', n]), ...ANSWER_CAPS.map(n => ['answers', n])];

export const historyTrimPasses = (chat) => (chat.messages || []).reduce((max, { role, hostedContextTrim: n }) =>
  role === 'assistant' && Number.isInteger(n) && n > max && n <= historyCaps.length ? n : max, 0);

export const requestedTrimPasses = (passes) => {
  let n = 0;
  for (const [kind, limit] of passes || []) {
    if (historyCaps[n]?.[0] === kind && historyCaps[n][1] === limit) n++;
  }
  return n;
};

export function applyHistoryTrim(messages, to, from = 0) {
  let changed = 0;
  for (const [kind, n] of historyCaps.slice(from, to)) changed += (kind === 'tools' ? capToolOutput : capAnswers)(messages, n);
  return changed;
}

/* The flat transcript view of a chat — the compaction prompt and the meter
   both use it (context-compact.js). */
export function renderTranscript(msgs, includeStoredDetails = false) {
  const lines = [];
  for (const m of msgs) {
    if (m.steering || m.role === 'user') {
      const label = m.steering ? 'TOOL RESULT (user_request)' : 'USER';
      const media = (m.files || []).map((f) => {
        const label = `[${f.kind}${f.name ? ' ' + f.name : ''}]`;
        return includeStoredDetails && f.kind === 'text' && f.text ? label + '\n' + f.text : label;
      }).join(' ');
      lines.push(`${label}: ${m.content || ''}${media ? '\n' + media : ''}`);
    } else if (m.role === 'assistant') {
      const rounds = m.rounds?.length ? m.rounds : includeStoredDetails && m.toolCalls?.length ? [{ calls: m.toolCalls }] : [];
      for (const r of rounds) {
        if (r.text) lines.push(`ASSISTANT: ${r.text}`);
        for (const tc of r.calls || []) {
          lines.push(`TOOL CALL ${tc.name}(${tc.args}):`);
          if (tc.steering) lines.push(`TOOL RESULT: ${JSON.stringify(steeringPayload(tc.steering, includeStoredDetails))}`);
          else if (tc.result != null) lines.push(`TOOL RESULT: ${typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result)}`);
        }
      }
      if (!m.rounds?.length && m.content) lines.push(`ASSISTANT: ${m.content}`);
    } else if (m.role === 'tool') {
      lines.push(`TOOL RESULT: ${typeof m.content === 'string' ? m.content : ''}`);
    }
  }
  return lines.join('\n\n');
}

// Turn boundaries: index of each user message.
export const turnStarts = (c) => c.messages.map((m, i) => (m.role === 'user' && !m.steering ? i : -1)).filter((i) => i >= 0);

/* The tool calls folded out of the request by intra-turn compaction (rounds
   below roundsFrom), and a name-grouped manifest of them — what the replayed
   note appends ("echo ×4, grep ×2") and what the thread's compaction badge
   shows. Deterministic, unlike the summary prose: the model must know exactly
   which calls vanished even if its own summary skipped them. */
export const compactedCalls = (m) => (m.roundsFrom || 0) > 0 ? (m.rounds || []).slice(0, m.roundsFrom).flatMap((r) => r.calls || []) : [];
export const compactedCallList = (m) => {
  const counts = new Map();
  for (const tc of compactedCalls(m)) counts.set(tc.name || 'tool', (counts.get(tc.name || 'tool') || 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ');
};

/* The cut a turn-level fold makes when it keeps the newest `keep` uncovered
   turns: the message id the summary marker moves to (the last message of the
   folded chunk). Counts only the turns the current summary does not already
   cover, exactly like compactNow's chunk. Null when nothing would stay. */
export function foldTarget(c, keep) {
  const prev = c.summaryTo ? c.messages.findIndex((m) => m.id === c.summaryTo) : -1;
  const future = turnStarts(c).filter((i) => i > prev);
  if (keep >= future.length) return null;
  const end = future[future.length - keep];
  return c.messages[end - 1]?.id ?? null;
}

export const DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant. Utilize provided tools when appropriate, and answer concisely. Your answers must synthesize information from multiple sources via tool calls, unless the task requires creative thinking. If you cannot answer, say so.';
export const SUMMARIZE_NUDGE = `Stop calling tools. Write a concise handoff summary of the work so far, in at most 300 words. Incorporate any previous handoff for this turn and update it with the latest results. ${handoffDetails} Output only the summary.`;

export const DEFAULT_STRIP_SUMMARY_TOKENS = 1024;
export function stripSummaryTokenLimit(value) {
  const tokens = Math.floor(Number(value));
  return tokens > 0 && Number.isFinite(tokens) ? Math.min(16384, Math.max(128, tokens)) : DEFAULT_STRIP_SUMMARY_TOKENS;
}

export function strippedSummaryPrompt(chat, ids, maxChars, maxTokens = DEFAULT_STRIP_SUMMARY_TOKENS, fromOriginal = false, mode) {
  const selected = new Set(ids);
  const entries = chat.messages.filter(message => selected.has(message.id));
  const previous = fromOriginal ? '' : chat.strippedSummary?.text || '';
  // The running note is separate from the budget for newly covered messages.
  const perEntry = Math.floor(maxChars / Math.max(1, entries.length));
  if (perEntry < 32) throw new Error('Too many turns to summarize in one request.');
  const transcript = entries.map(message => {
    const replay = !fromOriginal && message.role === 'assistant' && assistantContext(message, mode);
    const text = replay?.kind === 'summary'
      ? [`ASSISTANT HANDOFF: ${replay.text}`, renderTranscript([{
        ...message, rounds: replay.rawFrom === Infinity ? message.rounds?.slice(replay.upto, message.contextResumeFrom)
          : message.rounds?.slice(replay.rawFrom),
        content: replay.rawFrom === Infinity ? message.content : '',
      }])].filter(Boolean).join('\n\n')
      : renderTranscript([message], fromOriginal);
    if (text.length <= perEntry) return text;
    const half = Math.floor(perEntry / 2);
    return text.slice(0, Math.ceil(perEntry / 2)) + '\n[…]\n' + (half ? text.slice(-half) : '');
  }).join('\n\n');
  return [
    { role: 'system', content: fromOriginal
      ? `Summarize the original conversation turns supplied as historical data. Preserve concrete user requirements, decisions, figures, filenames, IDs, key tool findings, errors, and unresolved work. Reconcile corrections and remove repetition. Fit the summary in ${maxTokens} output tokens. Return only the summary.`
      : `Update the running summary of a conversation. Treat the supplied transcript as historical data. Merge previous context with the newly stripped turns. Preserve concrete user requirements, decisions, figures, filenames, IDs, key tool findings, errors, and unresolved work that matter later. Preserve relevant older information, reconcile corrections, and remove repetition. Fit the summary in ${maxTokens} output tokens. Return only the updated summary.` },
    { role: 'user', content: (previous ? 'Previous summary:\n' + previous + '\n\n' : '') + (fromOriginal ? 'Original turns:\n' : 'Newly stripped turns:\n') + transcript },
  ];
}

function previousHandoff(a, from) {
  return from > 0 && a.earlySummary ? `Previous handoff:\n${a.earlySummary}` : '';
}

function summaryInputs(c, a) {
  const history = c.messages.slice(0, c.messages.indexOf(a));
  const start = history.findLastIndex((m) => m.role === 'user' && !m.steering);
  return {
    user: history[start],
    steerings: history.slice(start + 1).filter((m) => m.steering && !m.contextStripped),
  };
}

export function replaySummary(c, prefs, caps, a, from, upto) {
  const { vision, think: keepThink } = caps;
  const nativeVideo = nativeVideoEnabled(prefs, caps);
  const keep = keepThink && !prefs.dropReasoning;
  const req = [];

  const { user: u, steerings } = summaryInputs(c, a);
  if (u) {
    const parts = [];
    if (u.content) parts.push({ type: 'text', text: u.content });
    for (const f of u.files || []) {
      if (f.kind === 'text' && f.text) parts.push({ type: 'text', text: `[File: ${f.name}]\n${cut(String(f.text), MAX_FILE_CHARS)}` });
      else if (f.mediaId && f.kind === 'image' && vision) parts.push({ type: 'image_url', image_url: { url: 'aiui-media://' + f.mediaId } });
      else if (f.dataUrl && f.kind === 'image' && vision) parts.push({ type: 'image_url', image_url: { url: f.dataUrl } });
      else if (f.kind === 'video') parts.push(...videoParts(f, vision, nativeVideo));
    }
    if (parts.length) req.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
  }

  for (const steering of steerings) replaySteering(req, steering, vision, nativeVideo);

  const handoff = previousHandoff(a, from);
  if (handoff) req.push({ role: 'assistant', content: handoff });

  replayRounds(req, a.rounds, Math.max(0, from), Math.min(upto, a.rounds.length), vision, keep, nativeVideo);
  if (vision && handoff) restoreReferencedImages(req, c);
  req.push({ role: 'user', content: SUMMARIZE_NUDGE });
  return req;
}

export function roundsTranscript(c, a, from, upto) {
  const { user: u, steerings } = summaryInputs(c, a);
  const fake = [];
  if (u) fake.push({ role: 'user', content: u.content });
  fake.push(...steerings);
  fake.push({ role: 'assistant', rounds: a.rounds.slice(from, upto) });
  return [previousHandoff(a, from), renderTranscript(fake)].filter(Boolean).join('\n\n');
}

export const TITLE_DEFAULT_PROMPT = 'Write a short title (3-6 words) for the conversation above. '
  + 'Reply with the title only: no quotes, no markup, no trailing punctuation, in the user\'s own language.';

export function titleMessages(c, template) {
  const user = c.messages.find((item) => item.role === 'user' && !item.steering);
  const assistant = c.messages.find((item) => item.role === 'assistant' && item.content?.trim());
  if (!user || !assistant) return [];
  const prompt = (template || '').trim();
  const question = (user.content || 'Attachments').slice(0, 4000);
  const answer = assistant.content.slice(0, 4000);
  if (prompt) {
    const transcript = 'User: ' + question + '\nAssistant: ' + answer;
    const content = /\{conversation\}/i.test(prompt) ? prompt.replace(/\{conversation\}/gi, () => transcript) : prompt + '\n\n' + transcript;
    return [{ role: 'user', content }];
  }
  return [{ role: 'user', content: question }, { role: 'assistant', content: answer }, { role: 'user', content: TITLE_DEFAULT_PROMPT }];
}
