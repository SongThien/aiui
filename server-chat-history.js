const { fail } = require('./server-workspace');

async function compactEarlier(workspace, id, body) {
  const { head, before } = body;
  const current = workspace.record('chats', id);
  if (!current.value) throw fail(404, 'Chat unavailable');
  workspace.checkHead(current, head);
  const chat = current.value;
  const { messages } = chat;
  if (!Number.isInteger(before) || before <= 0 || before > messages.length) {
    throw fail(400, 'Invalid earlier-history compaction');
  }
  const [core, { startsChatTurn }, { agentPrefs, normalizeAgentSettings }, { useSavedToolSummary }] = await Promise.all([
    import('./js/prompt-data.mjs'), import('./js/chat-window.mjs'),
    import('./js/agents.mjs'), import('./js/compaction-policy.mjs'),
  ]);
  const settings = workspace.store.get('config', 'settings') || {};
  const prefs = agentPrefs(normalizeAgentSettings(settings), chat);
  const first = core.checkpointIndex(chat) + 1;
  const end = Math.min(before, messages.findLastIndex(startsChatTurn));
  let changed = false;
  const stripped = core.strippedMessageIds(chat);
  for (let i = first; i < end; i++) {
    const entry = messages[i];
    if (!stripped.has(entry.id) && useSavedToolSummary(entry, prefs)) changed = true;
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
