import { TITLE_DEFAULT_PROMPT, titleMessages } from './prompt-data.mjs';
import { agentPrefs, toolRoundLimit } from './agents.mjs';
import { useStoredPrompt } from './prompt-source.js';
//* Sending: request building, streaming, the tool loop. */
import { capsOf, chat, chats, getPending, isRemoteRunning, remoteServerRunId, prov, reasoningOf, releaseRequestPrefs, requestPrefs, running, saveChats, serverManagedRun, finishServerTurn, setBusy, setPending, settings, snapshotRequestPrefs, startChat } from './state.js';
import { samplingOptions } from './sampling.js';
import { activeTools, attachCanvasShot, callTool, waitForMcp } from './mcp.js';
import { renderAttachments, sampleDeferredVideoFrames } from './attachments.js';
import { openSettings } from './settings.js';
import { $, chime, dismiss, notify, toast, uid } from './util.js';
import { doCompact, mountMessage, releaseLiveMount, renderChatList, renderHints, renderThread, roundsCapNote, roundsContinuePrompt, setStickToBottom, showToolError, toolApprovalPrompt } from './render.js';
import { canvasLive, canvasLiveDone, canvasRewind, canvasSnapshot, loadCanvas } from './canvas.js';
import { autoGrow } from './main.js';
import { mediaPutAll, mediaRef } from './media.js';
import { providerFetch } from './provider-delta.js';
import { flushServerChats, hasToolApproval, refreshAgentSettings, saveToolApproval } from './state.js';
import { api, serverMode } from './server-api.js';
import { requiresSpeech, speechForSubmission } from './tts-config.mjs';
import { messageSpeech, playSpeech } from './tts.js';
import { allowSubmission, internalCall, internalPrefix, readSubmission, submissionReminder, submissionToolFor } from './submission.mjs';
import { askOnce, calibrate, contextFor, ctxStats, isOverflow, prefetchChat, resetContextStats } from './context.js';
import { compactionInFlight } from './context-compact.js';
import { retainCompactionAfterRoundCut, setTurnSummary } from './compaction-policy.mjs';
import { hasRoundContent } from './context-inspection.mjs';
import { readGenerationUsage, sumGenerationUsage } from './generation-stats.mjs';
import { onSync, post, syncSupported } from './sync.js';
import { createToolQueue } from './tool-queue.mjs';

const runs = new Map();
const followUps = new WeakMap();
const watchingRemoteFollowUps = new WeakSet();
const rewinding = new Set();
const noRoundLimit = new WeakMap(); // session override for this chat and its selected agent
const turnInFlight = (id = chat()?.id) => running(id) || rewinding.has(id) || isRemoteRunning(id);

// Abort the in-flight turn — only when it belongs to `id`, so deleting another
// chat can't kill an unrelated run.
function stopRun(id = chat()?.id) {
  const local = runs.get(id);
  if (local) { local.controller.abort(); return; }
  if (!id || !isRemoteRunning(id)) return;
  post('turn-stop-request', { chatId: id });
  const runId = remoteServerRunId(id);
  if (runId) fetch(`/api/resume/${encodeURIComponent(runId)}/stop?save=1`, { method: 'POST' }).then(r => { if (!r.ok) throw new Error('Stop failed'); }).catch(() => toast('Could not stop the server run.', 'err'));
}
onSync(ev => { if (ev.type === 'turn-stop-request') runs.get(ev.chatId)?.controller.abort(); });

// Some browser-side tools cannot cancel their underlying work. Stop waiting for
// them immediately and ignore their eventual result once the turn is stopped.
function waitForTool(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/* A tab closed mid-turn never sends turn-end, and the other tabs would go on
   showing "running in another tab" (and refusing to send there) until the run
   times out. Say goodbye on the way out instead. */
addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  for (const [chatId, live] of runs) {
    if (live.hosted) continue;
    post('turn-abort', { chatId });
    if (serverMode() && live.runId) {
      fetch(`/api/resume/${live.runId}/detach`, { method: 'POST', keepalive: true }).catch(() => {});
    }
  }
});

/* ------------------------- dropped-connection retry -------------------------
   A provider that restarts or sleeps mid-answer kills the stream: fetch or the
   SSE reader rejects (TypeError), or the proxy answers 502/503/504 for it. The
   round is rolled back and re-sent after RETRY_WAIT, up to RETRIES times.
   Anything the model itself said wrong (4xx) is not a disconnect. */
const RETRIES = 3;
const RETRY_WAIT = 5000;
const isDrop = (err) => err?.name === 'TypeError' || /^HTTP 5(?:02|03|04)\b/.test(String(err?.message || ''));

/* Waits ms out, resolving false if the signal aborts first. onTick gets the
   seconds left so a waiting notice can count down in place instead of going stale. */
function sleep(ms, signal, onTick) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearInterval(ticker); clearTimeout(bomb);
      signal?.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const onAbort = () => finish(false);
    const end = Date.now() + ms;
    const ticker = setInterval(() => onTick?.(Math.max(0, Math.ceil((end - Date.now()) / 1000))), 500);
    const bomb = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) finish(false);
  });
}

/* --------------------- mirroring a turn to other tabs ---------------------
   A turn runs in one tab only. The other tabs of this browser receive its
   progress over the sync channel, so the chat reads the same whichever tab
   the user is looking at — a response that keeps streaming (and keeps calling
   tools) without vanishing from the page. Progress is throttled: the payload
   carries the finished rounds plus the round in flight, and the finished
   message replaces it when the turn ends. */
const PROGRESS_MS = 350;

/* Tool output can be enormous and images are megabytes of base64; a progress
   copy only has to look right elsewhere, and turn-end sends the real message. */
const slimCall = (tc) => ({
  id: tc.id, name: tc.name, args: tc.args,
  result: typeof tc.result === 'string' ? tc.result.slice(0, 4000) : tc.result,
  isError: tc.isError,
  phase: tc.phase,
});


function publishProgress(c, a, roundStart, thinkStart, progress, defaultReasoningEffort, now = false) {
  if (!syncSupported) return;
  const fire = () => {
    clearTimeout(progress.timer);
    progress.timer = 0;
    progress.at = Date.now();
    post('turn-progress', {
      chatId: c.id,
      msgId: a.id,
      rounds: a.rounds.map((r) => ({ text: r.text, think: r.think, field: r.field, defaultReasoningEffort: r.defaultReasoningEffort, calls: (r.calls || []).map(slimCall) })),
      cur: {
        text: a.content.slice(roundStart),
        think: a.thinking.slice(thinkStart),
        field: a.thinkField,
        defaultReasoningEffort,
        calls: (a._liveCalls || []).map(slimCall),
      },
    });
  };
  if (now) { fire(); return; }
  const wait = PROGRESS_MS - (Date.now() - progress.at);
  if (wait <= 0) fire();
  else if (!progress.timer) progress.timer = setTimeout(fire, wait);
}

/* ------------------------------ endpoints ------------------------------ */
function apiBase(p = prov()) {
  let base = (p.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (p.useProxy) {
    if (/^http:\/\//.test(base)) base = '/proxy/http/' + base.replace(/^http:\/\//, '');
    else if (/^https:\/\//.test(base)) base = '/proxy/' + base.replace(/^https?:\/\//, '');
    else base = '/proxy/' + base;
  }
  return base;
}
function headers(p = prov()) {
  const h = { 'content-type': 'application/json' };
  if (p.apiKey) h.authorization = p.apiKey.startsWith('bearer ') ? p.apiKey : 'Bearer ' + p.apiKey;
  return h;
}

/* -------------------------------- chat -------------------------------- */
/* ---------------------------- slash commands ----------------------------
   Typed into the composer, a known command runs instead of being sent: no user
   message is added to the chat, so the model picks up where it left off. */
const COMMANDS = {
  // the manual Compact button, reachable without leaving the keyboard
  compact: () => {
    const c = chat();
    if (!c?.messages?.length) { toast('Nothing to compact yet — send a message first.', 'err'); return; }
    return doCompact(c);
  },
};

/* Continue: the button on the last assistant message (it was the /continue
   command). No user message is added — the last turn is replayed and the model
   carries on from where it stopped: a cut-off answer, or tool results it never
   got to answer. From the round-limit pause it is also the fresh budget. */
async function continueChat() {
  const c = chat();
  if (turnInFlight(c?.id)) { toast('This chat already has a turn in progress.', 'err'); return; }
  const assistant = c?.messages.at(-1);
  if (assistant?.role !== 'assistant' || assistant.canvasEdit) { toast('There is no assistant reply to continue.', 'err'); return; }
  if (!apiBase(prov(c))) { openSettings(); toast('Set a provider base URL first.', 'err'); return; }
  setStickToBottom(true); // carrying on means "show me the latest" — re-pin the thread
  await run(c, null, assistant);
}

function renderFollowUps(c = chat()) {
  const list = $('followUps');
  list.replaceChildren();
  const pending = followUps.get(c) || [];
  list.classList.toggle('hidden', !pending.length);
  for (const { user, steering } of pending) {
    const item = document.createElement('li');
    const mode = document.createElement('span');
    mode.className = 'follow-up-mode';
    mode.textContent = steering ? 'Steering' : 'Queued';
    const details = document.createElement('div');
    details.className = 'follow-up-details';
    const fileNames = user.files.map((file) => file.name || 'Attachment');
    if (user.content) {
      const preview = document.createElement('span');
      preview.className = 'follow-up-preview';
      preview.textContent = user.content;
      preview.title = user.content;
      details.append(preview);
    }
    if (fileNames.length) {
      const files = document.createElement('div');
      files.className = 'follow-up-files';
      for (const name of fileNames) {
        const file = document.createElement('span');
        file.className = 'follow-up-file';
        file.textContent = name;
        file.title = name;
        files.append(file);
      }
      details.append(files);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'icon-btn';
    cancel.innerHTML = '<i class="ri-close-line" aria-hidden="true"></i>';
    cancel.setAttribute('aria-label', `Cancel ${steering ? 'steering' : 'queued'} message: ${(user.content || fileNames.join(', ')).slice(0, 80)}`);
    cancel.onclick = () => {
      followUps.set(c, pending.filter((entry) => entry.user !== user));
      renderFollowUps(c);
    };
    item.append(mode, details, cancel);
    list.append(item);
  }
}

function steeringReady(c) {
  const first = followUps.get(c)?.[0];
  return first?.steering && apiBase(prov(c)) ? first.user.id : null;
}

function deliverWaiting(c, steeringMessageId, assistantId) {
  const pending = followUps.get(c);
  if (!pending?.length || !chats.includes(c)) return;
  if (!apiBase(prov(c))) {
    toast(`Set a provider base URL to send the waiting messages in ${c.title}.`, 'err');
    return;
  }
  const { user } = pending.shift();
  if (chat() === c) renderFollowUps(c);
  const assistant = c.messages.at(-1);
  if (user.id === steeringMessageId && assistant?.id === assistantId && assistant.role === 'assistant') {
    return run(c, user, assistant);
  }
  return deliver(c, user);
}

function steeringRound({ id, content, files, media, md }) {
  return { calls: [{
    id: 'steer_' + id, name: 'user_request', args: '{}', result: content,
    steering: { id, content, files, media, md },
  }] };
}

async function send(mode = 'steering') {
  const active = chat();
  const live = runs.get(active?.id);
  const remoteRunId = !live && serverManagedRun(active?.id);
  const inFlight = turnInFlight(active?.id);
  if (inFlight && !live && !remoteRunId) return;
  const text = $('input').value.trim();
  if (text.startsWith('/')) {
    const [name, ...rest] = text.slice(1).split(/\s+/);
    const cmd = COMMANDS[name.toLowerCase()];
    if (cmd) {
      if (inFlight) { toast('Wait for the current turn to finish before using this command.', 'err'); return; }
      $('input').value = ''; autoGrow();
      await cmd(rest.join(' ').trim());
      return;
    }
  }
  if (!text && !getPending().length) return;
  if (!apiBase(prov())) { openSettings(); toast('Set a provider base URL first.', 'err'); return; }

  // a draft (no chat yet) becomes a real chat here — an id, a history entry, a
  // routed url exist only once something was actually sent
  const c = active || startChat();
  const user = { id: uid(), role: 'user', content: text, files: getPending(), ts: Date.now() };
  setPending([]);
  $('input').value = ''; autoGrow(); renderAttachments();
  const pending = followUps.get(c) || [];
  if (inFlight || pending.length) {
    const steering = inFlight && mode !== 'queue';
    const firstQueued = steering ? pending.findIndex((entry) => !entry.steering) : -1;
    pending.splice(firstQueued < 0 ? pending.length : firstQueued, 0, { user, steering });
    followUps.set(c, pending);
    renderFollowUps(c);
    const messageId = steering && steeringReady(c);
    if (messageId) {
      live?.pause?.abort();
      const runId = live?.hosted ? live.runId : remoteRunId;
      if (runId) void hostedAction(c.id, runId, { steer: true, messageId }).catch(() => {});
    }
    if (remoteRunId) void followRemoteTurn(c, remoteRunId);
    else if (!inFlight) await deliverWaiting(c);
    return;
  }
  await deliver(c, user);
}

async function deliver(c, user) {
  // Uploads join the media store too: the model then reads an aiui-media:// link
  // per attachment (see buildMessages in context.js) and can hand the file to a
  // tool — b64(aiui-media://…) in its arguments — the same way it can for tool
  // results. Storing never blocks the send; a part that does not fit (or plain
  // text) simply gets no link, and the inline parts go out unchanged.
  contextFor(c).appendMessage(user);
  let fallback = null;
  if (c.title === 'New chat') {
    c.title = (user.content || 'Attachments').slice(0, 46); // stands in until a model title lands
    fallback = c.title;
    if (chat() === c) $('chatTitle').value = c.title;
    renderChatList();
  }
  if (!serverMode()) saveChats();
  if (chat() === c && !serverMode()) { setStickToBottom(true); renderThread(); }
  const p = { ...prov(c) };
  const samplingMode = requestPrefs(c).samplingMode;
  await run(c, user);
  if (fallback != null && chats.includes(c)) maybeModelTitle(c, fallback, p, samplingMode);
}

/* --------------------------- model-written titles ---------------------------
   Settings → General → Conversation title: "Let the model generate a title".
   The request wording is customizable in the same place (Title prompt);
   `{conversation}` marks where the first exchange goes.
   After the first finished exchange of a chat, one small side request names it.
   The first-line title set in send() stands in until then — and stays if the
   request fails. A title the user wrote themselves meanwhile is never touched. */
async function maybeModelTitle(c, fallback, p, samplingMode) {
  if (settings.titleMode !== 'model') return;
  const u = c.messages.find((m) => m.role === 'user');
  const a = c.messages.find((m) => m.role === 'assistant' && m.content?.trim());
  if (!u || !a) return; // nothing to name it from — keep the fallback
  let raw = '';
  try {
    const messages = useStoredPrompt(titleMessages(c, settings.titlePrompt), c, p, { kind: 'title' });
    // Thinking models spend the whole budget on reasoning_content before ever
    // emitting the title — 48 was eaten entirely by the 27B thinking pass,
    // leaving an empty title. 512 covers the thinking pass plus the title.
    raw = await askOnce(messages, p, 512, samplingMode);
  } catch { /* provider offline etc. — the fallback title simply stays */ }
  // answers arrive wrapped in quotes, headed by "Title:", or open with inline
  // <think> reasoning — keep the first line that survives a tidy-up
  const line = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
    .split('\n').map((l) => l.trim()).find((l) => l);
  const t = (line || '')
    .replace(/^title\s*[:-]\s*/i, '')
    .replace(/^[\s"'`*_>#-]+/, '')
    .replace(/[\s"'`*_]+$/, '')
    .replace(/[.。!?!?]+$/, '')
    .trim();
  if (!t) return;
  if (c.title !== fallback) return; // renamed by hand meanwhile — leave it alone
  c.title = t.slice(0, 46);
  saveChats(); renderChatList();
  if (chat()?.id === c.id) $('chatTitle').value = c.title;
  post('chat-title', { chatId: c.id, title: c.title });
}

async function runInjected(c) {
  if (turnInFlight(c.id)) return false;
  if (!apiBase(prov(c))) {
    openSettings();
    toast('Set a provider base URL first — the alarm cannot run its turn.', 'err');
    return false;
  }
  if (chat() === c) setStickToBottom(true);
  saveChats();
  if (chat() === c) renderThread();
  await run(c);
  return true;
}

const hostedPath = (chatId) => 'live-chats/' + encodeURIComponent(chatId);
const hostedStatus = (chatId, id, signal) => api(hostedPath(chatId) + '/status?run=' + encodeURIComponent(id), 'GET', undefined, { signal });
const hostedAction = (chatId, id, decision) => api(hostedPath(chatId) + '/action', 'POST', { id, ...decision });
const hostedInteractions = new Map();
let serverSupportsTurns;

async function supportsHostedTurns(signal) {
  if (!serverMode()) return false;
  if (serverSupportsTurns != null) return serverSupportsTurns;
  const response = await fetch('/api/live-chats/status', { cache: 'no-store', signal });
  if (response.ok || response.status === 404) {
    await response.body?.cancel();
    serverSupportsTurns = response.ok;
    return serverSupportsTurns;
  }
  throw new Error('Could not check server turn support (HTTP ' + response.status + ')');
}

function serviceHostedInteraction(c, id, waiting) {
  const previous = hostedInteractions.get(c.id);
  if (previous?.key === waiting?.key && previous?.node.isConnected) return;
  if (previous?.browser && !waiting) return; // the claim hides it from other clients
  previous?.controller.abort();
  if (!waiting || document.hidden || chat() !== c) return;
  const node = $('thread').querySelector('[data-mid="' + CSS.escape(waiting.assistantId) + '"]');
  if (!node) return;
  const controller = new AbortController();
  const interaction = { controller, id, key: waiting.key, node, browser: waiting.kind === 'browser-tool' };
  hostedInteractions.set(c.id, interaction);
  const { signal } = controller;
  void (async () => {
    let decision;
    let conversationGranted;
    if (waiting.kind === 'approval') {
      const { call, agentId } = waiting;
      const granted = hasToolApproval(c.id, agentId, call.name);
      const requestedBy = settings.agents.find(a => a.id === agentId)?.name;
      const answer = granted ? { approved: true } : await toolApprovalPrompt({ node }, { ...call, requestedBy }, signal);
      if (signal.aborted) return;
      if (answer.conversation) conversationGranted = { agentId, name: call.name };
      decision = { approved: answer.approved, conversation: !!conversationGranted };
    } else if (waiting.kind === 'round-limit') {
      decision = await roundsContinuePrompt({ node }, waiting.limit, signal);
      if (decision.more && decision.always) noRoundLimit.set(c, agentPrefs(settings, c).agentId || '');
    } else {
      const { claim } = await hostedAction(c.id, id, { key: waiting.key, claim: true });
      if (!claim) return;
      let result;
      try {
        if (waiting.render) {
          result = waiting.result;
          await attachCanvasShot(result, waiting.render, c.id, waiting.call.name, signal);
        } else {
          result = await callTool(waiting.call, signal, c.id, {
            assistantId: waiting.assistantId, callId: waiting.call.id, turn: waiting.round,
          });
        }
      } catch (error) { result = { content: error.message, isError: true }; }
      decision = { claim, result };
    }
    if (signal.aborted) return;
    if (!interaction.browser) await refreshAgentSettings();
    if (signal.aborted) return;
    const outcome = await hostedAction(c.id, id, { key: waiting.key, ...decision });
    if (outcome.ok && conversationGranted && !saveToolApproval(c.id, conversationGranted.agentId, conversationGranted.name)) {
      toast('Could not save approval for future turns in this browser.', 'warn');
    }
  })().catch((error) => {
    if (!signal.aborted) toast(error.message, 'err');
  }).finally(() => {
    if (hostedInteractions.get(c.id) === interaction) hostedInteractions.delete(c.id);
  });
}

let checkingHostedInteraction = false;
setInterval(async () => {
  for (const [chatId, interaction] of hostedInteractions) {
    if (!running(chatId) && serverManagedRun(chatId) !== interaction.id) interaction.controller.abort();
  }
  const c = chat();
  const id = serverManagedRun(c?.id);
  if (!id || running(c.id) || watchingRemoteFollowUps.has(c) || document.hidden || checkingHostedInteraction) return;
  checkingHostedInteraction = true;
  try { serviceHostedInteraction(c, id, (await hostedStatus(c.id, id)).waiting); }
  catch { /* check again after reconnecting */ }
  finally { checkingHostedInteraction = false; }
}, 750);

async function watchHostedTurn(c, id, signal) {
  let steered = false;
  for (;;) {
    try {
      const status = await hostedStatus(c.id, id, signal);
      if (status.done) return;
      const messageId = steeringReady(c);
      if (!steered && messageId) {
        await hostedAction(c.id, id, { steer: true, messageId });
        steered = true;
      } else serviceHostedInteraction(c, id, status.waiting);
    } catch (error) {
      signal?.throwIfAborted();
      if (error.status && error.status < 500) throw error;
    }
    if (!(await sleep(500, signal))) signal?.throwIfAborted();
  }
}

async function followRemoteTurn(c, runId) {
  if (watchingRemoteFollowUps.has(c)) return;
  watchingRemoteFollowUps.add(c);
  try {
    let steeringMessageId;
    let assistantId;
    do {
      await watchHostedTurn(c, runId);
      if (!chats.includes(c)) return;
      await finishServerTurn(c, runId);
      const result = c.messages.findLast((message) => message.serverRunIds?.at(-1) === runId);
      if (!steeringMessageId && result?.steeringMessageId) {
        steeringMessageId = result.steeringMessageId;
        assistantId = result.id;
      }
      runId = serverManagedRun(c.id);
    } while (runId && !running(c.id) && followUps.get(c)?.length);
    if (!turnInFlight(c.id)) {
      if (chat() === c) renderThread();
      void deliverWaiting(c, steeringMessageId, assistantId);
    }
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    watchingRemoteFollowUps.delete(c);
  }
}

function browserToolQueue(c, assistant, live, view, rounds, prefs, tools, early, report) {
  const { signal } = live.controller;
  const defined = new Set(tools?.map((tool) => tool.function.name));
  const canUse = (name) => activeTools(c, agentPrefs(settings, c)).some((tool) => tool.function.name === name);
  let stopPolling = false;
  let stopPollTimer;
  const pollRemoteStop = async () => {
    if (!stopPolling || signal.aborted) return;
    try {
      const response = await fetch(`/api/resume/${encodeURIComponent(live.runId)}?from=0`, { signal, cache: 'no-store' });
      if (response.ok && (await response.json()).stopped) { live.controller.abort(); return; }
    } catch { /* try again when the connection returns */ }
    if (stopPolling && !signal.aborted) stopPollTimer = setTimeout(pollRemoteStop, 600);
  };
  const queue = createToolQueue({
    parallel: prefs.parallelTools !== false, early, signal,
    include: (call) => !internalCall(call.name),
    canStart: (call) => defined.has(call.name),
    async approve(call, gate) {
      const unavailable = { content: `Tool ${call.name} is unavailable to this agent.`, isError: true };
      const denied = { content: `Approval was not granted for ${call.name}.`, isError: true };
      await refreshAgentSettings();
      if (!canUse(call.name)) return unavailable;
      const profile = agentPrefs(settings, c);
      if (!profile.approvalTools.includes(call.name) || hasToolApproval(c.id, profile.agentId, call.name)) return;
      const pause = new AbortController();
      live.pause = pause;
      if (steeringReady(c)) pause.abort();
      const approvalSignal = AbortSignal.any([gate, pause.signal]);
      try {
        if (approvalSignal.aborted) return denied;
        const { approved, conversation } = await toolApprovalPrompt(view, call, approvalSignal);
        if (!approved || approvalSignal.aborted) return denied;
        await refreshAgentSettings();
        if (approvalSignal.aborted) return denied;
        if (agentPrefs(settings, c).agentId !== profile.agentId || !canUse(call.name)) return unavailable;
        if (conversation && chats.includes(c) && !saveToolApproval(c.id, profile.agentId, call.name)) {
          toast('Could not save approval for this conversation.', 'warn');
        }
      } finally {
        pause.abort();
        live.pause = null;
      }
    },
    execute(call, begin) {
      begin();
      return waitForTool(callTool(call, signal, c.id, { assistantId: assistant.id, callId: call.id, turn: rounds }), signal);
    },
    update(call) {
      const card = view.addToolCard(call);
      if (call.result != null) card.set({ content: call.result, isError: call.isError, images: call.images, media: call.media });
      if (serverMode() && live.runId && !stopPolling) {
        stopPolling = true;
        stopPollTimer = setTimeout(pollRemoteStop, 600);
      }
      report();
    },
  });
  return Object.assign(queue, {
    close() {
      stopPolling = false;
      clearTimeout(stopPollTimer);
    },
  });
}

function autoPlaySubmission(c, message) {
  if (!message || message.aborted || !chats.includes(c)) return;
  const round = message.rounds?.at(-1);
  if (!round?.speech) return;
  const speech = messageSpeech(settings, message, c.id, round);
  if (speech) void playSpeech(speech.config, speech.input, { ...speech, automatic: true })
    .catch((error) => { if (chat() === c) toast(error.message, 'err'); });
}

async function run(c, user = null, continuedAssistant = null, { rewound = false } = {}) {
  const steering = !!(user && continuedAssistant);
  // A mirrored run already owns the assistant message for this chat.
  if (running(c.id) || !chats.includes(c)) return;
  if (isRemoteRunning(c.id)) {
    toast('This chat already has a response in progress.', 'err');
    return;
  }
  const controller = new AbortController();
  const live = { controller, pause: null };
  const { signal } = controller;
  const progress = { at: 0, timer: 0 };
  const turnNotice = 'turn-' + c.id;
  const roundsNotice = 'rounds-' + c.id;
  const p = structuredClone(prov(c));
  if (p.id) {
    c.providerId = p.id;
    c.modelId = p.model || '';
  }
  const caps = capsOf(p);
  const context = contextFor(c);
  const prefs = snapshotRequestPrefs(c);
  const submit = prefs.compactMode === 'submit' && caps.tools;
  const requireSpeech = requiresSpeech(prefs);
  const currentTools = () => {
    const tools = caps.tools ? activeTools(c, agentPrefs(settings, c)).filter((tool) => !internalCall(tool.function.name)) : [];
    if (submit) tools.push(submissionToolFor(requireSpeech));
    return tools;
  };
  if (!submit && prefs.compactMode === 'submit') toast('This model has no tool calling. Choose a tool-capable model to use Submit answer.', 'warn');
  let reminders = 0;
  let extraMessages = [];
  let previousMessages;
  const reasoning = reasoningOf(c);
  const defaultReasoningEffort = reasoning.effort ? undefined : reasoning.defaultEffort || undefined;
  const sampling = samplingOptions(prefs, reasoning, (message) => toast(message, 'err', 6000));
  const requestTools = () => {
    const tools = currentTools();
    return tools.length || agentPrefs(settings, c).agentTools ? tools : sampling.tools || tools;
  };
  const agentId = prefs.agentId || '';
  let maxRounds = prefs.unlimitedTurns || noRoundLimit.get(c) === agentId ? Infinity : toolRoundLimit(prefs.agenticTurns);
  let rounds = 0;
  let capped = false;
  let steeringMessageId;
  const interruptForSteering = () => (steeringMessageId = steeringReady(c));
  let rUsage = null, rMs = 0; // per-round token usage + stream time, for the stats lines
  let a = null; // the assistant message of this turn, shared with the other tabs
  let view = null;
  let roundStart = 0, roundThinkStart = 0; // where the round in flight began

  try {
    runs.set(c.id, live);
    resetContextStats(c);
    setBusy(true, c.id);
    await sampleDeferredVideoFrames(c, prefs, caps, signal, steering ? user : null);
    if (user?.files.length && !(steering && rewound)) {
      const stored = await mediaPutAll(user.files, { chatId: c.id, src: 'user', store: settings.imageStore, maxEdge: Number(settings.imageMaxEdge) || undefined });
      if (serverMode()) {
        user.files = user.files.map((file, index) => {
          const record = stored[index];
          return record?.kind === 'image' ? { ...file, dataUrl: '', mediaId: record.id } : file;
        });
        if (chat() === c) renderThread();
      }
      const media = stored.filter(Boolean).map((rec) => mediaRef(rec));
      if (media.length) user.media = media;
    }
    if (serverMode() && chat() === c) { setStickToBottom(true); renderThread(); }
    signal.throwIfAborted();
    if (continuedAssistant) {
      const latest = c.messages.at(-1);
      if (latest?.id !== continuedAssistant.id) throw new Error('The assistant reply to continue has changed.');
      a = latest;
      a.content ??= '';
      a.thinking ??= '';
      a.toolCalls ??= a.rounds?.flatMap((round) => round.calls || []) || [];
      if (!a.rounds?.length) {
        a.rounds = a.content ? [{ text: a.content, calls: [] }]
          : a.toolCalls.length ? [{ calls: a.toolCalls }] : [];
      }
      if ((a.contextFold?.complete || typeof a.contextAnswerOnly === 'string') && a.contextResumeFrom == null) {
        a.contextResumeFrom = a.rounds.length;
      }
      delete a.aborted;
      delete a.capped;
      delete a.awaiting;
      delete a.runError;
      delete a.steeringMessageId;
      if (steering) context.appendAssistantRound(a, steeringRound(user));
      dismiss(roundsNotice);
      dismiss('rounds');
    } else {
      a = { id: uid(), role: 'assistant', content: '', thinking: '', files: [], toolCalls: [], rounds: [], ts: Date.now() };
      context.appendMessage(a);
    }
    // File the canvas away as it stands before this turn can touch it, under this
    // turn's id: editing back to here, or Regenerating, puts it back to this point.
    if (serverMode() && !await flushServerChats(false, c.id)) throw new Error('Save the chat before sending to the provider.');
    if (!continuedAssistant) await canvasSnapshot(a.id, c.id);
    else if (steering) await canvasSnapshot(user.id, c.id);
    signal.throwIfAborted();
    if (await supportsHostedTurns(signal)) {
      if (caps.tools) await Promise.all([waitForMcp(), refreshAgentSettings()]);
      const { messages, tools } = await context.prepareRequest({ p, caps, tools: requestTools(), signal, rewound });
      const body = { stream: true, messages, tools: tools.length ? tools : undefined };
      if (settings.showStats || settings.showTurnStats) body.stream_options = { include_usage: true };
      const profile = agentPrefs(settings, c);
      const approvals = profile.approvalTools.filter((name) => hasToolApproval(c.id, profile.agentId, name));
      const runId = uid();
      live.runId = runId;
      live.hosted = true;
      if (chat() === c) renderThread();
      const stop = () => { hostedInteractions.get(c.id)?.controller.abort(); killRun(runId); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        const postTurn = () => providerFetch(apiBase(p) + '/chat/completions', body, {
          headers: { ...headers(p), 'x-aiui-run': runId }, signal, provider: p,
          turn: { approvals, continued: !!continuedAssistant && !steering, unlimited: maxRounds === Infinity },
        });
        let accepted = false;
        // A dropped response may have accepted the turn. Retry with the same
        // id so a reconnect cannot double-run a model round or tool batch.
        while (!accepted) {
          signal.throwIfAborted();
          try {
            const response = await postTurn();
            if (!response.ok) throw Object.assign(new Error((await response.json()).error?.message || 'Could not start the server turn'), { status: response.status });
            accepted = true;
          } catch (error) {
            signal.throwIfAborted();
            if (error.code === 'PROMPT_SAVE' || (error.status && error.status < 500)) throw error;
            if (await hostedStatus(c.id, runId, signal).then((status) => !status.done, () => false)) break;
            await sleep(1000, signal);
          }
        }
        await watchHostedTurn(c, runId, signal);
        await finishServerTurn(c, runId);
        const result = c.messages.find((message) => message.id === a.id);
        if (result?.serverRunIds?.at(-1) === runId) {
          steeringMessageId = result.steeringMessageId;
          if (!signal.aborted && !steeringMessageId) autoPlaySubmission(c, result);
        }
        if (result?.runError) notify(result.runError, 'err', { id: turnNotice, title: `Turn failed in ${c.title}` });
        else if (!steeringMessageId && !result?.aborted && !result?.capped && settings.notifySound) chime();
      } finally {
        signal.removeEventListener('abort', stop);
        hostedInteractions.get(c.id)?.controller.abort();
      }
      return;
    }
    view = mountMessage(a, c.id, !!continuedAssistant, defaultReasoningEffort);
    // other tabs add the user turn (attachments included: they may save this
    // copy over the stored chat) and start showing this reply as it streams
    const userTurn = c.messages.findLast((m) => m.role === 'user' || m.steering);
    post('turn-start', { chatId: c.id, title: c.title, user: userTurn, msg: { ...a }, continued: !!continuedAssistant });
    const report = (now = false) => publishProgress(c, a, roundStart, roundThinkStart, progress, defaultReasoningEffort, now);

    while (rounds < maxRounds) {
      if (caps.tools) await Promise.all([waitForMcp(), refreshAgentSettings()]);
      signal.throwIfAborted();
      let tools = requestTools();
      rounds++;
      const start = a.content.length;
      const thinkStart = a.thinking.length;
      roundStart = start;
      roundThinkStart = thinkStart;
      a._liveCalls = []; // the calls of the round in flight, carried in progress posts
      const submission = submit ? { draft: '' } : null;
      const recovery = extraMessages.length > 0;
      const prepare = async (tools, previous) => {
        const prepared = await context.prepareRequest({ p, caps, tools, extraMessages, previous, signal, rewound });
        rewound = false;
        view.updateSummaryBadge(prefs.compactMode);
        return { messages: prepared.messages, tools: prepared.tools.length ? prepared.tools : undefined };
      };

      // the context manager runs every round: tool output grows the request
      const body = {
        stream: true,
        ...sampling,
        model: p.model || undefined,
        ...await prepare(tools, recovery ? previousMessages : undefined),
      };
      signal.throwIfAborted();
      if (a.rounds.length && interruptForSteering()) {
        if (recovery) delete a.rounds.at(-1).submissionRetry;
        break;
      }
      if (settings.showStats || settings.showTurnStats) body.stream_options = { include_usage: true };
      if (recovery) allowSubmission(body);
      if (chat() === c) renderHints();

      let toolCalls = [];
      let queue;
      try {
        let drops = 0;
        let compacted = false;
        rUsage = null; rMs = 0;
        for (;;) {
          let requested = false;
          try {
            // Tool changes must pass the gate with the exact definitions sent.
            if (caps.tools) await Promise.all([waitForMcp(), refreshAgentSettings()]);
            signal.throwIfAborted();
            const latestTools = requestTools();
            if (latestTools.length !== tools.length || latestTools.some((tool, i) =>
              tool !== tools[i] && JSON.stringify(tool) !== JSON.stringify(tools[i]))) {
              tools = latestTools;
              Object.assign(body, await prepare(tools, recovery ? body.messages : undefined));
            }
            const t0 = Date.now();
            if (submission) submission.draft = '';
            view.startRoundStats(t0);
            try {
              requested = true;
              queue = browserToolQueue(c, a, live, view, rounds, prefs, tools, !recovery && prefs.earlyParallelTools !== false, report);
              toolCalls = await streamCompletion(body, a, view, signal, p, c.id, report, prefs.noReasoning, submission, queue);
              rMs = Date.now() - t0;
              rUsage = a._usage || null;
            } finally {
              if (signal.aborted && (queue?.calls.length || a.content.length > start || a.thinking.length > thinkStart)) {
                rMs = Date.now() - t0;
                rUsage = a._usage || null;
              }
              delete a._usage;
              view.endRoundStats(rUsage, rMs);
            }
            a._liveCalls = submit ? toolCalls.filter(({ name }) => !internalCall(name)) : toolCalls; // progress from here carries the completed calls
            report(true);
            // real vs estimated prompt cost → keeps the meter and the compaction
            // thresholds honest (see calibrate() in context.js). We pass the raw
            // (unanchored) estimate so the server baseline tracks the same number.
            const stats = ctxStats(c);
            const est = stats.rawEstimate ?? stats.used;
            const act = rUsage?.prompt_tokens ?? rUsage?.prompt_eval_count;
            if (act) {
              calibrate(est, act, c.id);
              if (chat() === c) renderHints();
            }
            break;
          } catch (err) {
            queue?.cancelPending();
            await queue?.settle();
            queue?.close();
            if (queue?.calls.length) throw err; // an early call may already have committed a side effect
            if (err.name === 'AbortError') throw err;
            // The provider refused the prompt as too long: compact hard and retry once.
            if (requested && !compacted && isOverflow(err) && await context.recoverOverflow({ p, tools, signal })) {
              compacted = true;
              Object.assign(body, await prepare(tools));
              if (chat() === c) renderHints();
              continue;
            }
            // the connection died (provider restart/sleep/network): undo whatever
            // the interrupted round streamed and send it again from a clean slate
            if (!isDrop(err) || drops >= RETRIES) throw err;
            drops++;
            a.content = a.content.slice(0, start);
            a.thinking = a.thinking.slice(0, thinkStart);
            view.rewind();
            // sticky, and it counts down where the user is looking — the wait is
            // longer than a toast lives, so a fading one would look like a hang
            const why = String(err?.message || 'connection closed').slice(0, 90);
            const waiting = notify(`Retrying in ${RETRY_WAIT / 1000}s (attempt ${drops} of ${RETRIES}). Partial output rolled back.`, 'retry', { id: turnNotice, title: `${c.title}: provider dropped — ${why}` });
            if (!(await sleep(RETRY_WAIT, signal, (s) => waiting.show(`Retrying in ${s}s (attempt ${drops} of ${RETRIES}). Partial output rolled back.`)))) {
              throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            }
          }
        }
      } catch (err) {
        const calls = queue?.calls || [];
        if (calls.length || a.content.slice(start).trim() || a.thinking.slice(thinkStart).trim()) {
          context.appendAssistantRound(a, { text: a.content.slice(start), think: a.thinking.slice(thinkStart), field: a.thinkField, defaultReasoningEffort, calls, usage: rUsage, ms: rMs });
        }
        a._liveCalls = [];
        if (err.name === 'AbortError') {
          if (chat()?.id === c.id) loadCanvas({ silent: true }).catch(() => {});
          dismiss(turnNotice);
          throw err;
        }
        showToolError(view, err);
        notify(String(err?.message || err), 'err', { id: turnNotice, title: `Turn failed in ${c.title}` });
        if (calls.length) a.aborted = true;
        break;
      }

      let speech;
      if (submit) {
        const result = readSubmission(toolCalls, requireSpeech);
        const work = toolCalls.filter(({ name }) => !internalCall(name));
        toolCalls = recovery ? [] : work;
        if (!work.length && result) {
          a.content += result.answer;
          setTurnSummary(a, result.summary);
          speech = speechForSubmission(prefs, result);
          view.updateSummaryBadge(prefs.compactMode);
          view.stream();
        } else if (!toolCalls.length && continuedAssistant && !steering && !requireSpeech) {
          // Continue uses recorded history even when the model responds with plain text.
          a.content += submission.draft;
          view.stream();
        } else if (!toolCalls.length) {
          const think = a.thinking.slice(thinkStart);
          const attempt = { text: '', think, field: a.thinkField, calls: [], usage: rUsage, ms: rMs, submissionRetry: true };
          context.appendAssistantRound(a, attempt);
          a._liveCalls = [];
          if (interruptForSteering()) {
            delete attempt.submissionRetry;
            break;
          }
          if (reminders >= 2) {
            a.aborted = true;
            notify('The model did not return a valid submit_answer after two reminders.', 'err', { id: turnNotice, title: 'Answer was not submitted' });
            break;
          }
          reminders++;
          const reasoning = caps.think && !prefs.dropReasoning ? think : '';
          previousMessages = body.messages;
          extraMessages = submissionReminder('system_' + uid(), submission.draft, reasoning, a.thinkField, requireSpeech);
          view.endSeg();
          view.newSeg();
          rounds--; // finishing the answer does not consume a tool-work slot
          continue;
        } else {
          extraMessages = [];
          reminders = 0;
        }
      }

      if (toolCalls.length) {
        await refreshAgentSettings();
        signal.throwIfAborted();
        context.appendAssistantRound(a, { text: a.content.slice(start), think: a.thinking.slice(thinkStart), field: a.thinkField, defaultReasoningEffort, calls: toolCalls, usage: rUsage, ms: rMs });
        // the calls are part of the finished round now; each result fills into
        // the same objects, so every later progress post carries them
        a._liveCalls = [];
        report(true);
        view.endSeg(); // text streamed so far becomes its own segment, before the tool cards
        for (const call of toolCalls) view.addToolCard(call);
        try {
          queue.finish(toolCalls);
          await queue.settle();
          signal.throwIfAborted();
        } finally {
          queue.close();
        }
        view.newSeg(); // any following answer text continues after the tool cards
        saveChats();
        // Finalize this turn with every tool result before delivering the follow-up.
        if (interruptForSteering()) break;
        if (rounds >= maxRounds) {
          // round budget spent but the model still wants tools: ask the user for
          // a fresh budget instead of stopping with the results unanswered
          a.awaiting = maxRounds;
          if (serverMode()) await flushServerChats(false, c.id);
          else saveChats();
          notify(`Choose “Continue ${maxRounds} more” or “Stop here” in the last message.`, 'wait', { id: roundsNotice, title: `Waiting in ${c.title} — ${maxRounds} tool round${maxRounds === 1 ? '' : 's'} used` });
          live.pause = new AbortController();
          if (steeringReady(c)) live.pause.abort();
          const ans = prefs.continueButton
            ? await roundsContinuePrompt(view, maxRounds, AbortSignal.any([signal, live.pause.signal]))
            : { more: false };
          live.pause = null;
          dismiss(roundsNotice);
          delete a.awaiting;
          signal.throwIfAborted();
          if (interruptForSteering()) break;
          if (!ans.more) { capped = true; break; }
          if (ans.always) {
            noRoundLimit.set(c, agentId);
            maxRounds = Infinity;
            toast('Tool-round limit paused for this chat until reload.', 'ok');
          } else {
            rounds = 0;
          }
        }
        continue; // loop again so the model can use the tool output
      }
      context.appendAssistantRound(a, { text: a.content.slice(start), think: a.thinking.slice(thinkStart), field: a.thinkField, defaultReasoningEffort, calls: [], usage: rUsage, ms: rMs, ...(speech ? { speech } : {}) });
      if (speech) autoPlaySubmission(c, a);
      a._liveCalls = [];
      report(true);
      dismiss(turnNotice);
      if (settings.notifySound) chime(); // the answer is ready — say so out loud
      break;
    }
    if (capped) {
      // the user declined to continue past the round limit: say why it ended
      a.capped = maxRounds;
      dismiss(turnNotice);
      view.node.querySelector('.msg-body').appendChild(roundsCapNote(maxRounds));
      notify('Press Continue on the last message, or raise the limit in Settings → Agent.', 'warn', { id: roundsNotice, title: `Tool-round limit (${maxRounds}) reached in ${c.title}` });
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      if (a && !live.hosted) { a.aborted = true; saveChats(); }
      dismiss(turnNotice);
    }
    else notify(String(err?.message || err), 'err', { id: turnNotice, title: `Turn failed in ${c.title}` });
  } finally {
    clearTimeout(progress.timer);
    if (view) {
      const usage = a.rounds.reduce((total, round) => sumGenerationUsage(total, round.usage), null);
      if (usage) a.usage = usage;
      else delete a.usage;
      a.ms = a.rounds.reduce((total, round) => total + (round.ms || 0), 0);
      view.finish();
    }
    if (serverMode() && !live.hosted) {
      if (await flushServerChats(false, c.id) && live.runId) {
        await api('live-chats/' + encodeURIComponent(c.id) + '/finish', 'POST', { runId: live.runId }).catch(() => {});
      }
    }
    else if (!serverMode()) saveChats();
    runs.delete(c.id);
    releaseRequestPrefs(c);
    setBusy(false, c.id);
    // the finished turn replaces whatever the other tabs were mirroring:
    // they get the real message (with images, usage, totals) in one go
    if (a && !live.hosted) {
      const { _liveCalls, ...done } = a; // _liveCalls is this tab's scratch state
      post('turn-end', { chatId: c.id, title: c.title, msg: done });
    }
    // Background mode prefetches notes for eligible older and aborted turns.
    if (chats.includes(c)) prefetchChat(c, p).catch(() => {});
    releaseLiveMount(c.id);
    if (chat()?.id === c.id) renderThread();
    void deliverWaiting(c, steeringMessageId, a?.id);
  }
}

async function streamCompletion(body, msg, view, signal, p, session, onProgress, noReasoning, submission, queue) {
  // An id the proxy keys a replay buffer to: when the page's socket dies
  // (phone locked, app switched) the provider request keeps running into it,
  // and the break is caught up over /api/resume below instead of dropping the
  // round. A direct (unproxied) provider ignores the header — resumeRun then
  // simply never finds anything, and the plain drop path applies.
  const runId = uid();
  const owner = runs.get(session);
  if (owner) owner.runId = runId;
  const stop = () => killRun(runId);
  const acc = new Map(); // index -> {id,name,args}
  const live = new Map(); // stream index → { card, at }: a card that streams its input in
  // One parser for both the live socket and the replayed buffer, so a resumed
  // stream lands in msg exactly as the live one would have.
  const onChunk = makeChunkParser(msg, view, acc, live, bumpLive, session, noReasoning, submission, queue);
  const at = { n: 0, done: false, saw: false }; // bytes folded in; [DONE] seen; any data seen
  let broke = false; // the socket to the proxy died before the stream did
  let res = null;
  // the composer's token meter counts this round's output as it lands — at most
  // every 250 ms, the paint costs more than the number is worth at chunk rate
  let livePaint = 0;
  function bumpLive() {
    const now = Date.now();
    if (now - livePaint > 250 && (session == null || chat()?.id === session)) { livePaint = now; renderHints(); }
    onProgress?.(); // other tabs see this round grow (publishProgress throttles)
  }
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    try {
      res = await providerFetch(apiBase(p) + '/chat/completions', body, {
        headers: { ...headers(p), 'x-aiui-run': runId }, signal, provider: p,
      });
    } catch (err) {
      if (err.code === 'PROMPT_SAVE') throw err;
      if (err.name === 'AbortError' && signal?.aborted) throw err; // Stop before the request left — a stop is not a drop
      broke = true; // the request itself died (locked mid-prefill): the run may be going server-side
    }
    if (!broke && !res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} — ${t.slice(0, 400) || res.statusText}`); // a refusal is not a break: surface it (overflow detection reads this)
    }
    if (broke) {
      const caught = await resumeRun(runId, at, signal, onChunk);
      if (!caught && !at.done) throw new TypeError('connection closed');
    } else if ((res.headers.get('content-type') || '').includes('application/json')) {
      // provider (or proxy) ignored `stream` and answered with a single JSON body
      const j = await res.json();
      msg._usage = readGenerationUsage(msg._usage, j);
      const m = j.choices?.[0]?.message;
      const th = noReasoning ? '' : (m?.reasoning_content || m?.reasoning);
      if (th) { msg.thinking = (msg.thinking || '') + th; msg.thinkField = m.reasoning_content ? 'reasoning_content' : 'reasoning'; view.think(th); }
      if (typeof m?.content === 'string') {
        if (submission) submission.draft += m.content;
        else { msg.content += m.content; view.stream(); }
      }
      for (const tc of m?.tool_calls || []) acc.set(acc.size, { id: tc.id, name: tc.function.name, args: tc.function.arguments });
      onProgress?.();
      dropRun(runId); // a single JSON body has nothing to resume — just tidy the server side
    } else {
      try {
        await readSseInto(res, signal, at, onChunk);
      } catch (err) {
        // Only the caller's own signal means Stop. A reader can abort on its
        // own — the browser errors the body stream when it tears a socket for
        // a locked phone — and that break is exactly what resume is for.
        if (err.name === 'AbortError' && signal?.aborted) throw err;
        broke = true;
      }
      if (broke || !at.done) { // break, or the stream ended quietly before [DONE]
        const caught = await resumeRun(runId, at, signal, onChunk);
        if (!caught && !at.done) throw new TypeError(at.saw ? 'connection closed' : 'no data');
      }
    }
    signal?.throwIfAborted();
  } catch (err) {
    signal?.throwIfAborted();
    throw err;
  } finally {
    signal?.removeEventListener('abort', stop);
    for (const [i, cur] of acc) live.get(i)?.card.args(cur.args); // never leave a card mid-word
    canvasLiveDone(session);
    if (at.done) dropRun(runId); // the round finished; the buffer is dead weight now
  }

  const calls = [...acc].sort(([a], [b]) => a - b).map(([, call]) => call).filter((call) => call.name);
  for (const call of calls) {
    call.id ||= 'call_' + uid();
    call.args ||= '{}';
  }
  return calls;
}

/* The per-chunk stream parser, split out of the read loop: the same function
   folds in live bytes and replayed bytes, so resuming a stream that broke when
   the phone locked appends to the answer exactly where the socket left off. */
function makeChunkParser(msg, view, acc, live, bumpLive, session, noReasoning, submission, queue) {
  return (chunk) => {
    if (chunk.usage || chunk.timings) msg._usage = readGenerationUsage(msg._usage, chunk);
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const d = choice.delta || (choice.message ? { content: choice.message.content, reasoning_content: choice.message.reasoning_content, reasoning: choice.message.reasoning, tool_calls: choice.message.tool_calls } : null);
    if (!d) return;

    const output = (d.content?.length || 0) + ((d.reasoning_content || d.reasoning)?.length || 0);
    const toolOutput = (d.tool_calls || []).reduce((sum, tc) => sum + (tc.function?.name?.length || 0) + (tc.function?.arguments?.length || 0), 0);
    view.addOutputChars(output + toolOutput);

    // reasoning traces: reasoning_content (DeepSeek R1, vLLM, Ollama think) / reasoning (OpenRouter)
    // which field it arrived in is remembered, so the round replays in the same one
    const th = noReasoning ? '' : (d.reasoning_content || d.reasoning);
    if (typeof th === 'string' && th) { msg.thinking = (msg.thinking || '') + th; msg.thinkField = d.reasoning_content ? 'reasoning_content' : 'reasoning'; view.think(th); bumpLive(); }

    if (typeof d.content === 'string' && d.content) {
      if (submission) submission.draft += d.content;
      else { msg.content += d.content; view.stream(); }
      bumpLive();
    }
    for (const [position, tc] of (d.tool_calls || []).entries()) {
      const i = tc.index ?? position;
      const cur = acc.get(i) || { id: '', name: '', args: '' };
      if (queue.has(cur)) continue;
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      acc.set(i, cur);
      if (!cur.name || (submission && internalPrefix(cur.name))) continue;
      msg._liveCalls = [...acc.values()].filter((x) => x.name && (!submission || !internalPrefix(x.name))); // the round in flight, for other tabs
      view.toolHint(cur.name);
      // mount the card the moment the tool is named, then keep its input
      // block in sync with the arguments as they arrive
      if (!live.has(i) && cur.id) live.set(i, { card: view.addToolCard(cur), at: 0 });
      const l = live.get(i);
      if (l && Date.now() - l.at > 150) { l.at = Date.now(); l.card.args(cur.args); }
      canvasLive(cur.name, cur.args, session); // a canvas document is previewed as it is written
      bumpLive();
    }
    if (d.tool_calls?.length) queue.stream(acc);
  };
}

/* Pump `res`'s body through the SSE line-splitter into onChunk, tracking how
   many bytes made it into the parser (at.n) and whether [DONE] arrived
   (at.done). Reading is done by hand rather than getReader() so the byte
   count is exact even when the stream dies mid-frame — a replay then picks up
   at the byte the parser never saw. */
async function readSseInto(res, signal, at, onChunk) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    if (signal?.aborted) { reader.cancel(); return; }
    const { value, done } = await reader.read();
    if (done) return;
    at.n += value.byteLength;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (p === '[DONE]') { at.done = true; return; }
      try { onChunk(JSON.parse(p)); } catch { /* keep-alive or partial frame */ }
    }
  }
}

/* Catch a stream up with the server-side replay buffer, from byte at.n on:
   poll until the run reports done, folding every replayed byte through the
   same parser the live socket fed. `false` means there was nothing to resume
   (no proxy run, swept, server restarted, provider died without [DONE]) and
   the plain dropped-connection path should take over. The page cannot poll
   while it is suspended — that is fine: on wake the next iteration drains
   whatever piled up while it was away, so the answer finishes even though the
   phone was locked the whole time. */
const RESUME_POLL_MS = 400;
async function resumeRun(runId, at, signal, onChunk) {
  try {
    for (;;) {
      if (signal?.aborted) return false;
      const r = await fetch(`/api/resume/${runId}?from=${at.n}`, { signal });
      if (!r.ok) return false;
      const j = await r.json();
      if (j.stopped) throw Object.assign(new Error('Generation stopped'), { name: 'AbortError' });
      if (j.gone) return false;
      if (j.text) {
        at.saw = true;
        at.n = j.next; // the server answers with its own codepoint-safe offset
        for (const line of j.text.split('\n')) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue; // head of a torn line replays here
          const p = t.slice(5).trim();
          if (p === '[DONE]') { at.done = true; continue; }
          try { onChunk(JSON.parse(p)); } catch { /* keep-alive frame */ }
        }
      }
      if (j.done) return at.done; // buffer complete: [DONE] seen (live or replayed) → whole; else the provider died mid-stream
      await sleep(RESUME_POLL_MS, signal);
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return false; // resume endpoint unreachable — the drop path can have it
  }
}

function dropRun(runId) {
  fetch(`/api/resume/${runId}`, { method: 'DELETE' }).catch(() => {}); // best effort; the sweep would get it anyway
}

/* The Stop button (or a deleted chat) while a run is orphaned server-side:
   without this the provider would generate to nobody until it ran dry. */
function killRun(runId) {
  fetch(`/api/resume/${runId}/stop`, { method: 'POST', keepalive: true }).catch(() => {});
}

async function* readSse(res, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    if (signal?.aborted) { reader.cancel(); return; }
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (p === '[DONE]') return;
      try { yield JSON.parse(p); } catch { /* keep-alive or partial frame */ }
    }
  }
}

/* All three rewinds below (Regenerate, delete, edit) drop the same span of turns,
   and the canvas has to drop out with them. The work in that span begins at the
   first assistant turn in it, so that turn's snapshot — the document as it stood
   when that turn started — is the state to go back to. Turns from before the
   canvas kept snapshots simply leave the canvas alone. */
const canvasUndoKey = (msgs, i) => msgs.slice(i).find((m) => m.role === 'assistant')?.id;

function clearRewoundSummary(chat, from) {
  const removed = chat.messages.slice(from);
  if (chat.summaryTo && removed.some(message => message.id === chat.summaryTo)) {
    delete chat.summary;
    delete chat.summaryTo;
    delete chat.summaryAt;
  }
  if (chat.strippedSummary) {
    const covered = new Set(chat.strippedSummary.ids);
    if (removed.some(message => covered.has(message.id))) {
      delete chat.strippedSummary;
      for (const message of chat.messages) if (covered.has(message.id)) delete message.contextStripped;
    }
  }
}

function findSteering(c, id) {
  for (const [messageIndex, assistant] of c.messages.entries()) {
    const roundIndex = assistant.rounds?.findIndex((round) => round.calls?.[0]?.steering?.id === id) ?? -1;
    if (roundIndex >= 0) return { messageIndex, roundIndex, request: assistant.rounds[roundIndex].calls[0].steering };
  }
  return null;
}

function truncateAssistantRounds(c, messageIndex, roundIndex) {
  clearRewoundSummary(c, messageIndex);
  const original = c.messages[messageIndex];
  const assistant = { ...original, rounds: original.rounds.slice(0, roundIndex) };
  assistant.toolCalls = assistant.rounds.flatMap((round) => round.calls || []);
  assistant.content = assistant.rounds.map((round) => round.text || '').join('');
  assistant.thinking = assistant.rounds.map((round) => round.think || '').join('');
  assistant.thinkField = assistant.rounds.findLast((round) => round.field)?.field;
  assistant.usage = assistant.rounds.reduce((usage, round) => sumGenerationUsage(usage, round.usage), null);
  assistant.ms = assistant.rounds.reduce((ms, round) => ms + (round.ms || 0), 0);
  retainCompactionAfterRoundCut(assistant);
  for (const key of [
    'contextStripped', 'hostedContextTrim', 'hostedTrimRounds',
    'awaiting', 'capped', 'aborted', 'runError', 'steeringMessageId',
  ]) delete assistant[key];
  c.messages = [...c.messages.slice(0, messageIndex), assistant];
  return assistant;
}

function deleteFromRound(id, roundIndex) {
  const c = chat();
  if (!c || turnInFlight(c.id) || compactionInFlight(c)) {
    toast('Wait for the current run or compaction to finish.', 'warn');
    return;
  }
  const messageIndex = c.messages.findIndex((m) => m.id === id && m.role === 'assistant');
  const round = c.messages[messageIndex]?.rounds?.[roundIndex];
  if (!hasRoundContent(round) || round.calls?.[0]?.steering) return;
  truncateAssistantRounds(c, messageIndex, roundIndex);
  resetContextStats(c);
  dismiss('rounds');
  saveChats();
  renderThread();
  renderHints();
}

async function rewindSteering(c, { messageIndex, roundIndex, request }, text) {
  await canvasRewind(request.id, c.id);
  const assistant = truncateAssistantRounds(c, messageIndex, roundIndex);
  if (text != null && (text || request.files?.length)) {
    const user = { ...request, content: text };
    if (apiBase(prov(c))) {
      void run(c, user, assistant, { rewound: true });
      return;
    }
    contextFor(c).appendAssistantRound(assistant, steeringRound(user));
    if (chat() === c) openSettings();
  }
  saveChats(); renderThread();
}

async function regenerate(id) {
  const c = chat();
  if (!c || turnInFlight(c.id)) return;
  rewinding.add(c.id);
  try {
    const i = c.messages.findIndex((m) => m.id === id);
    if (i < 0) return;
    let turnStart = i - 1;
    while (turnStart >= 0 && c.messages[turnStart].role !== 'user' && !c.messages[turnStart].steering) turnStart--;
    if (turnStart >= 0) for (const m of c.messages.slice(turnStart, i)) delete m.contextStripped;
    await canvasRewind(canvasUndoKey(c.messages, i), c.id);
    clearRewoundSummary(c, i);
    c.messages = c.messages.slice(0, i);
    saveChats(); renderThread();
    run(c, null, null, { rewound: true });
  } finally {
    rewinding.delete(c.id);
  }
}

/* Deleting a user turn removes it and everything after it — the same rewind
   edit uses, minus the re-run. */
async function deleteUserMessage(id) {
  const c = chat();
  if (!c || turnInFlight(c.id)) return;
  rewinding.add(c.id);
  try {
    const steering = findSteering(c, id);
    if (steering) return await rewindSteering(c, steering);
    const i = c.messages.findIndex((m) => m.id === id);
    if (i < 0) return;
    await canvasRewind(canvasUndoKey(c.messages, i), c.id);
    clearRewoundSummary(c, i);
    c.messages = c.messages.slice(0, i);
    saveChats(); renderThread();
  } finally {
    rewinding.delete(c.id);
  }
}

/* Rewind the chat to a user turn and change what it says: everything after it is
   dropped, then the model answers the edited ask. Clearing the text deletes the
   turn (and what followed) instead of re-running it. */
async function editMessage(id, text) {
  const c = chat();
  if (!c || turnInFlight(c.id)) return;
  rewinding.add(c.id);
  try {
    const t = (text || '').trim();
    const steering = findSteering(c, id);
    if (steering) return await rewindSteering(c, steering, t);
    const i = c.messages.findIndex((m) => m.id === id);
    if (i < 0) return;
    if (!t && !c.messages[i].files?.length) {
      await canvasRewind(canvasUndoKey(c.messages, i), c.id);
      clearRewoundSummary(c, i);
      c.messages = c.messages.slice(0, i);
      saveChats(); renderThread();
      return;
    }
    await canvasRewind(canvasUndoKey(c.messages, i), c.id);
    clearRewoundSummary(c, i);
    delete c.messages[i].contextStripped;
    c.messages[i].content = t;
    c.messages = c.messages.slice(0, i + 1);
    saveChats(); renderThread();
    if (!apiBase(prov(c))) { if (chat() === c) openSettings(); toast('Set a provider base URL first.', 'err'); return; }
    run(c, null, null, { rewound: true });
  } finally {
    rewinding.delete(c.id);
  }
}

export { apiBase, continueChat, deleteFromRound, deleteUserMessage, editMessage, headers, readSse, regenerate, renderFollowUps, run, runInjected, send, stopRun, streamCompletion, TITLE_DEFAULT_PROMPT, turnInFlight };
