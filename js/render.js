/* Chat list + message thread rendering. */
import { inspectButton } from './agent-inspector.js';
import { compactArgs, toolInput, toolOutput } from './tool-input.js';
import { activeId, busy, capsOf, chat, chats, chatHistoryOffset, flushServerChats, loadOlderChatTurns, deleteChat, isRemoteRunning, prov, requestPrefs, running, saveChats, serverLiveMessage, serverManagedRun, settings, switchChat } from './state.js';
import { continueChat, deleteFromRound, deleteUserMessage, editMessage, regenerate, send } from './chat.js';
import { compact, lastHostedPrompt, peek, peekAsync, scaleFactor } from './context.js';
import { localCompactionTarget } from './context-compact.js';
import { CPT } from './prompt-estimate.mjs';
import { inputTokens, outputTokens, sumGenerationUsage } from './generation-stats.mjs';
import { activeTools, mcpTools } from './mcp.js';
import { submissionToolFor } from './submission.mjs';
import { requiresSpeech } from './tts-config.mjs';
import { messageSpeech, playSpeech } from './tts.js';
import { effortLabel } from './sampling-core.mjs';
import { $, chime, esc, firstLine, fmtTok, md, notify, openLightbox, toast } from './util.js';
import { canvas, deleteCanvasTurn, previewCanvasCall } from './canvas.js';
import { mediaIcon, mediaLinks, mediaOpen, mediaUrl } from './media.js';
import { mediaInfo } from './media-store.js';
import { api, serverMode } from './server-api.js';
import { assistantContext, checkpointIndex, nativeVideoEnabled, strippedMessageIds } from './prompt-data.mjs';
import { contextLabels, contextRoundKind, contextSummaryNumbers, hasRoundContent } from './context-inspection.mjs';
import { openContextPanel } from './context-panel.js';
import { CHAT_PAGE_TURNS, startsChatTurn } from './chat-window.mjs';
import { closeMobileSidebar } from './main.js';
import { anchorPop, closePops, renderAgentPicker } from './settings.js';
import { createTurnNavigation } from './turn-navigation.js';

mediaLinks();   // links in the model's own answers resolve wherever they are clicked


/* Sticky-to-bottom: pinned while the user sits at the very end of the thread.
   Any upward scroll releases the pin; scrolling back to the end re-pins it.
   There is deliberately no threshold band — a range pulls the user back down
   while they have scrolled up only a little, so the page fights their scroll. */
let stickToBottom = true;
const followingLatest = () => stickToBottom && !settings.noAutoScroll;
let writtenThreadTop = null;
// Allow for fractional scrollTop, without treating an upward scroll as a return to the end.
const atBottom = (box) => box.scrollHeight - box.scrollTop - box.clientHeight <= 1;
const syncScrollFollow = (box) => {
  const following = followingLatest();
  box.classList.toggle('follow-latest', following);
  return following;
};
/* The pane's CSS opts every programmatic scroll into a smooth animation, but a
   pin must land at once: an animated pin fired scroll events the whole way,
   each one reading as "the user scrolled up" — so long jumps (a reload, a
   regenerate of a long chat) switched the follow off mid-flight and stranded
   the view above the end. The inline override wins over the stylesheet. */
const writeThreadTop = (box, top) => {
  box.style.scrollBehavior = 'auto';
  box.scrollTop = top;
  writtenThreadTop = box.scrollTop;
  box.style.scrollBehavior = '';
};
const pinToBottom = (box) => {
  if (syncScrollFollow(box)) writeThreadTop(box, box.scrollHeight);
};
const setStickToBottom = (v) => {
  if (!v) gliding = 0;
  stickToBottom = v;
  syncScrollFollow($('thread'));
};

/* Scroll-to-latest: the round chip above the composer shows whenever the
   thread sits scrolled up from its end, and a click glides back down. While
   the glide is in flight the scroll handler keeps the pin (a stream growing
   the thread mid-glide would otherwise read as "user scrolled up" and unpin
   it, leaving the button back on screen), and the chip stays hidden. */
let gliding = 0; // timestamp until which the smooth scroll-to-bottom is still settling
const syncScrollBtn = () => $('scrollDown').classList.toggle('hidden', atBottom($('thread')) || Date.now() < gliding);
const turnNavigation = createTurnNavigation($('thread'), (turn) => {
  const box = $('thread');
  gliding = 0;
  setStickToBottom(false);
  turn.tabIndex = -1;
  turn.focus({ preventScroll: true });
  const top = box.scrollTop + turn.getBoundingClientRect().top - box.getBoundingClientRect().top - 12;
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
  box.scrollTo({ top, behavior });
}, saveChats);
$('scrollDown').onclick = () => {
  const box = $('thread');
  setStickToBottom(true);
  box.querySelectorAll('details.run.live[open]').forEach(followLatestThinking);
  gliding = Date.now() + 1000; // a smooth scroll lands well inside this window
  syncScrollBtn();
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
};
$('thread').addEventListener('scroll', () => {
  const box = $('thread');
  // A queued scroll event from a rebuild or pin is not a reader scroll.
  if (box.scrollTop !== writtenThreadTop) {
    writtenThreadTop = null;
    if (Date.now() >= gliding) {
      const wasFollowing = stickToBottom;
      setStickToBottom(atBottom(box));
      if (!wasFollowing && stickToBottom) box.querySelectorAll('details.run.live[open]').forEach(followLatestThinking);
    }
  }
  syncScrollBtn();
  turnNavigation.sync();
});
$('thread').addEventListener('click', (e) => {
  const summary = e.target.closest('details.run.live > summary');
  if (!summary || summary.parentElement.open || e.defaultPrevented) return;
  // Opening a log while reading must never opt the reader back into follow.
  if (!followingLatest()) return;
  gliding = 0;
  const run = summary.parentElement;
  e.preventDefault();
  run.open = true;
  followLatestThinking(run);
  pinToBottom($('thread'));
});

// Only automatically opened blocks are closed when a new round starts. A
// block touched by the reader belongs to them and stays in their chosen state.
const followedThinking = new WeakMap();
const thinkingPinnedTop = new WeakMap();
const openLiveThinking = '.run.live[open] .thinking[open] > :is(pre, .tmd)';
$('thread').addEventListener('wheel', (event) => {
  if (event.deltaY >= 0) return;
  const content = event.target.closest(openLiveThinking);
  if (content?.scrollTop > 0 || $('thread').scrollTop > 0) setStickToBottom(false);
}, { passive: true });
$('thread').addEventListener('scroll', (event) => {
  const content = event.target;
  if (!content.matches(openLiveThinking) || content.scrollTop === thinkingPinnedTop.get(content)) return;
  thinkingPinnedTop.delete(content);
  if (!atBottom(content)) setStickToBottom(false);
  else if (followedThinking.get(content.closest('.run')) === content.parentElement && atBottom($('thread'))) {
    setStickToBottom(true);
  }
}, { capture: true, passive: true });

function followLatestThinking(run) {
  if (!run?.open || !followingLatest()) return;
  const latest = [...run.querySelectorAll('.run-inner > .thinking')].at(-1);
  const previous = followedThinking.get(run);
  if (previous && previous !== latest && !previous.dataset.readerTouched) previous.open = false;
  if (latest && latest !== previous) {
    if (!latest.dataset.readerTouched) latest.open = true;
    followedThinking.set(run, latest);
  }
  const content = latest?.querySelector('pre, .tmd');
  if (content && latest.open) {
    content.scrollTop = content.scrollHeight;
    thinkingPinnedTop.set(content, content.scrollTop);
  }
}
$('thread').addEventListener('click', (e) => {
  const summary = e.target.closest('details.run.live .thinking > summary');
  if (summary) summary.parentElement.dataset.readerTouched = '1';
});

/* Late layout — media hydrating out of the store, inline images decoding,
   fonts landing, the canvas pane opening — grows the thread after the pin was
   applied, and nothing else fires while it does. While the pin holds, walk the
   view back down as the content expands: a reloaded or regenerated long chat
   then still lands on the latest message instead of drifting up as the cards
   above the view fill in (the quiet seconds before the first token are exactly
   when that bites). */
const rePin = () => { pinToBottom($('thread')); syncScrollBtn(); turnNavigation.sync(); };
const growWatch = new ResizeObserver(rePin);
const watchThread = (inner) => {
  growWatch.disconnect();
  growWatch.observe($('thread'));   // the pane itself: window resize, canvas open/close, keyboard
  if (inner) growWatch.observe(inner);
};
growWatch.observe($('thread'));

/* The bubble currently being streamed is mounted once and then kept. A repaint
   of the thread — a display setting committed, a chat switch and back — moves
   that very node into the fresh thread instead of building a new one from
   history: rebuilding would leave the running stream writing into a detached
   node, so the chat looked frozen (or empty) until the turn happened to end. */
const liveMounts = new Map();
const releaseLiveMount = (id) => liveMounts.delete(id);
/* A response that is still arriving — live in this tab, or mirrored from the
   tab that is running the turn. Rendered unfolded, the way it streams. */
const liveNow = (m) => busy || !!m?.remoteLive;

/* The newest assistant turn of the open chat — the only one with anything to
   carry on from, so the only one wearing the Continue button. A turn that is
   still streaming (here, or mirrored from the tab running it) is mid-answer
   rather than stopped, so it is not offered either. */
function isLastAssistant(m) {
  if (busy || !m || m.role !== 'assistant' || m.remoteLive || m.canvasEdit) return false;
  return chat()?.messages.at(-1)?.id === m.id;
}


/* ------------------------------- rendering ------------------------------- */
let searched = '';
let searchMatches = new Set();
let searchTimer;
function renderChatList() {
  const box = $('chatList');
  box.innerHTML = '';
  const q = ($('chatSearch')?.value || '').trim().toLowerCase();
  if (serverMode() && q !== searched) {
    searched = q;
    searchMatches = new Set();
    clearTimeout(searchTimer);
    if (q) searchTimer = setTimeout(async () => {
      try {
        const result = await api('chats?q=' + encodeURIComponent(q));
        if (searched !== q) return;
        searchMatches = new Set(result.chats.map(({ id }) => id));
        renderChatList();
      } catch { /* Keep the matches already available in the sidebar. */ }
    }, 150);
  }
  for (const c of chats) {
    // sidebar search: match the title or any message text
    if (q && !searchMatches.has(c.id) && !(c.title || '').toLowerCase().includes(q)
      && !(c.messages || []).some((m) => (m.content || '').toLowerCase().includes(q))) continue;
    const el = document.createElement('div');
    el.className = 'chat-item' + (c.id === activeId ? ' active' : '');
    const t = document.createElement('button'); t.type = 'button'; t.className = 't'; t.textContent = c.title || 'Untitled chat';
    if (c.id === activeId) t.setAttribute('aria-current', 'true');
    t.onclick = () => { switchChat(c.id); closeMobileSidebar(); };
    const d = document.createElement('button'); d.className = 'del'; d.textContent = '✕'; d.title = 'Delete chat';
    d.onclick = (e) => { e.stopPropagation(); deleteChat(c.id); };
    el.append(t);
    if (running(c.id) || isRemoteRunning(c.id)) {
      const indicator = document.createElement('span');
      indicator.className = 'chat-running';
      indicator.title = 'Answer in progress';
      indicator.setAttribute('role', 'img');
      indicator.setAttribute('aria-label', 'Answer in progress');
      indicator.innerHTML = '<i class="ri-loader-4-line" aria-hidden="true"></i>';
      el.append(indicator);
    }
    el.append(d);
    box.appendChild(el);
  }
  if (!box.children.length) {
    const el = document.createElement('div');
    el.className = 'chat-empty';
    el.textContent = q ? 'No chats match.' : 'No chats yet.';
    box.appendChild(el);
  }
}

/* A turn: one user message plus everything the model did after it. The wrapper
   keeps the question and its reply in one block, so live work mounts into the
   turn it belongs to. */
function startTurn(inner, after = null) {
  const turn = document.createElement('div');
  turn.className = 'turn';
  after ? inner.insertBefore(turn, after) : inner.appendChild(turn);
  return turn;
}
/* The container for a bubble joining the live turn: the last turn in the thread
   (the context bar may be inserted earlier at the omission boundary). */
const liveTurn = (inner) => [...inner.querySelectorAll(':scope > .turn')].pop()
  || startTurn(inner, inner.querySelector('.ctx-bar'));

function earlierTurnsButton(c, box) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost load-earlier-turns';
  button.textContent = 'Load up to ' + CHAT_PAGE_TURNS + ' earlier turns';
  button.onclick = async () => {
    button.disabled = true;
    try {
      if (!await loadOlderChatTurns(c) || chat() !== c) return;
      const visible = box.querySelector('.msg');
      const anchor = visible?.getBoundingClientRect().top;
      setStickToBottom(false);
      renderThread();
      if (anchor != null) {
        const replacement = box.querySelector('[data-mid="' + CSS.escape(visible.dataset.mid) + '"]');
        if (replacement) box.scrollTo({ top: box.scrollTop + replacement.getBoundingClientRect().top - anchor, behavior: 'instant' });
      }
    } catch (error) {
      if (chat() === c) toast(error.message, 'err');
    } finally { button.disabled = false; }
  };
  return button;
}

function showContext(c, selection) {
  openContextPanel(c, selection, {
    onChange: (item) => { if (chat() === item) renderThread(); },
    async findSource(item, id, round) {
      if (chat() !== item) return null;
      const find = () => $('thread').querySelector('[data-mid="' + CSS.escape(id) + '"]');
      let target = find();
      if (!target && chatHistoryOffset(item)) {
        while (!item.messages.some((message) => message.id === id) && chatHistoryOffset(item)) {
          if (!await loadOlderChatTurns(item) || chat() !== item) break;
        }
        if (chat() !== item) return null;
        setStickToBottom(false);
        renderThread();
        target = find();
      }
      if (!target) return null;
      setStickToBottom(false);
      if (target.matches('.steering-item')) {
        target.closest('.run').open = true;
        target.closest('.tools')?.setAttribute('open', '');
        target.open = true;
      }
      if (round != null) {
        const marker = target.querySelector('[data-round-index="' + round + '"], [data-context-round="' + round + '"]');
        if (marker) {
          const fold = marker.closest('.run');
          if (fold) fold.open = true;
          marker.tabIndex = -1;
          return marker;
        }
      }
      target.tabIndex = -1;
      return target;
    },
  });
}

function contextLink(label, id, key, round, chatId) {
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'ghost sm context-link';
  link.textContent = label;
  link.setAttribute('aria-haspopup', 'dialog');
  link.onclick = () => {
    const current = chat();
    if (current && (!chatId || current.id === chatId)) showContext(current, { id, key, round });
  };
  if (round != null) link.dataset.contextRound = round;
  return link;
}

function captureReadingPosition(box, inner) {
  const viewport = box.getBoundingClientRect();
  const firstVisible = (selector) => [...inner.querySelectorAll(selector)].find((node) => {
    const rect = node.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
  });
  const thinking = firstVisible('.run[open] .thinking[open][data-thinking-round]');
  const message = thinking?.closest('[data-mid]') || firstVisible('.msg[data-mid], .assistant-continuation[data-mid]');
  const anchor = thinking?.querySelector('pre, .tmd') || message;
  return {
    top: box.scrollTop,
    id: message?.dataset.mid,
    round: thinking?.dataset.thinkingRound,
    offset: anchor ? anchor.getBoundingClientRect().top - viewport.top : 0,
  };
}

function restoreReadingPosition(box, inner, position) {
  const message = position.id && inner.querySelector(`[data-mid="${CSS.escape(position.id)}"]`);
  const anchor = position.round == null ? message
    : message?.querySelector(`.thinking[data-thinking-round="${CSS.escape(position.round)}"] > :is(pre, .tmd)`);
  const top = anchor
    ? box.scrollTop + anchor.getBoundingClientRect().top - box.getBoundingClientRect().top - position.offset
    : position.top;
  if (Math.abs(box.scrollTop - top) > 0.5) writeThreadTop(box, top);
  else writtenThreadTop = box.scrollTop;
}

// Switching busy state reveals round headings even before the next repaint.
export function setRunActive(active) {
  if (document.body.classList.contains('run-active') === active) return;
  const box = $('thread');
  const inner = box.firstElementChild;
  const position = inner && !followingLatest() && captureReadingPosition(box, inner);
  document.body.classList.toggle('run-active', active);
  if (position) restoreReadingPosition(box, inner, position);
  else pinToBottom(box);
}

// Keep players connected during a redraw. Ordinary DOM removal pauses playback.
function replaceThread(box, previous, inner) {
  if (!previous?.dataset.chatId || previous.dataset.chatId !== inner.dataset.chatId ||
      !previous.querySelector('audio, video')) {
    box.replaceChildren(inner);
    return;
  }
  const selector = '.media-slot, .md-media, audio:not(.media-slot audio), video:not(.media-slot video)';
  const key = node => {
    const mid = node.closest('[data-mid]')?.dataset.mid;
    const type = node.classList.contains('media-slot') ? 'tool' : node.dataset.media ? 'markdown' : node.localName;
    return mid && JSON.stringify([mid, type, node.dataset.media || node.getAttribute('src')]);
  };
  const slots = new Map();
  for (const node of inner.querySelectorAll(selector)) {
    const id = key(node);
    if (!slots.has(id)) slots.set(id, []);
    slots.get(id).push(node);
  }
  box.append(inner);
  for (const node of previous.querySelectorAll(selector)) {
    const id = key(node);
    const target = id && slots.get(id)?.shift();
    const player = node.matches('audio, video') ? node : node.querySelector('audio, video');
    if (!target || !player || player.paused) continue;
    if (target.parentNode.moveBefore) target.parentNode.moveBefore(node, target);
    else {
      target.before(node);
      player.play().catch(() => {});
    }
    target.remove();
  }
  previous.remove();
}

function renderThread() {
  const box = $('thread');
  const c = chat();
  const liveMount = liveMounts.get(c?.id);
  const previous = box.firstElementChild;
  // Live updates rebuild the thread, so carry over the open folds for this chat.
  const openRuns = new Map();
  const openSteering = new Set();
  const thinkingScrolls = new Map();
  let readingPosition;
  if (c && previous?.dataset.chatId === c.id) {
    if (!followingLatest()) readingPosition = captureReadingPosition(box, previous);
    for (const run of previous.querySelectorAll(':is(.msg.assistant, .assistant-continuation) > .msg-body > details.run[open]')) {
      const thinking = new Map();
      for (const block of run.querySelectorAll(':scope > .run-inner > .thinking[data-thinking-round]')) {
        const round = block.dataset.thinkingRound;
        const prior = thinking.get(round);
        const scroll = block.open ? block.querySelector('pre, .tmd')?.scrollTop : prior?.scroll;
        thinking.set(round, {
          open: block.open || prior?.open, touched: block.dataset.readerTouched || prior?.touched,
          followed: followedThinking.get(run) === block, scroll,
        });
      }
      openRuns.set(run.parentElement.parentElement.dataset.mid, { thinking, live: run.classList.contains('live') });
    }
    for (const card of previous.querySelectorAll('.steering-item[open]')) openSteering.add(card.dataset.mid);
  }

  const older = chatHistoryOffset(c) > 0;
  if (!c || (!c.messages.length && !older)) {
    box.innerHTML = `<div class="empty">
      <h1>What can I do for you?</h1>
      <p>Attach images, audio, video, PDFs or text files, and let MCP tools reach outside the browser.</p>
    </div>`;
    const runningChats = chats.filter(({ id }) => running(id) || isRemoteRunning(id));
    if (runningChats.length) {
      const links = document.createElement('div');
      links.className = 'sugs';
      links.setAttribute('aria-label', 'Running chats');
      for (const { id, title } of runningChats) {
        const link = document.createElement('button');
        link.type = 'button';
        link.textContent = 'Open running chat: ' + (title || 'Untitled chat');
        link.onclick = () => switchChat(id);
        links.append(link);
      }
      box.querySelector('.empty').prepend(links);
    }
    watchThread(null);
    turnNavigation.render(c, null);
    syncScrollBtn();
    return;
  }

  const inner = document.createElement('div');
  inner.className = 'thread-inner';
  inner.dataset.chatId = c.id;
  if (older) inner.appendChild(earlierTurnsButton(c, box));
  // turns covered by the context summary stay visible but dimmed
  const upto = checkpointIndex(c);
  const dimmed = new Set(upto >= 0 ? c.messages.slice(0, upto + 1).map((m) => m.id) : []);
  const summarized = strippedMessageIds(c);
  const wholeOf = (m) => (dimmed.has(m.id) && c.summary) || (summarized.has(m.id) && c.strippedSummary?.text) ? 'summary'
    : dimmed.has(m.id) || summarized.has(m.id) || m.contextStripped ? 'omitted' : null;
  const mode = requestPrefs(c).compactMode;
  const summaryNumbers = contextSummaryNumbers(c, mode, upto, summarized);
  let reusedLive = false;
  let turn = null;
  let steeringOwner = null;
  let lastOmittedTurn = null;
  const messages = displayMessages(c);
  const canJoinReply = (m) => m?.role === 'assistant' && !m.canvasEdit && !startsChatTurn(m);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const steerings = [];
    while (m.role === 'assistant' && !m.canvasEdit && messages[i + 1]?.steering) steerings.push(messages[++i]);
    const cards = steerings.map((item) => steeringItem(item, wholeOf(item), openSteering.has(item.id)));
    // a user message opens a turn; everything after it belongs to that turn
    const startsTurn = startsChatTurn(m);
    if (!turn || startsTurn) turn = startTurn(inner);
    const owner = canJoinReply(m) ? steeringOwner : null;
    const reuse = liveMount?.msgId === m.id && !cards.length;
    const whole = wholeOf(m);
    const summaryKey = dimmed.has(m.id) && c.summary ? 'checkpoint'
      : summarized.has(m.id) && c.strippedSummary?.text ? 'stripped' : 'rounds:' + m.id;
    const el = reuse ? liveMount.node : renderMessage(serverLiveMessage(c.id, m), mode, whole, c.id, cards, summaryNumbers.get(summaryKey));
    for (const card of el.querySelectorAll('.steering-item')) {
      if (openSteering.has(card.dataset.mid)) card.open = true;
    }
    if (reuse) updateSummaryBadge(el.querySelector('.msg-head'), m, mode, whole);
    if (reuse) reusedLive = true;
    const previousRun = openRuns.get(m.id);
    if (previousRun) {
      const run = el.querySelector(':scope > .msg-body > details.run');
      if (run && !(previousRun.live && !run.classList.contains('live') && followingLatest())) {
        run.open = true;
        for (const block of run.querySelectorAll(':scope > .run-inner > .thinking[data-thinking-round]')) {
          const state = previousRun.thinking.get(block.dataset.thinkingRound);
          if (!state) continue;
          block.open = state.open;
          if (state.followed) followedThinking.set(run, block);
          if (state.touched) block.dataset.readerTouched = state.touched;
          const content = state.open && block.querySelector('pre, .tmd');
          if (content && state.scroll != null) thinkingScrolls.set(content, state.scroll);
        }
      }
    }
    el.classList.toggle('compacted', dimmed.has(m.id) || summarized.has(m.id));
    if (m.role === 'assistant') {
      el.classList.toggle('assistant-continuation', !!owner);
      el.classList.toggle('msg', !owner);
      el.classList.toggle('assistant', !owner);
    }
    if (owner) {
      owner.classList.add('assistant-joined');
      owner.appendChild(el);
    } else turn.appendChild(el);
    steeringOwner = cards.length ? owner || el : null;
    if ([m, ...steerings].some((item) => item.contextStripped || summarized.has(item.id))) lastOmittedTurn = turn;
    if (m.id === c.summaryTo || steerings.some((item) => item.id === c.summaryTo)) {
      const dividerParent = steeringOwner && canJoinReply(messages[i + 1]) ? steeringOwner : turn;
      dividerParent.appendChild(ctxDivider(c));
    }
  }
  // the streamed message is gone (the turn was deleted): stop holding its node
  if (!reusedLive && liveMount) releaseLiveMount(c.id);
  const bar = omittedContextBar(c);
  if (bar) {
    if (lastOmittedTurn) lastOmittedTurn.after(bar);
    else inner.insertBefore(bar, inner.querySelector(':scope > .turn'));
  }
  const overflowAnchor = box.style.overflowAnchor;
  if (readingPosition) box.style.overflowAnchor = 'none';
  replaceThread(box, previous, inner);
  for (const [content, scroll] of thinkingScrolls) {
    content.scrollTop = scroll;
    thinkingPinnedTop.set(content, content.scrollTop);
  }
  watchThread(inner);
  inner.querySelectorAll('details.run.live[open]').forEach(followLatestThinking);
  turnNavigation.render(c, inner);
  renderTokenHint();
  if (readingPosition) {
    restoreReadingPosition(box, inner, readingPosition);
    box.style.overflowAnchor = overflowAnchor;
  } else pinToBottom(box);
  syncScrollBtn();
}

function renderLiveProgress(chatId, msgId) {
  const box = $('thread');
  const inner = box.firstElementChild;
  const c = chat();
  if (!msgId || c?.id !== chatId || inner?.dataset.chatId !== chatId) return false;
  const saved = c.messages.at(-1);
  const node = inner.querySelector(`[data-mid="${CSS.escape(msgId)}"]`);
  const body = node?.querySelector(':scope > .msg-body');
  const view = roundViews.get(body);
  if (saved?.id !== msgId || !view) return false;
  const m = serverLiveMessage(chatId, saved);
  if (!m.remoteLive || view.frame !== liveReplyFrame(m)) return false;
  paintRounds(body, m, requestPrefs(c).compactMode, view.whole, [], view.summaryNumber);
  rePin();
  return true;
}

/* The divider under a compacted block: the originals are still in the chat, they
   are just replaced by the summary in what gets sent. */
function ctxDivider(c) {
  const el = document.createElement('div');
  el.className = 'ctx-divider';
  const label = document.createElement('span');
  label.className = 'lbl';
  label.textContent = `↑ summarised for context${c.summaryAt ? ' · ' + new Date(c.summaryAt).toLocaleString() : ''}`;
  const btn = document.createElement('button');
  btn.className = 'ghost';
  btn.textContent = 'Clear summary';
  btn.title = 'Send the full history again (the summary is discarded)';
  btn.onclick = () => {
    delete c.summary; delete c.summaryTo; delete c.summaryAt; delete c.strippedSummary;
    for (const m of c.messages) delete m.contextStripped;
    saveChats(); renderThread(); renderHints(); toast('Summary cleared — full history is sent again.');
  };
  el.append(label, contextLink('View summary', c.summaryTo, 'checkpoint'), btn);
  return el;
}

/* One compact handler for all three triggers (hint-bar button, thread bar,
   meter popover button). Never gated on a token estimate: being able to
   compact on demand is the escape hatch for when the estimate is wrong. */
const compacting = new WeakSet();
async function doCompact(c, btn = null) {
  if (!c || compacting.has(c)) return;
  if (isRemoteRunning(c.id) || serverManagedRun(c.id)) {
    toast('Wait for the current turn to finish before compacting manually.', 'warn');
    return;
  }
  compacting.add(c);
  const prevHtml = btn?.innerHTML;
  if (btn) { btn.textContent = 'Compacting…'; btn.disabled = true; }
  let ok = false;
  try {
    // the probes count the whole request, tools included
    const p = prov(c);
    const caps = capsOf(p);
    const tools = caps.tools ? [...activeTools(c)] : [];
    const prefs = requestPrefs(c);
    if (caps.tools && prefs.compactMode === 'submit') tools.push(submissionToolFor(requiresSpeech(prefs)));
    ok = await compact(c, p, { tools, activeTurn: running(c.id), manual: true });
    if (ok && serverMode() && !await flushServerChats(false, c.id)) throw new Error('The compacted context could not be saved.');
    if (ok) {
      const next = await peekAsync(c, p, tools).catch(() => peek(c, p, tools));
      toast(`Compacted context. Next prompt ${next.exact ? 'count' : 'estimate'}: ${next.used.toLocaleString()} tokens.`);
    }
  } catch (error) {
    toast(error.message, 'err');
    return;
  } finally {
    if (btn && prevHtml != null) { btn.innerHTML = prevHtml; btn.disabled = false; }
    compacting.delete(c);
  }
  if (chat() === c) {
    if (ok && !busy) renderThread();
    renderHints();
  }
  if (!ok) notify('No additional context was compacted.', 'warn', { id: 'compact-' + c.id, title: 'Context unchanged' });
}

/* The hint-bar Compact button: always visible and in reach, no threshold
   involved — the estimate can run low, so the user must be able to compact
   whenever they judge the chat too big. Never gated on turn count either: a
   single tool-heavy turn can fill the whole window, and intra-turn compaction
   collapses its earlier rounds. Disabled only while a compaction runs or the
   chat is empty. */
function renderCompactBtn() {
  const btn = $('btnCompact');
  const c = chat();
  const has = !!c?.messages?.length;
  btn.classList.remove('hidden');
  btn.disabled = compacting.has(c) || !has;
  btn.title = has
    ? 'Summarise older tool work; omit oldest user/assistant turns if needed to fit. Omitted turns remain visible and can be restored.'
    : 'Send a message first — compaction summarises older turns.';
  btn.onclick = () => doCompact(chat());
  const context = $('btnContext');
  context.disabled = !has && !chatHistoryOffset(c);
  context.onclick = () => showContext(chat());
}

function omittedContextBar(c) {
  const summaryIndex = c.summaryTo ? c.messages.findIndex((m) => m.id === c.summaryTo) : -1;
  const replayMessages = c.messages.slice(summaryIndex + 1);
  const omittedMessages = replayMessages.filter((m) => m.contextStripped);
  const omittedTurns = omittedMessages.filter((m) => m.role === 'user' && !m.steering);
  if (!omittedTurns.length && !c.strippedSummary) return null;
  const el = document.createElement('div');
  el.className = 'ctx-bar';
  const txt = document.createElement('span');
  txt.textContent = c.strippedSummary ? 'Older turns summarized for context.'
    : `${omittedTurns.length} older turn${omittedTurns.length === 1 ? '' : 's'} omitted from context.`;
  const btn = document.createElement('button');
  btn.className = 'ghost';
  btn.textContent = 'Restore turns';
  btn.title = 'Send the omitted user and assistant messages again in future requests';
  btn.onclick = () => {
    delete c.strippedSummary;
    for (const m of omittedMessages) delete m.contextStripped;
    saveChats();
    if (busy) { el.remove(); renderHints(); }
    else renderThread();
    toast('Omitted turns restored to context.');
  };
  el.append(txt, contextLink('View context', null, c.strippedSummary?.text ? 'stripped' : 'omitted'));
  if (c.strippedSummary?.text) {
    const edit = document.createElement('button');
    edit.className = 'ghost';
    edit.textContent = 'Edit summary';
    edit.onclick = () => {
      const original = c.strippedSummary;
      if (!original) return;
      openSummaryDialog('Stripped turns summary', original.text, text => {
        if (c.strippedSummary !== original) return 'The summary changed. Close this dialog and reopen it to edit the latest version.';
        c.strippedSummary = { ...original, text };
        saveChats();
        renderHints();
      });
    };
    el.append(edit);
  }
  el.append(btn);
  return el;
}

function openSummaryDialog(title, text, save) {
  const dialog = document.createElement('dialog');
  dialog.className = 'context-summary-dialog';
  dialog.setAttribute('aria-label', title);
  const form = document.createElement('form');
  form.method = 'dialog';
  const heading = document.createElement('h2');
  heading.textContent = title;
  const content = document.createElement(save ? 'textarea' : 'div');
  content.className = 'context-summary-content';
  if (save) {
    content.value = text;
    content.required = true;
    content.setAttribute('aria-label', title);
    content.oninput = () => content.setCustomValidity('');
    content.autofocus = true;
  } else {
    content.textContent = text;
    content.tabIndex = 0;
  }
  const actions = document.createElement('div');
  actions.className = 'context-summary-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'ghost';
  close.textContent = save ? 'Cancel' : 'Close';
  close.onclick = () => dialog.close();
  actions.append(close);
  if (save) {
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'primary';
    submit.textContent = 'Save';
    actions.append(submit);
    form.onsubmit = event => {
      event.preventDefault();
      const updated = content.value.trim();
      const error = updated ? save(updated) : 'Enter a summary before saving.';
      if (error) {
        content.setCustomValidity(error);
        content.reportValidity();
      } else dialog.close();
    };
  }
  form.append(heading, content, actions);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

/* Use the same count as the composer without rebuilding the streaming turn. */
function paintContextWarning(c, s) {
  const inner = $('thread').querySelector('.thread-inner');
  if (!inner) return;
  let warning = inner.querySelector(':scope > .ctx-warning');
  const threshold = Math.floor(s.window * (Number(requestPrefs(c).compactAt) || 85) / 100);
  if (!c || !s.window || s.used < threshold || c.summary || inner.querySelector(':scope > .ctx-bar:not(.ctx-warning)')) {
    warning?.remove();
    return;
  }
  if (!warning) {
    warning = document.createElement('div');
    warning.className = 'ctx-bar ctx-warning';
    const button = document.createElement('button');
    button.className = 'ghost';
    button.textContent = 'Compact now';
    button.onclick = () => doCompact(c, button);
    warning.append(document.createElement('span'), button);
    inner.appendChild(warning);
  }
  const label = `Context is at ${s.pct}% of the ${fmtTok(s.window)}-token window.`;
  if (warning.firstElementChild.textContent !== label) warning.firstElementChild.textContent = label;
}

// The composer hint becomes a live meter of what the next request would cost.
function renderTokenHint() {
  renderCompactBtn(); // piggybacks on every refresh point of the hint bar; no window needed
  const c = chat();
  const p = prov();
  const tools = capsOf(p).tools ? activeTools() : [];
  paintTokenHint(c, peek(c, p, tools));   // instant: exact if already counted, estimate otherwise
  // then the provider's own count, if it has one — only once this provider+model
  // has been actually sent to (see context.js): counting preloads the model on
  // llama.cpp-style servers, and a load the user never asked for blocks the
  // server exactly when they are switching models
  if (c && !busy && !isRemoteRunning(c.id)) refreshTokenHint(c, p, tools);
  else hintSeq++;
}

/* Ask the provider to count the next request exactly (llama.cpp-style
   input_tokens); repaint only if that landed a number. A newer render or
   refresh supersedes whatever this one was still waiting for. */
let hintSeq = 0;
async function refreshTokenHint(c, p, tools) {
  const seq = ++hintSeq;
  try {
    const s = await peekAsync(c, p, tools);
    if (seq === hintSeq && chat() === c && !busy && !isRemoteRunning(c.id) && s?.exact) paintTokenHint(c, s);
  } catch { /* the synchronous paint stands */ }
}

function paintCompactionProgress(c, target = localCompactionTarget(c)) {
  const inner = $('thread').querySelector('.thread-inner');
  if (!c || chat() !== c || inner?.dataset.chatId !== c.id) return;
  let status = inner.querySelector(':scope > .compaction-progress');
  if (!target) {
    status?.remove();
    return;
  }
  if (!status) {
    status = document.createElement('div');
    status.className = 'compaction-progress';
    status.setAttribute('role', 'status');
    inner.appendChild(status);
  }
  const label = 'Compacting ' + target + '…';
  if (status.textContent !== label) status.textContent = label;
}

function paintTokenHint(c, s) {
  paintCompactionProgress(c, s.compactionTarget);
  paintContextWarning(c, s);
  const el = $('tokenHint');
  const msgs = `${c?.messages.length || 0} messages`;
  if (!s.window) { el.textContent = msgs; el.className = ''; el.title = 'No context window known for this model — set one in Settings → General.'; el.onclick = null; el.style.cursor = ''; return; }
  if (s.pending) {
    el.textContent = s.compacting ? 'Compacting context…' : 'Preparing prompt…';
    el.className = '';
    el.title = 'The server has yet to report context for this round.';
    el.onclick = null;
    el.style.cursor = '';
    $('ctxPop').classList.add('hidden');
    return;
  }
  hintSnap = c; // the breakdown popover re-peeks from the live chat when it opens
  const label = s.hosted ? 'Current prompt' : !s.live && c ? 'Next prompt' : '';
  const status = s.compacting ? 'Compacting context…' : label || msgs;
  // The message count is its own span so the phone layout can fold it away and
  // keep the used/total ratio — the part the meter exists for — in view. The
  // wheel carries the same ratio for the eye: hover shows the tooltip, click
  // opens the full breakdown.
  el.replaceChildren(
    wheelNode(s.pct),
    Object.assign(document.createElement('span'), { className: 't-msgs', textContent: `${status} · ` }),
    `${fmtTok(s.used)}/${fmtTok(s.window)} (${s.pct}%)`,
  );
  if (s.stripped) el.append(Object.assign(document.createElement('span'), { className: 't-trim', textContent: ` · ${s.stripped} trimmed` }));
  el.className = s.pct >= 90 ? 'over' : s.pct >= (Number(requestPrefs(c).compactAt) || 85) ? 'warn' : '';
  el.onclick = (e) => { e.stopPropagation(); toggleCtxPop(); };
  el.style.cursor = 'pointer';
  if (!$('ctxPop').classList.contains('hidden')) paintCtxPop(c); // keep the open breakdown fresh
  const cal = scaleFactor(c?.id);
  const live = s.live ? ' Auto-compact checks the next prompt between rounds.' : '';
  // What the provider can reuse of the cached prefill: the fingerprint of the
  // previous send (see cacheStats in context.js). A small "kept" while the
  // meter reads mid-window is the signature of a rewritten prefix — strip caps
  // or a compact fold — and explains a full re-read in the server's log.
  const cache = s.cache && s.cache.kept >= 0
    ? s.cache.kept >= s.cache.total
      ? ' The prefix is unchanged since the last send, so the server can reuse its cached prefill.'
      : ` Only the first ${s.cache.kept} of ${s.cache.total} messages (~${fmtTok(s.cache.reuse)} tokens) match the previous send — from message ${s.cache.kept + 1} the server re-reads.${s.compacted ? ' The compact rewrote the prefix.' : ''}${s.stripped ? ' Trimming rewrote an old message.' : ''}`
    : '';
  const how = s.exact
    ? 'Based on token counts from the provider.'
    : cal !== 1 ? `Estimate is calibrated ×${cal.toFixed(2)} against real usage.` : '';
  const usage = s.live ? label ? `for the ${label.toLowerCase()}` : 'for the current prompt and streaming reply' : 'for the next request';
  const lastPrompt = s.live ? null : lastHostedPrompt(c);
  const previous = lastPrompt == null ? '' : ` Last prompt sent: ${lastPrompt.toLocaleString()} tokens.`;
  el.title = `${s.used} tokens ${s.exact ? 'counted exactly' : 'estimated'} ${usage}, ${fmtTok(s.limit)} usable of a ${fmtTok(s.window)} window (max_tokens is held back).${previous}${how ? ' ' + how : ''}${cache}${live} Click for the full breakdown.`;
}

/* The meter's usage wheel: a 13px ring whose filled arc is the share of the
   window the next request would take. Colored with the meter's own class
   (warn / over via currentColor), so it shifts with the thresholds. */
function wheelNode(pct) {
  const NS = 'http://www.w3.org/2000/svg';
  const C = 2 * Math.PI * 6;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ctx-wheel');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('aria-hidden', 'true');
  for (const [cls, attrs] of [
    ['wheel-track', { cx: 8, cy: 8, r: 6 }],
    ['wheel-ring', { cx: 8, cy: 8, r: 6, 'stroke-dasharray': C.toFixed(1), 'stroke-dashoffset': (C * (1 - Math.min(Math.max(pct, 0), 100) / 100)).toFixed(1), transform: 'rotate(-90 8 8)' }],
  ]) {
    const circle = document.createElementNS(NS, 'circle');
    circle.setAttribute('class', cls);
    for (const [k, v] of Object.entries(attrs)) circle.setAttribute(k, String(v));
    svg.append(circle);
  }
  return svg;
}

/* Click-to-full: the meter's breakdown popover, laid out from a fresh peek of
   the live chat at the moment it opens (the meter's own paint may be a moment
   stale mid-stream). Contains the Compact trigger the meter used to carry. */
let hintSnap = null;
function toggleCtxPop() {
  const pop = $('ctxPop');
  const wasHidden = pop.classList.contains('hidden');
  closePops();
  if (!wasHidden || !paintCtxPop(hintSnap)) return;
  pop.classList.remove('hidden');
  anchorPop('ctxPop', 'tokenHint');
}

function paintCtxPop(c) {
  if (!c) return false;
  const p = prov(c);
  const s = peek(c, p, capsOf(p).tools ? activeTools(c) : []);
  if (!s.window || s.pending) return false;
  const cal = scaleFactor(c?.id);
  const rows = [
    [s.hosted ? 'Current prompt' : s.live ? 'Current prompt and reply' : 'Next request', `${s.used.toLocaleString()} / ${s.window.toLocaleString()} tokens (${s.pct}%)`],
    ['Usable', `${fmtTok(s.limit)} — max_tokens held back`],
    ['Messages', `${c.messages.length}${s.stripped ? ` · ${s.stripped} trimmed` : ''}`],
    ['Count', s.exact ? 'provider token count' : cal !== 1 ? `estimate, calibrated ×${cal.toFixed(2)}` : 'estimate'],
  ];
  const lastPrompt = lastHostedPrompt(c);
  if (!s.live && lastPrompt != null) rows.splice(1, 0, ['Last prompt sent', `${lastPrompt.toLocaleString()} tokens`]);
  if (s.cache && s.cache.kept >= 0) rows.push(['Prefix', s.cache.kept >= s.cache.total ? 'unchanged — cached prefill reusable' : `first ${s.cache.kept} of ${s.cache.total} messages reusable (~${fmtTok(s.cache.reuse)})`]);
  if (s.live && !s.hosted) rows.push(['Live', 'growing with the streamed reply']);
  const body = $('ctxPopBody');
  body.replaceChildren(
    ...rows.map(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'ctx-row';
      const kEl = document.createElement('span'); kEl.textContent = k;
      const vEl = document.createElement('span'); vEl.textContent = v;
      row.append(kEl, vEl);
      return row;
    }),
  );
  const btn = document.createElement('button');
  btn.className = 'ghost sm';
  btn.textContent = 'Compact now';
  btn.disabled = compacting || !c.messages.length;
  btn.onclick = async () => { btn.disabled = true; await doCompact(c, btn); closePops(); };
  body.append(btn);
  return true;
}

/* Tool results are folded into the assistant message that asked for them, so the
   thread shows one bubble per turn. Older chats stored them as separate messages. */
function displayMessages(c) {
  const out = [];
  for (const m of c.messages) {
    if (m.role === 'tool' && !m.steering) {
      const prev = out[out.length - 1];
      const tc = prev?.toolCalls?.find((t) => t.id === m.toolCallId);
      if (tc) { tc.result = m.content; tc.isError = m.isError; continue; }
      out.push({ ...m, role: 'toolmsg' });
      continue;
    }
    out.push(m);
  }
  return out;
}

/* A user bubble: plain text, or markdown when the turn asks for it — the
   global "user markdown" setting, or the message's own Format toggle (m.md).
   The plain path keeps its line breaks via .plain (white-space: pre-wrap) —
   without it the browser collapses them into one run-on line. */
function paintUserBody(el, m) {
  const asMd = m.md == null ? !!settings.userMarkdown : m.md;
  if (asMd) { el.classList.remove('plain'); el.innerHTML = md(m.content || ''); }
  else { el.classList.add('plain'); el.textContent = m.content || ''; }
}

function messageAction(icon, label, title, fn, cls = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = cls;
  button.title = title;
  button.innerHTML = `<i class="ri-${icon}" aria-hidden="true"></i><span class="sr-only">${label}</span>`;
  button.onclick = fn;
  return button;
}

const copyMessageAction = (m) => messageAction('file-copy-line', 'Copy', 'Copy text', () => {
  navigator.clipboard.writeText(m.content || '');
  toast('Copied.');
});

function editableMessageActions(m, wrap) {
  const isMd = () => m.md == null ? !!settings.userMarkdown : m.md;
  const fmtTitle = () => isMd() ? 'Rendering as markdown — click to show plain text' : 'Render this message as markdown';
  const fmt = messageAction('markdown-line', 'Format', fmtTitle(), () => {
    m.md = !isMd();
    saveChats();
    const bubble = wrap.querySelector('.content');
    if (bubble) paintUserBody(bubble, m);
    fmt.classList.toggle('on', isMd());
    fmt.title = fmtTitle();
  });
  fmt.classList.toggle('on', isMd());
  const edit = messageAction('pencil-line', 'Edit', 'Edit and re-run from here', () => editUserMessage(m));
  const remove = messageAction('delete-bin-line', 'Delete', 'Delete this turn and everything after it', () => {
    if (confirm('Delete this message and everything after it?')) deleteUserMessage(m.id);
  }, 'del');
  return [fmt, edit, remove];
}

function steeringItem(m, whole, open) {
  const card = document.createElement('details');
  card.className = 'tool-item steering-item';
  card.dataset.mid = m.id;
  card.open = open || !!settings.expandTools;

  const summary = document.createElement('summary');
  summary.className = 'tool-name';
  summary.innerHTML = '<code class="steering-label">Steering</code>';
  const preview = document.createElement('span');
  preview.className = 'tval';
  preview.textContent = firstLine(m.content) || (m.files || []).map((file) => file.name).join(', ');
  summary.appendChild(preview);

  const body = document.createElement('div');
  body.className = 'steering-body';
  const actions = document.createElement('div');
  actions.className = 'msg-head';
  if (whole) actions.appendChild(contextLink(contextLabels[whole], m.id));
  const act = document.createElement('span');
  act.className = 'act';
  act.append(copyMessageAction(m), ...editableMessageActions(m, card));
  actions.appendChild(act);
  const content = document.createElement('div');
  content.className = 'content';
  paintUserBody(content, m);
  body.append(actions, content);
  if (m.files?.length) body.appendChild(renderFiles(m.files));
  card.append(summary, body);
  return card;
}

function renderMessage(m, mode, whole = null, chatId = chat()?.id, steeringCards = [], summaryNumber) {
  const tool = m.role === 'toolmsg' || m.steering;
  const editable = m.role === 'user' || m.steering;
  const wrap = document.createElement('div');  wrap.className = 'msg ' + (tool ? 'tool' : m.role) + (m.canvasEdit ? ' canvas-edit' : '');
  wrap.dataset.mid = m.id;
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = tool ? '<i class="ri-tools-line"></i>' : m.role === 'user' ? '🙂' : '✦';

  const body = document.createElement('div');
  body.className = 'msg-body';

  const head = document.createElement('div');
  head.className = 'msg-head';
  const who = document.createElement('span'); who.className = 'who';
  who.textContent = m.steering ? 'Steering' : m.role === 'user' ? 'You' : tool ? 'tool · ' + (m.name || '') : 'Assistant';
  head.appendChild(who);
  updateSummaryBadge(head, m, mode, whole);
  if (m.canvasEdit) {
    const b = document.createElement('span');
    b.className = 'badge canvas'; b.textContent = '✎ canvas';
    b.title = 'You edited the canvas document — this turn is not sent until you send a message';
    head.appendChild(b);
  }
  if (m.remoteLive && !m.serverLive) {
    const b = document.createElement('span');
    b.className = 'badge hint';
    b.textContent = 'running in another tab';
    b.title = 'This response is streaming in another tab of this browser — it is mirrored here as it arrives.';
    head.appendChild(b);
  }
  if (m.role !== 'toolmsg') {
    const act = document.createElement('span'); act.className = 'act';
    act.append(copyMessageAction(m));
    if (m.role === 'assistant' && !m.remoteLive && messageSpeech(settings, m, chatId)) {
      const speak = messageAction('volume-up-line', 'Read aloud', 'Play or stop speech', async () => {
        const speech = messageSpeech(settings, m, chatId);
        if (!speech) return;
        speak.setAttribute('aria-busy', 'true');
        try { await playSpeech(speech.config, speech.input, speech); }
        catch (error) { toast(error.message, 'err'); }
        finally { speak.removeAttribute('aria-busy'); }
      });
      act.append(speak);
    }
    // a canvas edit was not asked of the model, so there is nothing to re-ask
    if (m.canvasEdit) {
      act.append(messageAction('delete-bin-line', 'Delete', 'Delete this canvas turn', () => deleteCanvasTurn(m.id), 'del'));
    } else if (editable) {
      act.append(...editableMessageActions(m, wrap));
    } else {
      act.append(messageAction('refresh-line', 'Regenerate', 'Regenerate', () => regenerate(m.id)));
      // Continue (what the old /continue command became): no user message is
      // added, the model just carries on from this turn — a cut-off answer, or
      // tool results it never got to answer. Only the newest turn wears it (see
      // isLastAssistant), and CSS hides it while a run is in flight
      // (body.run-active in thread.css).
      if (isLastAssistant(m) && !m.canvasEdit) {
        act.append(messageAction('arrow-go-forward-line', 'Continue', 'Continue from here — no new message, the model picks up where it left off (a fresh tool-round budget at the limit)', () => continueChat(), 'cont'));
      }
    }
    head.appendChild(act);
  }
  body.appendChild(head);

  if (m.files?.length) body.appendChild(renderFiles(m.files));
  if (m.runError) {
    const error = document.createElement('div');
    error.className = 'note';
    error.textContent = m.runError;
    body.appendChild(error);
  }

  if (m.role === 'toolmsg') {
    body.appendChild(toolItem({ name: m.name, args: '{}', result: m.content, isError: m.isError }, true));
  } else if (m.rounds?.length || m.remoteLive) {
    paintRounds(body, m, mode, whole, steeringCards, summaryNumber);
    // the tool loop hit its round limit here — the last tool results were never answered
    if (m.capped) body.appendChild(roundsCapNote(m.capped, isLastAssistant(m)));
    else if (m.awaiting) {
      body.appendChild(roundsCapNote(m.awaiting, isLastAssistant(m))); // page reloaded while the continue prompt was up
      // the live prompt is gone with the reload, so the run is genuinely parked:
      // keep saying so instead of leaving the chat looking idle
      notify('This chat stopped at its tool-round limit with tool results unanswered. Press Continue on this message.', 'wait', { id: 'rounds', title: `Waiting for you — ${m.awaiting} tool round${m.awaiting === 1 ? '' : 's'} used` });
    }
  } else if (m.canvasEdit && m.canvasDiff?.length) {
    // show the actual change, nothing else
    const content = document.createElement('div');
    content.className = 'content';
    const pre = document.createElement('div');
    pre.className = 'canvas-diff';
    const highlights = canvasDiffHighlights(m.canvasDiff);
    for (const [index, o] of m.canvasDiff.entries()) {
      const line = document.createElement('div');
      line.className = o.t === '+' ? 'd-add' : o.t === '-' ? 'd-del' : o.t === '…' ? 'd-gap' : 'd-ctx';
      const parts = highlights.get(index);
      const prefix = o.t + ' ';
      line.textContent = o.t === '…' ? '…' : parts ? prefix : prefix + o.l;
      for (const part of parts || []) {
        if (!part.changed) {
          line.append(part.text);
          continue;
        }
        const span = document.createElement('span');
        span.className = 'd-change';
        span.textContent = part.text;
        line.append(span);
      }
      pre.appendChild(line);
    }
    content.appendChild(pre);
    body.appendChild(content);
  } else {
    // legacy chats saved without rounds: thinking, one tool block, then the text
    // (also the live-mount path: at mount both are empty, so no fold appears
    // and the plain .content div below is created for streaming into)
    if (steeringCards.length || (!liveNow(m) && (m.thinking || m.toolCalls?.length))) {
      const toolCount = (m.toolCalls?.length || 0) + steeringCards.length;
      body.appendChild(runFold(m, toolCount, (inner) => {
        if (m.thinking) inner.appendChild(thinkingBox(m.thinking));
        if (toolCount) inner.appendChild(toolsSection(m, steeringCards));
      }));
    }
    const content = document.createElement('div');
    content.className = 'content';
    // user turns stay plain text unless "user markdown" is on — or this very
    // turn was flipped by its own Format button
    if (editable) paintUserBody(content, m);
    else content.innerHTML = md(m.content || '');
    body.appendChild(content);
  }

  if (steeringCards.length) {
    const summary = body.querySelector(':scope > .run > summary');
    if (summary) {
      const label = document.createElement('span');
      label.className = 'steering-label';
      label.textContent = 'Steering';
      summary.appendChild(label);
    }
  }
  wrap.append(av, body);
  return wrap;
}

function canvasDiffHighlights(ops) {
  const highlights = new Map();
  let index = 0;
  while (index < ops.length) {
    const removed = [];
    const added = [];
    while (ops[index]?.t === '-' || ops[index]?.t === '+') {
      (ops[index].t === '-' ? removed : added).push(index++);
    }
    // Equal-sized runs can be paired in order to show edits within each line.
    if (removed.length === added.length) {
      for (const [offset, oldIndex] of removed.entries()) {
        const newIndex = added[offset];
        const [oldParts, newParts] = canvasLineChanges(ops[oldIndex].l, ops[newIndex].l);
        highlights.set(oldIndex, oldParts);
        highlights.set(newIndex, newParts);
      }
    }
    index++;
  }
  return highlights;
}

function canvasLineChanges(before, after) {
  const oldChars = Array.from(before);
  const newChars = Array.from(after);
  const sharedLength = Math.min(oldChars.length, newChars.length);
  let start = 0;
  while (start < sharedLength && oldChars[start] === newChars[start]) start++;
  let suffix = 0;
  while (suffix < sharedLength - start &&
         oldChars[oldChars.length - 1 - suffix] === newChars[newChars.length - 1 - suffix]) suffix++;

  const prefixText = oldChars.slice(0, start).join('');
  const suffixText = oldChars.slice(oldChars.length - suffix).join('');
  const oldMiddle = oldChars.slice(start, oldChars.length - suffix);
  const newMiddle = newChars.slice(start, newChars.length - suffix);
  const oldParts = [{ text: prefixText, changed: false }];
  const newParts = [{ text: prefixText, changed: false }];
  const m = oldMiddle.length;
  const n = newMiddle.length;
  if (m && n && m * n <= 10000) {
    // Find shared characters between separate edits, with bounded work per line.
    const common = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        common[i][j] = oldMiddle[i] === newMiddle[j]
          ? 1 + common[i + 1][j + 1]
          : Math.max(common[i + 1][j], common[i][j + 1]);
      }
    }
    const append = (parts, text, changed) => {
      const last = parts.at(-1);
      if (last.changed === changed) last.text += text;
      else parts.push({ text, changed });
    };
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMiddle[i] === newMiddle[j]) {
        append(oldParts, oldMiddle[i++], false);
        append(newParts, newMiddle[j++], false);
      } else if (common[i + 1][j] >= common[i][j + 1]) {
        append(oldParts, oldMiddle[i++], true);
      } else {
        append(newParts, newMiddle[j++], true);
      }
    }
    if (i < m) append(oldParts, oldMiddle.slice(i).join(''), true);
    if (j < n) append(newParts, newMiddle.slice(j).join(''), true);
  } else {
    if (m) oldParts.push({ text: oldMiddle.join(''), changed: true });
    if (n) newParts.push({ text: newMiddle.join(''), changed: true });
  }
  oldParts.push({ text: suffixText });
  newParts.push({ text: suffixText });
  return [oldParts, newParts];
}

/* Inline editor for a user turn: swap the bubble text for a textarea. Saving
   rewinds the chat to this turn and re-asks the model with the new text. */
let closeEditor = null;

function editUserMessage(m) {
  if (busy) return;
  if (closeEditor) closeEditor();
  const wrap = $('thread').querySelector(`[data-mid="${CSS.escape(m.id)}"]`);
  const content = wrap?.querySelector('.content');
  if (!content) return;

  const ta = document.createElement('textarea');
  ta.className = 'msg-edit';
  ta.value = m.content || '';
  ta.placeholder = 'Edit what you asked for…';
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 320) + 'px'; };
  ta.oninput = grow;

  const commit = () => { closeEditor = null; box.remove(); editMessage(m.id, ta.value); };
  const close = () => { closeEditor = null; box.remove(); content.style.display = ''; };

  const save = document.createElement('button'); save.className = 'sm primary'; save.textContent = 'Save & re-run';
  const cancel = document.createElement('button'); cancel.className = 'sm ghost'; cancel.textContent = 'Cancel';
  const hint = document.createElement('span'); hint.className = 'msg-edit-hint'; hint.textContent = 'Ctrl+Enter saves · Esc cancels';
  const row = document.createElement('div'); row.className = 'msg-edit-row';
  row.append(save, cancel, hint);

  const box = document.createElement('div'); box.className = 'msg-edit-box';
  box.append(ta, row);

  content.style.display = 'none';
  content.after(box);
  grow();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  closeEditor = close;
  save.onclick = commit;
  cancel.onclick = close;
  ta.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
  };
}

/* Per-round / per-message token + time stats (llama-ui "show stats"). */
function statsLine(u, ms, estimatedOutput = 0, liveRateMs) {
  const bits = [];
  const input = inputTokens(u);
  const reportedOutput = outputTokens(u);
  const output = (reportedOutput ?? 0) + estimatedOutput;
  const approximate = estimatedOutput ? '≈' : '';
  if (input != null) bits.push('in ' + fmtTok(input));
  if (reportedOutput != null || output) bits.push('out ' + approximate + fmtTok(output));
  if (ms > 0 || liveRateMs != null) bits.push((ms / 1000).toFixed(1) + 's elapsed');
  const decodeRate = estimatedOutput ? undefined : u?.decode_rate;
  const rateMs = liveRateMs ?? ms;
  if (decodeRate > 0) {
    bits.push((u.decode_ms / 1000).toFixed(1) + 's decode');
    bits.push(decodeRate.toFixed(1) + ' tok/s');
  }
  else if (output && rateMs > 0) bits.push('≈' + (output / (rateMs / 1000)).toFixed(1) + ' tok/s');
  return bits.join(' · ');
}

/* Compact duration for the run summary: 45s / 13m 24s / 2h 05m. */
function fmtDur(ms) {
  const s = Math.max(1, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/* The squashed view of a turn: one collapsible strip —
   "Completed in 13m 24s · 12 tool calls" — holding every round's reasoning,
   intermediate text and tool cards. The final answer renders outside it.
   A turn mirrored from another tab is drawn this way while it runs too: `live`
   swaps the history icon for a spinner and the summary becomes "Working… 34s ·
   2 tool calls", with the caller keeping it up to date. */
function runFold(m, toolCount, fill) {
  const box = document.createElement('details');
  box.className = 'run';
  box.innerHTML = '<summary><span class="ticon"><i></i></span><span class="tlabel"></span></summary><div class="run-inner"></div>';
  paintRunSummary(box, m, toolCount);
  fill?.(box.lastElementChild);
  return box;
}

function paintRunSummary(box, m, toolCount, paintStats) {
  const live = !!m.remoteLive;
  box.classList.toggle('live', live);
  const head = box.firstElementChild;
  const icon = head.querySelector('.ticon i');
  const iconClass = live ? 'ri-loader-4-line' : 'ri-history-line';
  if (icon.className !== iconClass) icon.className = iconClass;
  const label = head.querySelector('.tlabel');
  if (m.rounds?.some((round) => round.calls?.some((call) => call.steering)) && !head.querySelector('.steering-label')) {
    const steering = document.createElement('span');
    steering.className = 'steering-label';
    steering.textContent = 'Steering';
    head.appendChild(steering);
  }
  if (live && Number.isFinite(m.liveStartedAt)) {
    mirroredRunClocks.set(box, { label, startedAt: m.liveStartedAt, calls: toolCount, paintStats });
    if (!mirroredRunTimer) mirroredRunTimer = setInterval(tickMirroredRunClocks, 1000);
  } else mirroredRunClocks.delete(box);
  paintRunLabel(label, live, live && Number.isFinite(m.liveStartedAt) ? Date.now() - m.liveStartedAt : m.ms, toolCount);
}

function paintRunLabel(label, live, ms, count) {
  const bits = [];
  if (live) bits.push(`Working… ${fmtDur(ms)}`);
  else if (ms > 0) bits.push(`Completed in ${fmtDur(ms)}`);
  if (count) bits.push(`${count} tool ${count === 1 ? 'call' : 'calls'}`);
  if (!bits.length) bits.push('Reasoning');
  const text = bits.join(' · ');
  if (label.textContent !== text) setText(label, text);
}

const mirroredRunClocks = new Map();
let mirroredRunTimer = 0;
function tickMirroredRunClocks() {
  const now = Date.now();
  for (const [box, { label, startedAt, calls, paintStats }] of mirroredRunClocks) {
    if (!box.isConnected || !box.classList.contains('live')) mirroredRunClocks.delete(box);
    else {
      paintRunLabel(label, true, now - startedAt, calls);
      paintStats?.(now);
    }
  }
  if (!mirroredRunClocks.size) {
    clearInterval(mirroredRunTimer);
    mirroredRunTimer = 0;
  }
}

const roundViews = new WeakMap();
function typingIndicator() {
  const el = document.createElement('span');
  el.className = 'typing';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<i></i><i></i><i></i>';
  return el;
}

// The header, attachments and run-limit controls are rendered outside paintRounds.
const liveReplyFrame = (m) => JSON.stringify([
  m.serverLive, m.steering, m.files, m.capped, m.awaiting, m.contextStripped,
  m.contextFold, m.contextAnswerOnly, m.contextResumeFrom, m.turnSummary, m.earlySummary, m.roundsFrom,
]);

function roundContextLabel(number, kind, summaryNumber) {
  return 'Round ' + number + ' · ' + (kind === 'summary' && summaryNumber ? 'Summary #' + summaryNumber : contextLabels[kind]);
}

function roundHeading(m, index, number, kind, summaryNumber, deletable) {
  const row = document.createElement('div');
  row.className = 'round-heading';
  row.dataset.roundIndex = index;
  const title = 'Round ' + number;
  if (kind === 'raw') {
    row.classList.add('round-heading-raw');
    row.textContent = title;
  } else {
    row.appendChild(contextLink(roundContextLabel(number, kind, summaryNumber), m.id, undefined, index));
  }
  if (deletable) {
    const label = 'Delete from ' + title;
    row.appendChild(messageAction('delete-bin-line', label, label, () => {
      if (confirm('Delete ' + title + ' and all chat content after it?')) deleteFromRound(m.id, index);
    }, 'icon-btn round-delete'));
  }
  return row;
}

function paintRounds(body, m, mode, whole, steeringCards, summaryNumber) {
  const previous = roundViews.get(body);
  const anchor = previous?.anchor || body.lastElementChild; // header or attachments
  const blocks = new Map();
  const folded = [];
  const outside = [];
  const toolCount = m.rounds.reduce((n, round) => n + (round.calls?.length || 0), steeringCards.length);
  const lastSteering = m.rounds.findLastIndex((round) => round.calls?.[0]?.steering);
  const finalIdx = m.rounds.findLastIndex((round, i) => i > lastSteering && !round.calls?.length && round.text?.trim());
  const hasWork = toolCount > 0 ||
    m.rounds.some((round, i) => round.think?.trim() || (i !== finalIdx && round.text?.trim()));
  const block = (list, key, value, create, update) => {
    const old = previous?.blocks.get(key);
    const node = old?.node || create();
    if (!old || old.value !== value) update(node, !!old);
    blocks.set(key, { node, value });
    list.push(node);
  };
  const make = (className) => {
    const node = document.createElement('div');
    node.className = className;
    return node;
  };

  const work = hasWork ? folded : outside;
  const context = whole ? null : assistantContext(m, mode);
  let number = 0;
  m.rounds.forEach((round, i) => {
    const thinking = round.think?.trim();
    const textList = hasWork && i === finalIdx ? outside : work;
    if (hasRoundContent(round)) {
      number++;
      const kind = whole || contextRoundKind(context, i);
      const hasHeading = hasWork || m.rounds.length > 1;
      const deletable = !m.remoteLive && !round.calls?.[0]?.steering;
      if (hasHeading && (kind !== 'raw' || deletable)) {
        const label = roundContextLabel(number, kind, summaryNumber);
        const headingList = thinking || round.calls?.length ? work : textList;
        block(headingList, 'context:' + i, label, () => roundHeading(m, i, number, kind, summaryNumber, deletable), (row) => {
          const link = row.querySelector('.context-link');
          if (link) setText(link, label);
        });
      }
    }
    if (thinking) {
      const effort = round.defaultReasoningEffort || '';
      block(work, `think:${i}:${effort}`, round.think, () => thinkingBox('', { effort, round: i }), (node) => {
        setText(node.querySelector('.tval'), firstLine(round.think));
        if (settings.thinkingMarkdown) paintInto(node.querySelector('.tmd'), md(round.think));
        else setText(node.querySelector('pre'), round.think);
      });
    }
    if (round.text?.trim()) {
      block(textList, `text:${i}`, round.text, () => make('content'), (node) => paintInto(node, md(round.text)));
    }
    (round.calls || []).forEach((tc, j) => {
      const stopped = !liveNow(m);
      const key = `tool:${i}:${j}:${tc.id || ''}`;
      block(work, key, m.remoteLive ? JSON.stringify(tc) : tc, () => toolItem(tc, false, stopped), (node, existing) => {
        // A tool result can change, but the expanded card stays open.
        if (existing) node.replaceChildren(...toolItem(tc, false, stopped, node).childNodes);
      });
    });
    const stats = settings.showTurnStats && statsLine(round.usage, round.ms);
    if (stats) block(work, `stats:${i}`, stats, () => make('turn-stats'), (node) => setText(node, stats));
  });
  folded.push(...steeringCards);
  const liveRound = m.liveRound;
  if (settings.showTurnStats && liveRound) block(outside, `stats:${liveRound.index}`, null, () => make('turn-stats'), () => {});
  const stats = settings.showStats && (m.usage || m.ms || liveRound) && statsLine(m.usage, m.ms);
  if (settings.showStats && (stats || liveRound)) block(outside, 'total', liveRound ? null : stats, () => make('msg-stats'), (node) => setText(node, 'total · ' + stats));
  if (m.remoteLive) block(outside, 'typing', null, typingIndicator, () => {});
  const paintLiveStats = liveRound && ((now) => {
    const ms = liveRound.startedAt == null ? liveRound.ms : now - liveRound.startedAt;
    const estimate = outputTokens(liveRound.usage) == null ? Math.ceil(liveRound.chars / CPT) : 0;
    const round = blocks.get(`stats:${liveRound.index}`)?.node;
    const total = blocks.get('total')?.node;
    if (round) {
      const line = statsLine(liveRound.usage, ms, estimate, 0);
      if (round.textContent !== line) setText(round, line);
    }
    if (total) {
      const usage = sumGenerationUsage(m.usage, liveRound.usage);
      const line = 'total · ' + statsLine(usage, (m.ms || 0) + ms, estimate, 0);
      if (total.textContent !== line) setText(total, line);
    }
  });
  paintLiveStats?.(Date.now());
  for (const [key, { node }] of previous?.blocks || []) {
    if (!blocks.has(key)) node.remove();
  }

  const run = hasWork || m.remoteLive ? previous?.run || runFold(m, toolCount) : null;
  if (run) {
    if (run === previous?.run || paintLiveStats) paintRunSummary(run, m, toolCount, paintLiveStats);
    placeRoundNodes(run.lastElementChild, folded);
    if (m.remoteLive && run.open) followLatestThinking(run);
    outside.unshift(run);
  } else previous?.run?.remove();
  placeRoundNodes(body, outside, anchor);
  if (m.remoteLive) roundViews.set(body, { anchor, blocks, run, whole, summaryNumber, frame: liveReplyFrame(m) });
}

function placeRoundNodes(parent, nodes, after = null) {
  let cursor = after ? after.nextElementSibling : parent.firstElementChild;
  for (const node of nodes) {
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
}

/* Collapsed reasoning block (reasoning_content / reasoning deltas). Never sent back to the provider. */
function thinkingBox(text, { effort, live = false, round } = {}) {
  const box = document.createElement('details');
  box.className = 'thinking';
  if (round != null) box.dataset.thinkingRound = round;
  box.open = !live && !!settings.expandTools;
  const title = typeof effort === 'string' && effort ? ` title="${esc(`${effortLabel(effort)} (provider default)`)}"` : '';
  const inner = !live && settings.thinkingMarkdown ? `<div class="tmd">${md(text)}</div>` : `<pre>${esc(text)}</pre>`;
  box.innerHTML = `<summary aria-label="Thinking"${title}><span class="ticon" aria-hidden="true"><i class="ri-lightbulb-line"></i></span><span class="tval">${esc(firstLine(text))}</span></summary>${inner}`;
  return box;
}

/* One collapsed block per turn; inside it every tool call has its own
   collapsed <details>, so you open one call at a time instead of all of them. */
function toolsSection(m, steeringCards = []) {
  const box = document.createElement('details');
  box.className = 'tools';
  const calls = m.toolCalls || [];
  const n = calls.length + steeringCards.length;
  box.open = steeringCards.some((card) => card.open);
  box.innerHTML = `<summary><span class="ticon"><i class="ri-tools-line"></i></span><span class="tlabel">${n} tool ${n === 1 ? 'call' : 'calls'}</span></summary><div class="titems"></div>`;
  const items = box.querySelector('.titems');
  items.append(...calls.map((tc) => toolItem(tc, false, !liveNow(m))), ...steeringCards);
  return box;
}

const toolState = (tc, stopped) => tc.isError || (stopped && tc.result == null) ? 'fail'
  : tc.result != null ? 'ok' : tc.phase === 'running' ? 'running' : 'preparing';
const toolPendingText = (tc, stopped) => stopped ? 'The call did not return a result.'
  : tc.phase === 'running' ? tc.agentProgress || 'Running…' : tc.phase === 'queued' ? 'Waiting to start…' : 'Receiving input from the model…';

function toolItem(tc, bare, stopped, previous) {
  if (tc.steering) return steeringItem(tc.steering);
  const item = document.createElement('details');
  item.className = 'tool-item';
  item.open = !!settings.expandTools;
  const head = document.createElement('summary');
  head.className = 'tool-name';
  // collapsed preview: the input arguments (compacted), or the first line of the output
  const argPreview = compactArgs(tc.args);
  const preview = argPreview || (tc.result != null ? firstLine(tc.result, 70) : '');
  const state = toolState(tc, stopped);
  const duration = tc.agentMs != null ? ' · ' + (tc.agentMs / 1000).toFixed(1) + 's' : '';
  head.innerHTML = `<code>${esc(tc.agentName ? 'Agent · ' + tc.agentName + duration : tc.name || 'tool')}</code>` +
    (preview ? `<span class="tval">${esc(preview.slice(0, 90))}${preview.length > 90 ? '…' : ''}</span>` : '') +
    (bare ? '' : `<span class="badge${state === 'fail' ? ' err' : ''}">${state}</span>`);
  const pinId = tc.name === 'canvas__pin_version' && typeof tc.result === 'string' ? /^Pinned\s+(\S+)/.exec(tc.result)?.[1] : '';
  if (!tc.isError && tc.result != null && ((tc.id && ['canvas__create', 'canvas__edit'].includes(tc.name)) || pinId)) {
    const session = chat()?.id;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'canvas-call-preview'; button.textContent = 'Preview';
    button.title = 'Preview this canvas version';
    button.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); previewCanvasCall(session, tc.id, pinId); });
    head.appendChild(button);
  }
  if (tc.inspectionId || (tc.name === 'agent' && tc.agentName && tc.result != null)) {
    head.append(inspectButton(chat()?.id, tc.inspectionId, tc));
  }
  item.appendChild(head);

  if (tc.args && tc.args !== '{}') item.appendChild(toolInput(tc.args, previous?.querySelector('.tool-input')));
  if (tc.result != null) item.appendChild(toolOutput(tc.result, previous?.querySelector('.tool-output')));
  else if (!bare) {
    const p = document.createElement('div');
    p.className = 'kv out running';
    p.innerHTML = `<span>output</span><pre>${esc(toolPendingText(tc, stopped))}</pre>`;
    item.appendChild(p);
  }
  // rendered images (canvas__render): shown inside the card, click to open full size
  const storedImages = serverMode() ? (tc.media || []).filter((media) => media.kind === 'image') : [];
  const rawImages = (tc.images || []).filter((url) => !url.startsWith('aiui-media://'));
  if (storedImages.length || rawImages.length) {
    const pics = document.createElement('div');
    pics.className = 'pics';
    // ‹ › walks the card's own canvases, in the order the card shows them
    const ids = storedImages.map(({ id }) => id);
    for (const media of storedImages) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = media.name || 'tool image';
      img.title = 'Click to enlarge';
      img.onclick = () => mediaOpen(media.id, ids);
      mediaUrl(media.id, { preview: true }).then((url) => {
        if (url) img.src = url;
        else {
          const button = document.createElement('button');
          button.className = 'file-chip';
          button.textContent = img.alt;
          button.onclick = img.onclick;
          img.replaceWith(button);
        }
      }).catch(() => img.remove());
      pics.appendChild(img);
    }
    const walk = rawImages.map((url) => () => ({ src: url, name: 'rendered canvas', kind: 'image' }));
    for (const [n, url] of (storedImages.length ? [] : rawImages).entries()) {
      const i = document.createElement('img');
      i.src = url; i.alt = 'rendered canvas';
      i.onclick = () => openLightbox({ src: url, name: 'rendered canvas' }, walk, n);
      pics.appendChild(i);
    }
    item.appendChild(pics);
  }
  if (tc.media?.some((m) => m.kind !== 'image')) item.appendChild(mediaRow(tc.media));
  return item;
}

/* Anything a tool returned that is not an image. The bytes never entered the
   chat — they are in the browser's media store — so the row is built from the
   reference and filled in when the record turns up, which also means a chat
   replayed next week shows real media, not a placeholder. When the store has
   dropped it, the row says so instead of pretending. */
function mediaRow(media) {
  const row = document.createElement('div');
  row.className = 'tool-media';
  // ‹ › walks the row's own chips; the .pics row above walks the canvases
  const ids = media.filter((m) => m.kind !== 'image').map((m) => m.id);
  for (const m of media) {
    if (m.kind === 'image') continue;   // the .pics row above already shows it
    const cell = document.createElement('span');
    cell.className = 'media-slot';
    cell.dataset.media = m.id;
    cell.innerHTML = `<span class="file-chip"><i class="${mediaIcon(m.kind)}"></i> ${esc(m.name || m.kind)} <em>loading…</em></span>`;
    row.appendChild(cell);
    hydrate(cell, m, ids);
  }
  return row;
}

async function hydrate(cell, m, ids) {
  const rec = await mediaInfo(m.id).catch(() => null);
  if (!cell.isConnected) return;   // the card was rebuilt (or the chat closed) while we read
  if (!rec) {
    cell.innerHTML = `<span class="file-chip gone" title="Re-run the tool to get it back."><i class="ri-cloud-off-line"></i> ${esc(m.name || m.kind)} <em>no longer stored in this browser</em></span>`;
    return;
  }
  // A blob, not the stored data URL: browsers refuse a data: URL this big as a
  // media source or a frame source, and it keeps the element light.
  const el = m.kind === 'audio' || m.kind === 'video' ? document.createElement(m.kind) : document.createElement('span');
  if (el.tagName === 'AUDIO' || el.tagName === 'VIDEO') {
    if (el.tagName === 'VIDEO') el.playsInline = true;
    el.controls = true;
    el.src = (await mediaUrl(m.id, { info: rec })) || rec.dataUrl;
    cell.appendChild(el);
    return;
  }
  el.className = 'file-chip';
  el.title = 'Click to view';
  el.innerHTML = `<i class="${mediaIcon(m.kind)}"></i> `;
  el.appendChild(document.createTextNode(m.name || m.kind));
  el.onclick = () => mediaOpen(m.id, ids);
  cell.appendChild(el);
}

/* A card mounted while the model is still streaming the arguments: the summary
   preview and the expanded input block both follow the text as it arrives. */
function updateToolArgs(item, tc) {
  const summary = item.querySelector('.tool-name');
  if (tc.inspectionId && !summary.querySelector('.inspect-agent')) summary.append(inspectButton(chat()?.id, tc.inspectionId));
  if (tc.agentName) setText(item.querySelector('.tool-name code'), 'Agent · ' + tc.agentName);
  const preview = compactArgs(tc.args);
  if (!preview) return;
  const head = item.querySelector('.tool-name');
  let val = head.querySelector('.tval');
  if (!val) {
    val = document.createElement('span');
    val.className = 'tval';
    head.querySelector('code').after(val);
  }
  setText(val, preview.slice(0, 90) + (preview.length > 90 ? '…' : ''));
  const row = item.querySelector('.tool-input');
  const next = toolInput(tc.args, row);
  if (!row) item.insertBefore(next, item.querySelector('.kv.out, .pics') || null);
  else if (row !== next) row.replaceWith(next);
}

/* Streaming repaint without the flicker: reconcile `host`'s children against
   `html` instead of swapping innerHTML wholesale. Nodes whose HTML is unchanged
   stay in place, so finished blocks above the growing tail are not torn down on
   every delta — text the user selected stays selected, rendered buttons (code
   copy) survive between mousedown and mouseup, and KaTeX/tables/images stop
   flickering for the whole answer. */
const painted = new WeakMap();
function paintInto(host, html) {
  if (painted.get(host) === html) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const olds = [...host.childNodes], news = [...tpl.content.childNodes];
  const same = (a, b) => a.nodeType === b.nodeType &&
    (a.nodeType === Node.TEXT_NODE ? a.nodeValue === b.nodeValue : a.outerHTML === b.outerHTML);
  let i = 0;
  while (i < olds.length && i < news.length && same(olds[i], news[i])) i++;
  for (const o of olds.slice(i)) o.remove();
  const frag = document.createDocumentFragment();
  for (; i < news.length; i++) frag.appendChild(news[i]);
  host.appendChild(frag);
  painted.set(host, html);
}

/* Text update that keeps the existing text node: re-assigning textContent on
   every delta discards any selection inside the element. */
function setText(el, text) {
  const f = el.firstChild;
  if (el.childNodes.length === 1 && f?.nodeType === Node.TEXT_NODE) f.nodeValue = text;
  else el.textContent = text;
}

function updateSummaryBadge(head, m, mode, whole = null) {
  const existing = head.querySelector('.context-status');
  const context = m.role === 'assistant' && !whole ? assistantContext(m, mode) : null;
  const kind = whole || context?.kind;
  if (kind) {
    const badge = existing || contextLink('', m.id);
    badge.classList.add('context-status');
    badge.classList.toggle('summary-cache', context?.kind === 'summary');
    setText(badge, contextLabels[kind]);
    if (!existing) head.querySelector('.who').after(badge);
  } else existing?.remove();
  if (m.role !== 'assistant') return;
  const preview = head.querySelector('.turn-summary-preview');
  const previewable = m.turnSummary?.trim() && !whole && context?.field !== 'turnSummary';
  if (previewable && !preview) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'turn-summary-preview ghost sm';
    button.textContent = 'Summary';
    button.title = 'Preview the submitted turn summary';
    button.onclick = () => openSummaryDialog('Turn summary', m.turnSummary);
    head.querySelector('.who').after(button);
  } else if (!previewable) {
    preview?.remove();
  }
}

function renderFiles(files) {
  const box = document.createElement('div');
  box.className = 'pics';
  const CHIP_ICON = { audio: 'ri-mic-line', video: 'ri-video-line', pdf: 'ri-file-pdf-2-line', text: 'ri-file-text-line', file: 'ri-attachment-2' };
  // ‹ › walks this message's own attached pictures
  const walk = files.filter((f) => f.kind === 'image' && f.dataUrl).map((f) => () => ({ src: f.dataUrl, name: f.name, kind: 'image' }));
  const ids = files.filter((file) => file.kind === 'image' && file.mediaId).map((file) => file.mediaId);
  let pic = 0;
  for (const f of files) {
    if (f.kind === 'image' && f.mediaId) {
      const placeholder = document.createElement('button');
      placeholder.className = 'file-chip';
      placeholder.textContent = f.name || 'Open image';
      placeholder.onclick = () => mediaOpen(f.mediaId, ids);
      box.appendChild(placeholder);
      mediaUrl(f.mediaId, { preview: true }).then((url) => {
        if (!url) return;
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = url;
        img.alt = placeholder.textContent;
        img.title = 'Click to enlarge';
        img.onclick = placeholder.onclick;
        placeholder.replaceWith(img);
      }).catch(() => {});
      continue;
    }
    if (f.kind === 'image' && f.dataUrl) { const i = document.createElement('img'); i.src = f.dataUrl; i.alt = f.name; i.title = 'Click to view'; i.onclick = () => openLightbox({ src: f.dataUrl, name: f.name }, walk, pic); pic++; box.appendChild(i); }
    else if (f.kind === 'audio' && f.dataUrl) { const a = document.createElement('audio'); a.controls = true; a.src = f.dataUrl; box.appendChild(a); }
    else if (f.kind === 'video' && f.dataUrl) { const v = document.createElement('video'); v.controls = true; v.src = f.dataUrl; box.appendChild(v); }
    else { const chip = document.createElement('span'); chip.className = 'file-chip'; chip.innerHTML = `<i class="${CHIP_ICON[f.kind] || CHIP_ICON.file}"></i> `; chip.appendChild(document.createTextNode(f.name)); box.appendChild(chip); }
  }
  return box;
}

/* Live handles for the message currently being streamed. Text and tool calls
   are appended in the order they happen: text segment → tool cards → new text
   segment → ..., so the bubble reads like the model actually worked. */
function mountMessage(m, chatId, continuing = false, defaultReasoningEffort) {
  const c = chats.find((item) => item.id === chatId);
  const initialMode = requestPrefs(c).compactMode;
  const summaryKey = 'rounds:' + m.id;
  let summaryNumber = c && contextSummaryNumbers(c, initialMode).get(summaryKey);
  const node = renderMessage(m, initialMode, null, chatId, [], summaryNumber);
  liveMounts.set(chatId, { msgId: m.id, node });
  if (activeId === chatId) {
    const inner = $('thread').querySelector('.thread-inner');
    if (inner && !c?.messages.at(-2)?.steering && !inner.querySelector(`[data-mid="${m.id}"]`)) liveTurn(inner).appendChild(node);
    else renderThread();
  }
  const body = node.querySelector('.msg-body');
  const box = $('thread');
  const totalStats = body.querySelector('.msg-stats') || document.createElement('div');
  totalStats.className = 'msg-stats';
  let completedMs = continuing ? m.ms || 0 : 0;
  let completedUsage = continuing ? m.usage : null;
  let roundStarted = 0, roundChars = 0, firstOutputAt = 0, lastOutputAt = 0;
  let roundStats = null;
  const finishedStats = [];

  let seg = body.querySelector(':scope > .content');   // current text segment
  let segStart = 0;                           // index in m.content where this segment starts
  let typing = true;                          // animate from mount: the request is already in flight
  let segOpen = true;                         // this segment can still receive text
  let thinkBox = null, thinkText = null, thinkVal = null;
  let pendingThinking = '', thinkingFrame = 0;
  let runBox = null, runInner = null;         // the live fold holding the work done so far
  let runTicker = 0;
  const runStarted = Date.now() - completedMs;
  let raf = 0;
  const cards = new Map();                    // tool_call id → its live card
  // one typing indicator for the whole mount: recreating it on every delta (it
  // used to be part of seg.innerHTML) restarted its blink animation each frame
  const typingEl = typingIndicator();

  const scroll = () => { if (activeId === chatId && node.isConnected) pinToBottom(box); };
  const paintStats = () => {
    const ms = roundStarted ? Date.now() - roundStarted : 0;
    const usage = roundStarted ? m._usage : null;
    const estimate = outputTokens(usage) == null ? Math.ceil(roundChars / CPT) : 0;
    const liveRateMs = lastOutputAt - firstOutputAt;
    if (settings.showStats) {
      const totalUsage = sumGenerationUsage(completedUsage, usage);
      const label = statsLine(totalUsage, completedMs + ms, estimate, (completedUsage?.decode_ms ?? completedMs) + liveRateMs);
      if (totalStats.textContent !== 'total · ' + label) setText(totalStats, 'total · ' + label);
      if (!totalStats.parentNode) body.appendChild(totalStats);
    } else totalStats.remove();
    for (const stat of finishedStats) stat.hidden = !settings.showTurnStats;
    if (roundStats) {
      roundStats.hidden = !settings.showTurnStats;
      if (!roundStats.hidden) {
        const label = statsLine(usage, ms, estimate, liveRateMs);
        if (roundStats.textContent !== label) setText(roundStats, label);
      }
    }
  };
  const statsAnchor = () => roundStats?.parentNode === body ? roundStats : totalStats.parentNode === body ? totalStats : null;
  const appendSegment = () => body.insertBefore(seg, statsAnchor());
  const paintThinking = () => {
    cancelAnimationFrame(thinkingFrame);
    thinkingFrame = 0;
    if (!pendingThinking) return;
    thinkText.appendData(pendingThinking);
    pendingThinking = '';
    const preview = firstLine(thinkText.data);
    if (thinkVal.textContent !== preview) setText(thinkVal, preview);
    if (runBox.open && runBox.isConnected) followLatestThinking(runBox);
    scroll();
  };
  const paint = () => {
    if (!seg) return;
    paintInto(seg, md(m.content.slice(segStart)));
    // the indicator sits right under the text it belongs to, and is one element
    // for the whole mount — its blink animation never restarts mid-stream
    if (typing) { if (typingEl.parentNode !== body) seg.after(typingEl); }
    else typingEl.remove();
    scroll();
  };
  /* The running turn is folded exactly like the finished one: reasoning,
     half-written text and tool cards stream into a collapsed strip whose
     summary carries the working indicator, so only the answer stays in view.
     The strip is created on first work and filled in the order it happens. */
  const paintRun = () => {
    if (!runBox) return;
    if (!runBox.isConnected) return;
    const bits = [`Working… ${fmtDur(Date.now() - runStarted)}`];
    const n = runInner.querySelectorAll(':scope > .tool-item').length;
    if (n) bits.push(`${n} tool ${n === 1 ? 'call' : 'calls'}`);
    setText(runBox.querySelector('summary .tlabel'), bits.join(' · '));
  };
  const ensureRun = () => {
    if (runBox) return runInner;
    runBox = document.createElement('details');
    runBox.className = 'run live';
    runBox.open = false; // closed by default: the work is folded away while it runs
    runBox.innerHTML = '<summary><span class="ticon"><i class="ri-loader-4-line"></i></span>' +
      '<span class="tlabel">Working…</span></summary><div class="run-inner"></div>';
    runInner = runBox.querySelector('.run-inner');
    // whatever already streamed takes its place inside the fold, in the order it
    // happened, so nothing jumps when the turn ends and the thread is rebuilt
    for (const el of [...body.children]) {
      if (el === typingEl || el === roundStats || el === totalStats || el.classList.contains('msg-head') || el.classList.contains('files')) continue;
      if (el === seg && segOpen) continue; // the open answer segment stays below the fold
      runInner.appendChild(el);
    }
    if (seg && segOpen) body.insertBefore(runBox, seg);
    else body.insertBefore(runBox, statsAnchor());
    runTicker = setInterval(paintRun, 1000);
    paintRun();
    return runInner;
  };
  const tuck = (el) => {
    if (runBox && el && el !== runBox && el.parentNode === body) runInner.appendChild(el);
  };
  /* End the segment in place: it becomes plain text the cards then follow.
     Nothing is moved — the bubble only ever grows by appending. */
  const cutSeg = () => {
    paintThinking(); // keep the final batch with this round even between frames
    typing = false;
    segOpen = false;
    thinkBox = thinkText = thinkVal = null;
    typingEl.remove();
    if (seg && !m.content.slice(segStart)) { seg.remove(); seg = null; } // empty segment: nothing to leave behind
    else { paint(); tuck(seg); } // the text it wrote joins the folded work
  };
  if (continuing) {
    runBox = body.querySelector(':scope > .run');
    if (runBox) {
      runInner = runBox.querySelector('.run-inner');
      if (seg) runInner.appendChild(seg);
      const summary = runBox.querySelector('summary');
      runBox.classList.add('live');
      summary.querySelector('.ticon i').className = 'ri-loader-4-line';
      runTicker = setInterval(paintRun, 1000);
      paintRun();
    }
    seg = document.createElement('div');
    seg.className = 'content';
    appendSegment();
    segStart = m.content.length;
    ensureRun();
  }
  const statsTicker = setInterval(paintStats, 250);
  paintStats();
  paint();

  return {
    node,
    startRoundStats(started) {
      roundStarted = started;
      roundChars = 0;
      roundStats = document.createElement('div');
      roundStats.className = 'turn-stats';
      body.insertBefore(roundStats, totalStats.parentNode === body ? totalStats : null);
      paintStats();
      scroll();
    },
    addOutputChars(chars) {
      if (!chars) return;
      lastOutputAt = performance.now();
      firstOutputAt ||= lastOutputAt;
      roundChars += chars;
    },
    endRoundStats(usage, ms) {
      if (!roundStats) return;
      if (ms > 0 || usage) {
        setText(roundStats, statsLine(usage, ms));
        tuck(roundStats);
        finishedStats.push(roundStats);
        completedMs += ms;
        completedUsage = sumGenerationUsage(completedUsage, usage);
      } else roundStats.remove();
      roundStats = null;
      roundStarted = roundChars = firstOutputAt = lastOutputAt = 0;
      paintStats();
    },
    updateSummaryBadge(mode) {
      updateSummaryBadge(body.querySelector('.msg-head'), m, mode);
      if (!runInner) return;
      const context = assistantContext(m, mode);
      const nextNumber = c && contextSummaryNumbers(c, mode).get(summaryKey);
      if (summaryNumber !== nextNumber && activeId === chatId) renderThread();
      summaryNumber = nextNumber;
      const markers = new Map([...runInner.querySelectorAll(':scope > [data-context-round], :scope > .round-heading > [data-context-round]')]
        .map((marker) => [Number(marker.dataset.contextRound), marker]));
      let number = 0;
      m.rounds.forEach((round, i) => {
        if (!context || !hasRoundContent(round)) return;
        number++;
        const kind = contextRoundKind(context, i);
        if (kind === 'raw') return;
        const label = roundContextLabel(number, kind, summaryNumber);
        const firstCard = cards.get(round.calls?.[0]?.id)?.element();
        const existing = markers.get(i);
        if (!firstCard && !existing) return;
        const marker = existing || contextLink(label, m.id, undefined, i, chatId);
        setText(marker, label);
        const row = marker.closest('.round-heading') || marker;
        if (firstCard && row.nextElementSibling !== firstCard) firstCard.before(row);
        markers.delete(i);
      });
      for (const marker of markers.values()) (marker.closest('.round-heading') || marker).remove();
    },
    stream() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); },

    /* reasoning deltas: one box per round, inserted right before the text it
       precedes — later rounds get their own box below the earlier tool cards,
       so the bubble keeps the true chronological order. */
    think(th) {
      if (!th) return;
      if (!thinkBox) {
        thinkBox = thinkingBox('', { effort: defaultReasoningEffort, live: true, round: m.rounds?.length || 0 });
        thinkText = document.createTextNode('');
        thinkBox.querySelector('pre').appendChild(thinkText);
        thinkVal = thinkBox.querySelector('.tval');
        // the box joins the folded work in the order it happened: the live
        // answer segment stays outside the fold, so appending keeps the order
        ensureRun().appendChild(thinkBox);
        if (runBox.open && runBox.isConnected) followLatestThinking(runBox);
      }
      pendingThinking += th;
      if (!thinkingFrame) thinkingFrame = requestAnimationFrame(paintThinking);
    },

    endSeg() { cutSeg(); },
    /* The round ended with tool results: whatever the next round streams
       starts a fresh segment after the cards. */
    newSeg() {
      if (seg && !m.content.slice(segStart)) { seg.remove(); seg = null; } // empty leftover: nothing to keep
      else if (seg) { segOpen = false; typing = false; typingEl.remove(); } // text still showing: it stays where it is
      seg = document.createElement('div');
      seg.className = 'content';
      appendSegment();
      segStart = m.content.length;
      typing = true;
      segOpen = true;
      paint();
    },
    finish() {
      clearInterval(statsTicker);
      paintThinking();
      typing = false; paint();
      typingEl.remove();
      const b = node.querySelector('.msg-head .badge.hint');
      if (b) b.remove();
      if (runBox) { // stop the ticker and settle the strip on its final figures
        clearInterval(runTicker); runTicker = 0;
        runBox.classList.remove('live');
        if (followingLatest() && runBox.isConnected) {
          runBox.open = false;
          pinToBottom($('thread'));
        }
        const icon = runBox.querySelector('summary .ticon i');
        if (icon) icon.className = 'ri-history-line';
        const n = runInner.querySelectorAll(':scope > .tool-item').length;
        paintRunLabel(runBox.querySelector('summary .tlabel'), false, m.ms, n);
      }
    },

    /* The round was rolled back (provider dropped mid-answer): drop this
       round's partial thinking box and the tool cards the interrupted stream
       half-mounted — their calls never ran — and empty the live text segment.
       The caller has already truncated m.content/m.thinking to the round's
       start, and the retried round streams into the same clean segment. */
    rewind() {
      for (const [, h] of [...cards]) if (!h.isDone()) h.remove();
      cancelAnimationFrame(thinkingFrame);
      thinkingFrame = 0;
      pendingThinking = '';
      thinkBox?.remove();
      thinkBox = thinkText = thinkVal = null;
      const hint = node.querySelector('.msg-head .badge.hint');
      if (hint) hint.remove();
      const act = node.querySelector('.msg-head .act');
      if (act) delete act.dataset.hint;
      // one clean segment for the retried round: the old one goes, whether it
      // streamed text or was left empty by a card cutting the round open
      if (seg) seg.remove();
      seg = document.createElement('div');
      seg.className = 'content';
      appendSegment();
      segStart = m.content.length;
      typing = true;
      segOpen = true;
      paint();
    },

    toolHint(name) {
      const head = node.querySelector('.msg-head .act');
      if (!head) return;
      head.dataset.hint = name;
      let b = head.querySelector('.badge.hint');
      if (!b) { b = document.createElement('span'); b.className = 'badge hint'; head.appendChild(b); }
      b.textContent = 'calling ' + name;
    },

    /* Appended right after the text that asked for it — each call is its own
       collapsed card, inline in the conversation flow. Nothing auto-expands.
       Called as soon as the model names a tool (so the card streams its input
       in) and again once the round finishes, which re-binds the same card.
       Mounting cuts the segment open there: the text that led to the call is
       done, and any further text of this round streams into a fresh segment
       below the cards — so the DOM only ever appends, and a later delta can
       never reorder the bubble. */
    addToolCard(tc) {
      const known = cards.get(tc.id);
      if (known) return known.bind(tc);
      cutSeg(); // the text above is done; the cards of this round follow it
      seg = null;
      let item = toolItem(tc);
      ensureRun().appendChild(item); // the card is part of the folded work
      paintRun();                    // the strip's call count updates at once
      // any further text of this round streams into a fresh segment below the
      // cards — so the DOM only ever appends, and a later delta can never
      // reorder the bubble
      seg = document.createElement('div');
      seg.className = 'content';
      appendSegment();
      segStart = m.content.length;
      typing = true;
      segOpen = true;
      paint(); // puts the typing indicator under the fresh segment right away
      scroll();
      let done = false; // set when the call returned — a card still pending never ran
      const h = {
        bind(next) {
          tc = next;
          updateToolArgs(item, tc);
          if (!done && tc.result == null) {
            setText(item.querySelector('.badge'), toolState(tc));
            setText(item.querySelector('.kv.out pre'), toolPendingText(tc));
          }
          return h;
        },
        args(a) { tc.args = a; updateToolArgs(item, tc); },
        element: () => item,
        isDone: () => done,
        remove() { item.remove(); cards.delete(tc.id); },
        set(res) {
          done = true;
          tc.result = res.content; tc.isError = res.isError;
          if (res.images?.length) tc.images = res.images;
          if (res.media?.length) tc.media = res.media;
          const fresh = toolItem(tc, false, false, item);
          fresh.open = item.open;
          item.replaceWith(fresh); item = fresh;
          scroll();
        },
      };
      cards.set(tc.id, h);
      return h;
    },
  };
}

function showToolError(view, err) {
  const box = document.createElement('details');
  box.className = 'tool-item error';
  box.open = true;
  box.innerHTML = `<summary class="tool-name"><code>request failed</code><span class="badge err">error</span></summary><pre>${esc(String(err.message || err))}</pre>`;
  // the failure belongs with the rest of the work, inside the run strip if there is one
  const body = view.node.querySelector('.msg-body');
  (body.querySelector('.run-inner') || body).appendChild(box);
}

/* The tool loop's round budget ran out with tool results still unanswered —
   shown inline so the message never just stops without explanation. On the
   newest turn the note carries the Continue button itself: that is the moment
   the pause is worth answering, and the head-row button is hover-only. */
function roundsCapNote(limit, canContinue = true) {
  const el = document.createElement('div');
  el.className = 'rounds-cap';
  el.innerHTML = `<span class="badge err">${limit} round${limit === 1 ? '' : 's'} — limit reached</span> The model still wanted tools.`
    + (canContinue
      ? ` Press Continue for a fresh budget of ${limit} more, or raise the limit in Settings → Agent.`
      : ' Raise the limit in Settings → Agent, then reply to continue.');
  if (canContinue) {
    const b = document.createElement('button');
    b.className = 'ghost cont';
    b.textContent = `Continue ${limit} more`;
    b.title = 'No new message — the model carries on from its unanswered tool results with a fresh budget of rounds';
    b.onclick = () => continueChat();
    el.appendChild(b);
  }
  return el;
}

export function toolApprovalPrompt(view, tool, signal) {
  if (signal.aborted) return Promise.resolve({ approved: false });
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'tool-approval';
    const title = document.createElement('strong');
    title.textContent = `Approval required for ${tool.name}` + (tool.requestedBy ? ' · ' + tool.requestedBy : '');
    title.setAttribute('aria-live', 'polite');
    const args = toolInput(tool.args || '{}');
    const conversationOption = document.createElement('label');
    conversationOption.className = 'check';
    const allowConversation = document.createElement('input');
    allowConversation.type = 'checkbox';
    allowConversation.title = 'Allow this tool for this agent in this conversation';
    conversationOption.append(allowConversation, document.createTextNode('Allow in this conversation'));
    const actions = document.createElement('div');
    actions.className = 'row wrap';
    const approve = document.createElement('button');
    const deny = document.createElement('button');
    approve.type = deny.type = 'button';
    approve.className = deny.className = 'ghost';
    approve.textContent = 'Approve once';
    deny.textContent = 'Deny';
    allowConversation.onchange = () => {
      approve.textContent = allowConversation.checked ? 'Approve for this conversation' : 'Approve once';
    };
    const finish = (approved) => {
      signal.removeEventListener('abort', onAbort);
      box.remove();
      resolve({ approved, conversation: approved && allowConversation.checked });
    };
    const onAbort = () => finish(false);
    approve.onclick = () => finish(true);
    deny.onclick = () => finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    actions.append(approve, deny);
    box.append(title, args, conversationOption, actions);
    view.node.querySelector('.msg-body').appendChild(box);
    if (settings.notifySound) chime('approval');
    if (box.isConnected) box.scrollIntoView({ block: 'nearest' });
  });
}

/* Same situation, but the run is still live: pause and ask whether to grant
   the model another fresh budget of rounds or stop here. Resolves
   { more, always } — `more` continues, `always` drops the pause for the rest
   of the page session; an abort (Stop button) resolves { more: false }. */
function roundsContinuePrompt(view, limit, signal) {
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'rounds-cap ask';
    box.innerHTML = `<span class="badge err">${limit} round${limit === 1 ? '' : 's'} — limit reached</span> The model still wants tools.`;
    const yes = document.createElement('button');
    yes.className = 'ghost'; yes.textContent = `Continue ${limit} more`;
    const no = document.createElement('button');
    no.className = 'ghost'; no.textContent = 'Stop here';
    // ticking this stops the pause from coming back until the page is reloaded
    const opt = document.createElement('label');
    opt.className = 'rounds-skip';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    opt.append(chk, document.createTextNode('Don’t ask again this session'));
    let settled = false;
    const onAbort = () => finish(false);
    const finish = (more) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      box.remove();
      resolve({ more, always: chk.checked });
    };
    yes.onclick = () => finish(true);
    no.onclick = () => finish(false);
    if (signal) {
      if (signal.aborted) return finish(false);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    box.append(yes, no, opt);
    view.node.querySelector('.msg-body').appendChild(box);
    if (box.isConnected) box.scrollIntoView({ block: 'nearest' });
  });
}

/* -------------------------------- hints -------------------------------- */
function renderHints() {
  renderAgentPicker();
  const p = prov();
  const caps = capsOf(p);
  const bits = [];
  if (caps.vision) bits.push('<span class="capability"><i class="ri-image-line"></i> Images</span>');
  if (nativeVideoEnabled(settings, caps)) bits.push('<span class="capability"><i class="ri-video-line"></i> Original video</span>');
  else if (caps.vision && Number(settings.videoFps) > 0) bits.push('<span class="capability"><i class="ri-video-line"></i> Video frames</span>');
  if (caps.audio) bits.push('<span class="capability"><i class="ri-mic-line"></i> Audio</span>');
  if (caps.tools) bits.push(`<span class="capability"><i class="ri-tools-line"></i> ${activeTools().length} MCP tools</span>`);
  const el = $('capsHint');
  el.innerHTML = bits.join('');
  if (!bits.length) el.innerHTML = '<span class="capability warn">No capabilities detected</span>';
  el.title = !caps.vision || !caps.audio
    ? 'Model capabilities can be overridden in Settings.'
    : 'Model capabilities.';
  renderTokenHint();
  void busy;
}

export { displayMessages, doCompact, mountMessage, paintCompactionProgress, releaseLiveMount, renderChatList, renderFiles, renderHints, renderLiveProgress, renderMessage, renderThread, renderTokenHint, roundsCapNote, roundsContinuePrompt, setStickToBottom, showToolError, thinkingBox, toolItem, toolsSection };
