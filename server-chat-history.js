const { fail } = require('./server-workspace');

async function compactEarlier(workspace, id, body) {
  const { head, before, limit, caps = {} } = body;
  const current = workspace.record('chats', id);
  if (!current.value) throw fail(404, 'Chat unavailable');
  workspace.checkHead(current, head);
  const chat = current.value;
  const { messages } = chat;
  if (!Number.isInteger(before) || before <= 0 || before > messages.length || !Number.isFinite(limit) || limit < 1) {
    throw fail(400, 'Invalid earlier-history compaction');
  }
  const [core, { estimatePrompt }, { startsChatTurn }, { agentPrefs, normalizeAgentSettings }] = await Promise.all([
    import('./js/prompt-data.mjs'), import('./js/prompt-estimate.mjs'), import('./js/chat-window.mjs'),
    import('./js/agents.mjs'),
  ]);
  const settings = workspace.store.get('config', 'settings') || {};
  const prefs = agentPrefs(normalizeAgentSettings(settings), chat);
  const covered = chat.summaryTo ? messages.findIndex((message) => message.id === chat.summaryTo) : -1;
  const protectedTurns = new Set(messages.filter((message) => {
    return message.role === 'assistant' && !message.aborted && message.rounds?.some((round) => round.calls?.length);
  }).slice(-2));
  let changed = false;
  for (let i = covered + 1; i < before; i++) {
    const entry = messages[i];
    if (entry.role !== 'assistant' || entry.contextStripped || protectedTurns.has(entry)) continue;
    const rounds = entry.rounds || [];
    const lastTool = rounds.reduce((index, round, at) => round.calls?.length ? at : index, -1);
    if (lastTool < 0) continue;
    const upto = lastTool + 1;
    if (prefs.compactMode === 'background' || !prefs.compactMode) {
      if (entry.contextFold || entry.earlySummary || typeof entry.contextAnswerOnly === 'string') continue;
      const cache = Object.keys(entry.prefetched || {}).map(Number)
        .filter((count) => count >= upto && count <= rounds.length).sort((a, b) => a - b)[0];
      if (cache != null) {
        entry.earlySummary = entry.prefetched[cache];
        entry.roundsFrom = cache;
      } else {
        const answer = rounds.slice(upto).map((round) => round.text || '').filter(Boolean).join('\n\n').trim();
        if (!answer) continue;
        entry.contextAnswerOnly = answer;
      }
    } else {
      if (entry.contextFold?.complete && entry.contextFold.upto === upto) continue;
      entry.contextFold = { upto, complete: true };
    }
    changed = true;
  }

  let used = estimatePrompt(core.replayChat(chat, prefs, caps));
  const earlierPrefs = { ...prefs, systemPrompt: "" };
  const promptOverhead = estimatePrompt(core.replayChat({ messages: [] }, earlierPrefs, caps));
  const starts = [];
  for (let i = 0; i < before; i++) if (startsChatTurn(messages[i])) starts.push(i);
  starts.push(before);
  for (let index = 0; used > limit && index < starts.length - 1; index++) {
    if (starts[index] <= covered || starts[index + 1] >= messages.length) continue;
    const turn = messages.slice(starts[index], starts[index + 1]);
    if (turn.some((message) => protectedTurns.has(message)) || turn.every((message) => message.contextStripped)) continue;
    const tokens = estimatePrompt(core.replayChat({ messages: turn }, earlierPrefs, caps)) - promptOverhead;
    for (const message of turn) message.contextStripped = true;
    used -= Math.max(0, tokens);
    changed = true;
  }

  if (changed) {
    const fresh = workspace.record('chats', id);
    workspace.checkHead(fresh, head);
  }
  const result = changed ? workspace.changed('chats', id, chat) : current;
  return { changed, head: result.head };
}

async function updateContextSummary(workspace, liveChats, id, body) {
  const { changeContextSummary, installContextSummary } = await import('./js/context-inspection.mjs');
  const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
  const { head, key, field, text, undo } = body || {};
  if (typeof key !== 'string' || (undo !== true && (typeof text !== 'string' || !text.trim()))) {
    throw fail(400, 'Invalid context summary update');
  }
  const current = workspace.record('chats', id);
  if (!current.value) throw fail(404, 'Chat unavailable');
  workspace.checkHead(current, head);
  if (liveChats.active.has(id)) throw fail(409, 'Wait for the chat to finish before updating its summary');
  const prefs = agentPrefs(normalizeAgentSettings(workspace.store.get('config', 'settings') || {}), current.value);
  let change;
  try { change = changeContextSummary(current.value, prefs.compactMode, key, text, undo === true); }
  catch (error) { throw fail(409, error.message); }
  if (change.field !== field) throw fail(409, 'The summary source changed');
  installContextSummary(current.value, change);
  const result = workspace.changed('chats', id, current.value);
  return { head: result.head, change };
}

module.exports = { compactEarlier, updateContextSummary };
