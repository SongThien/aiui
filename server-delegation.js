const { randomUUID } = require('node:crypto');
const { providerForChat } = require('./server-prompt');

function attachments(uris, run, workspace, media, caps, prefs) {
  if (!Array.isArray(uris) || uris.length > 16) throw Error('Expected up to 16 stored media links.');
  const files = [], refs = [];
  for (const uri of new Set(uris)) {
    const id = typeof uri === 'string' && /^aiui-media:\/\/([\w-]+)$/.exec(uri)?.[1];
    const meta = id && workspace.store.get('media', id);
    if (!meta?.owners?.includes(run.chatId) || (run.delegated && !run.delegated.ids.has(id))) {
      throw Error('Expected an available aiui-media:// link from this conversation.');
    }
    const { kind, mime, name, bytes } = meta;
    if (kind === 'image' ? !caps.vision : kind === 'audio' ? !caps.audio :
      kind === 'video' ? !caps.video || prefs.sendOriginalVideo === false : kind !== 'pdf') {
      throw Error('Unsupported sub-agent attachment: ' + kind);
    }
    const file = { kind, mime, name, mediaId: id };
    if (kind !== 'image') {
      file.dataUrl = media.asData(id);
      if (!file.dataUrl) throw Error('Stored media unavailable.');
      if (kind === 'audio') file.format = mime === 'audio/mpeg' ? 'mp3' : mime.split('/')[1];
    } else if (!meta.model && prefs.imageStore !== 'original') {
      throw Error('Stored image has no model preview.');
    }
    files.push(file);
    refs.push({ id, kind, mime, name, bytes });
  }
  return { files, media: refs };
}

// An isolated history for the normal hosted context manager. Never register a
// second live chat or persist the child's reasoning in the parent's history.
function localHistory(chat) {
  let head = randomUUID();
  return {
    record: () => ({ head, value: chat }),
    checkpoint(message, history) {
      if (history) {
        if (history.head !== head) throw Error('Sub-agent history changed.');
        chat.messages = chat.messages.slice(0, history.keep).concat(history.messages || []);
        Object.assign(chat, history.meta);
      } else chat.messages[chat.messages.length - 1] = message;
      head = randomUUID();
    },
  };
}

async function delegate({ run, call, prefsFor, workspace, providers, media, generate, gate, inspector }) {
  const { availableAgents, agentPrefs } = await import('./js/agents.mjs');
  const { capsOf } = await import('./js/model-caps.mjs');
  const current = () => run.delegated?.record().value ?? workspace.record('chats', run.chatId).value;
  const allowed = prefs => availableAgents(prefs, run.delegated?.ancestors, run.delegated?.depth);
  const prefs = await prefsFor(current());
  if (prefs.agentId !== run.prefs.agentId) throw Error('Calling agent changed.');
  if (call.name === 'list_available_agents') {
    return { content: JSON.stringify(allowed(prefs).map(({ id, name, description }) => ({ id, name, description }))) };
  }
  const args = JSON.parse(call.args);
  if (!args || typeof args.task !== 'string' || !args.task.trim() || args.task.length > 32000 ||
    Object.keys(args).some(key => !['agent', 'task', 'media'].includes(key))) throw Error('Expected agent, task and optional media.');
  const caller = prefs.agents.find(a => a.id === prefs.agentId);
  run.children ??= new Set();
  while (run.children.size >= caller.maxConcurrentAgents) {
    call.phase = 'queued';
    await Promise.race(run.children);
    gate.throwIfAborted();
  }
  let release;
  const slot = new Promise(resolve => { release = resolve; });
  run.children.add(slot);
  try {
    const latest = await prefsFor(current());
    gate.throwIfAborted();
    const target = allowed(latest).find(a => a.id === args.agent);
    if (!target || latest.agentId !== caller.id) throw Error('Agent unavailable. Use list_available_agents.');
    const store = providers();
    const provider = target.delegateProvider ? store.providers.find(p => p.id === target.delegateProvider) : providerForChat(store, current());
    if (!provider) throw Error('Sub-agent provider unavailable.');
    const modelId = target.delegateProvider ? target.delegateModel : provider.model;
    const caps = capsOf(provider, modelId);
    const user = { role: 'user', id: randomUUID(), content: args.task,
      ...attachments(args.media === undefined ? [] : args.media, run, workspace, media, caps, latest) };
    const assistant = { role: 'assistant', id: randomUUID(), content: '', thinking: '', rounds: [], toolCalls: [] };
    const chat = { id: run.chatId, agentId: target.id, providerId: provider.id, modelId,
      reasoningEffort: target.delegateEffort, messages: [user, assistant] };
    const delegated = { ...localHistory(chat), call, temperature: target.delegateTemperature,
      ids: new Set(user.media.map(r => r.id)), ancestors: [...(run.delegated?.ancestors || []), caller.id],
      depth: Math.min(run.delegated?.depth ?? Infinity, caller.maxAgentDepth) - 1 };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    gate.throwIfAborted();
    gate.addEventListener('abort', cancel, { once: true });
    const child = { chatId: run.chatId, managed: true, version: 0, assistant, delegated, modelId, startedAt: Date.now(),
      root: run.root || run, grants: run.grants, controller, prefs: agentPrefs(latest, chat),
      submit: latest.compactMode === 'submit' && caps.tools, noReasoning: latest.noReasoning };
    call.phase = 'running';
    call.agentName = target.name;
    const finishInspection = inspector.track(child);
    try {
      await generate(child, { request: { stream_options: { include_usage: true } }, source: { chatId: run.chatId, delta: { kind: 'chat', caps } } });
    } finally {
      gate.removeEventListener('abort', cancel);
      finishInspection();
      call.agentMs = Date.now() - child.startedAt;
      delete call.agentProgress;
    }
    gate.throwIfAborted();
    if (controller.signal.aborted) return { isError: true, content: JSON.stringify({ agent: target.id, status: 'stopped' }) };
    if (assistant.aborted || assistant.capped) throw Error(assistant.runError || 'Sub-agent stopped before completing the task.');
    const answer = assistant.rounds.at(-1)?.text || '';
    if (!answer.trim()) throw Error('Sub-agent returned no answer.');
    const outputs = new Map(assistant.toolCalls.flatMap(tc => tc.media || []).map(ref => [ref.id, ref]));
    const refs = [...outputs.values()];
    return { content: JSON.stringify({ agent: target.id, status: 'completed', answer, media: refs.map(r => 'aiui-media://' + r.id) }),
      media: refs, images: refs.filter(r => r.kind === 'image').map(r => 'aiui-media://' + r.id) };
  } finally {
    run.children.delete(slot);
    release();
  }
}

module.exports = { delegate };
