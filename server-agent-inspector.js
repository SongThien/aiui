const { randomUUID } = require('node:crypto');
const { fail, validId } = require('./server-workspace');

function excerpt(value) {
  if (typeof value !== 'string') return '';
  return value.length > 30000 ? value.slice(0, 15000) + '\n… truncated …\n' + value.slice(-15000) : value;
}

function activity({ text, calls = [] }) {
  return { text: excerpt(text), calls: calls.map(({ name, phase, args, result, isError, inspectionId }) => ({
    name, phase, args: excerpt(args), result: result == null ? undefined : excerpt(result), isError, inspectionId,
  })) };
}

function snapshot(child, status) {
  const { assistant, delegated, modelId, startedAt, controller } = child;
  const user = delegated.record().value.messages[0];
  const rounds = (status ? assistant.rounds : assistant.rounds.slice(-30)).map(activity);
  const calls = child.liveCalls || [...(child.calls?.values() || [])];
  if (!status && child.round && (child.text || calls.length || rounds.length)) rounds.push(activity({ text: child.text, calls }));
  const usage = [assistant.usage, child.usage].filter(Boolean).map(u => ({
    prompt_tokens: u.prompt_tokens ?? u.prompt_eval_count,
    completion_tokens: u.completion_tokens ?? u.eval_count ?? u.decode_tokens,
    decode_rate: u.decode_rate,
  }));
  return {
    name: delegated.call.agentName, modelId, round: child.round || 1,
    status: status || (controller.signal.aborted ? 'Stopping' : delegated.call.agentProgress || 'Starting'),
    done: !!status, elapsedMs: Date.now() - startedAt, usage, contextTokens: child.context?.used ?? child.lastContextTokens,
    generationMs: (assistant.ms || 0) + (child.roundStarted ? (child.roundEnded || Date.now()) - child.roundStarted : 0),
    system: child.system ?? child.prefs.systemPrompt, task: user.content, media: user.media,
    rounds, error: assistant.runError,
  };
}

// Only the ID goes into the chat. Store the final snapshot separately so it
// survives restarts without being replayed to the parent model.
function createAgentInspector(workspace, liveChats) {
  const active = new Map();
  function track(child) {
    const id = randomUUID();
    const call = child.delegated.call;
    call.inspectionId = id;
    active.set(id, child);
    return () => {
      active.delete(id);
      if (liveChats.active.get(child.chatId) !== child.root) return;
      const status = child.controller.signal.aborted ? 'Stopped'
        : child.assistant.aborted || child.assistant.capped || !child.assistant.rounds.at(-1)?.text?.trim() ? 'Failed' : 'Completed';
      try {
        workspace.store.put('inspections/' + child.chatId, id, snapshot(child, status));
      } catch (error) {
        delete call.inspectionId;
        console.warn('Could not archive sub-agent inspection:', error.message);
      }
    };
  }
  function inspect(chatId, id, stop) {
    const child = active.get(id);
    if (!child || child.chatId !== chatId) {
      const saved = validId(chatId) && validId(id) && workspace.store.get('inspections/' + chatId, id);
      if (saved) return saved;
      throw fail(404, 'No saved inspection for this call.');
    }
    if (stop) child.controller.abort();
    return snapshot(child);
  }
  return { inspect, track };
}

module.exports = { createAgentInspector };
