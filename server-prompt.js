const { fail, validId } = require('./server-workspace');

function providerForChat(providers, chat) {
  const selected = providers.providers.find((p) => p.id === chat?.providerId);
  if (selected) return chat.modelId ? { ...selected, model: chat.modelId } : selected;
  return providers.providers.find((p) => p.id === providers.active) || providers.providers[0];
}

function providerUrl(provider) {
  const base = String(provider?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw fail(400, 'The chat has no configured provider URL');
  try {
    return new URL(/^https?:\/\//i.test(base) ? base : 'https://' + base);
  } catch { throw fail(400, 'Invalid saved provider URL'); }
}

async function reminder(recovery, requireSpeech) {
  if (recovery == null) return [];
  const { id, draft, reasoning, field } = recovery;
  if (!validId(id) || !id.startsWith("system_") || (draft != null && typeof draft !== "string")
    || (reasoning != null && typeof reasoning !== "string") || !["reasoning_content", "reasoning"].includes(field)) {
    throw fail(400, 'Invalid prompt reminder');
  }
  const { submissionReminder } = await import('./js/submission.mjs');
  return submissionReminder(id, draft, reasoning, field, requireSpeech);
}

function applyPasses(core, messages, passes) {
  if (passes == null) return messages;
  if (!Array.isArray(passes) || passes.length > 12) throw fail(400, 'Invalid context passes');
  for (const pass of passes) {
    if (!Array.isArray(pass)) throw fail(400, 'Invalid context pass');
    const [kind, limit] = pass;
    if (kind === 'attachments') core.dropOldAttachments(messages);
    else if (kind === 'tools' && core.TOOL_CAPS.includes(limit)) core.capToolOutput(messages, limit);
    else if (kind === 'answers' && core.ANSWER_CAPS.includes(limit)) core.capAnswers(messages, limit);
    else throw fail(400, 'Invalid context pass');
  }
  return messages;
}

async function storedPrompt(workspace, providers, source, countTarget, delegated) {
  const { chatId, head, delta } = source;
  if (!validId(chatId) || typeof head !== 'string' || !delta) throw fail(400, 'Invalid prompt source');
  const saved = delegated?.record() ?? workspace.record('chats', chatId);
  if (!saved.value) throw fail(404, 'The chat is unavailable on the server');
  if (saved.head !== head) throw Object.assign(fail(409, 'Chat prompt revision changed'), { promptStale: true });
  const chat = saved.value;
  const provider = providerForChat(providers, chat);
  const base = providerUrl(provider);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw fail(400, 'Invalid provider URL');
  const target = new URL(base.href);
  target.pathname = target.pathname.replace(/\/+$/, '') + '/chat/completions';
  if (countTarget) {
    let count;
    try { count = new URL(countTarget); }
    catch { throw fail(400, 'Invalid tokenizer URL'); }
    if (count.origin !== target.origin || !/\/chat\/completions\/input_tokens\/?$/.test(count.pathname)) {
      throw fail(400, 'Tokenizer must belong to the saved provider');
    }
    target.pathname = count.pathname;
    target.search = count.search;
  }
  const core = await import('./js/prompt-data.mjs');
  const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
  const { requiresSpeech } = await import('./js/tts-config.mjs');
  const workspacePrefs = workspace.store.get('config', 'settings') || {};
  const prefs = agentPrefs(normalizeAgentSettings(workspacePrefs), chat);
  if (delegated) {
    if (prefs.agentId !== chat.agentId || provider?.id !== chat.providerId) throw fail(409, 'Sub-agent or provider unavailable');
    prefs.tts = null;
  }
  const requireSpeech = requiresSpeech(prefs);
  if (typeof delta.sendOriginalVideo === 'boolean') prefs.sendOriginalVideo = delta.sendOriginalVideo;
  const caps = { vision: !!delta.caps?.vision, video: !!delta.caps?.video, think: !!delta.caps?.think, tools: !!delta.caps?.tools };
  let messages;
  let summaryTokens;
  let historyTrimPasses = 0;
  if (delta.kind === 'chat') {
    let startAt = 0;
    if (delta.fromTurn != null) {
      const { startsChatTurn } = await import('./js/chat-window.mjs');
      startAt = chat.messages.findIndex((message) => message.id === delta.fromTurn && startsChatTurn(message));
      if (startAt < 0) throw fail(400, 'Invalid prompt turn');
    }
    messages = core.replayChat(chat, prefs, caps, {
      startAt, rawTurn: delta.rawTurn === true, omitRollingSummary: delta.omitRollingSummary === true,
    });
    historyTrimPasses = core.historyTrimPasses(chat);
  } else if (delta.kind === 'title') {
    messages = core.titleMessages(chat, workspacePrefs.titlePrompt);
  } else if (delta.kind === 'shorten-summary') {
    const { replayNotes, summaryPart } = await import('./js/summary-core.mjs');
    const note = replayNotes(chat, prefs.compactMode).find(n => n.field === delta.field && n.assistantId === delta.assistantId);
    if (!note) throw fail(409, 'Summary is no longer in context');
    if (countTarget && !delta.part) messages = [{ role: 'user', content: delta.blank ? '' : note.text }];
    else {
      messages = summaryPart(note.text, delta.part, true);
      summaryTokens = 2048;
    }
  } else if (delta.kind === 'stripped-summary') {
    const { ids, maxChars, maxTokens } = delta;
    const selected = new Set(Array.isArray(ids) ? ids : []);
    if (!selected.size || selected.size !== ids.length
      || chat.messages.filter(message => selected.has(message.id)).length !== selected.size
      || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > 24000) {
      throw fail(400, 'Invalid stripped summary range');
    }
    summaryTokens = Math.min(core.stripSummaryTokenLimit(maxTokens), core.stripSummaryTokenLimit(prefs.stripSummaryTokens));
    messages = core.strippedSummaryPrompt(chat, ids, maxChars, summaryTokens, false, prefs.compactMode);
  } else if (delta.kind === 'original-context-summary') {
    const { key, maxChars, maxTokens } = delta;
    if (!['checkpoint', 'stripped'].includes(key) || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > 24000) {
      throw fail(400, 'Invalid original summary range');
    }
    const { inspectContext } = await import('./js/context-inspection.mjs');
    const entry = inspectContext(chat, prefs.compactMode).entries.get(key);
    const present = new Set(chat.messages.map(({ id }) => id));
    if (!entry?.ids.length || entry.ids.some((id) => !present.has(id))) throw fail(409, 'Original turns are unavailable');
    summaryTokens = Math.min(core.stripSummaryTokenLimit(maxTokens), core.stripSummaryTokenLimit(prefs.stripSummaryTokens));
    messages = core.strippedSummaryPrompt(chat, entry.ids, maxChars, summaryTokens, true);
  } else if (delta.kind === 'summary') {
    const { assistantId, from, upto, flatLength } = delta;
    const assistant = chat.messages.find((item) => item.id === assistantId && item.role === 'assistant');
    if (!Array.isArray(assistant?.rounds) || !Number.isInteger(from) || !Number.isInteger(upto)
      || from < 0 || upto <= from || upto > assistant.rounds.length) throw fail(400, 'Invalid summary range');
    if (delta.part) {
      const { summaryPart } = await import('./js/summary-core.mjs');
      messages = summaryPart(core.roundsTranscript(chat, assistant, from, upto), delta.part);
    } else if (flatLength == null) messages = core.replaySummary(chat, prefs, caps, assistant, from, upto);
    else {
      if (!Number.isInteger(flatLength) || flatLength < 0) throw fail(400, 'Invalid summary length');
      const text = core.roundsTranscript(chat, assistant, from, upto).slice(0, flatLength);
      messages = [{ role: 'user', content: text + '\n\n' + core.SUMMARIZE_NUDGE }];
    }
  } else throw fail(400, 'Unknown prompt source');

  const { modelReasoning, samplingOptions } = await import('./js/sampling-core.mjs');
  const reasoning = modelReasoning(provider, chat);
  const generation = {};
  let configuredTools;
  if (delta.kind === 'chat' && !countTarget) {
    const options = samplingOptions({ autoSamplers: true, ...prefs }, reasoning);
    configuredTools = options.tools;
    delete options.tools;
    delete options.messages;
    Object.assign(generation, options);
    if (delegated && delegated.temperature !== '') generation.temperature = delegated.temperature;
    if (delta.recovery) {
      const { allowSubmission } = await import('./js/submission.mjs');
      allowSubmission(generation);
    }
  } else if (!countTarget && prefs.samplingMode === 'custom') {
    generation.temperature = 0.3;
    if (delta.kind === 'title') generation.max_tokens = 512;
  }
  generation.model = provider.model || undefined;
  if (summaryTokens && !countTarget) generation.max_tokens = summaryTokens;
  const key = provider.apiKey;
  const authorization = key ? (/^bearer /i.test(key) ? key : 'Bearer ' + key) : null;
  messages = applyPasses(core, messages, delta.passes);
  if (delta.kind === 'chat') historyTrimPasses = Math.max(historyTrimPasses, core.requestedTrimPasses(delta.passes));
  if (delta.kind === 'chat' && delta.recovery != null) messages = messages.concat(await reminder(delta.recovery, requireSpeech));
  messages = core.limitProviderImages(messages, core.modelImageLimit(provider));
  const defaultReasoningEffort = reasoning.effort ? undefined : reasoning.defaultEffort || undefined;
  const { availableAgents } = await import('./js/agents.mjs');
  const delegate = caps.tools && availableAgents(prefs, delegated?.ancestors, delegated?.depth).length > 0;
  return { target, messages, generation, authorization, configuredTools, delegate, defaultReasoningEffort, historyTrimPasses, requireSpeech };
}

module.exports = { providerForChat, storedPrompt };
