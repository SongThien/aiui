const { StringDecoder } = require('node:string_decoder');
const { fail } = require('./server-workspace');

const MAX_PROVIDER_RESPONSE_BYTES = 12 * 1024 * 1024;

function checkProviderResponseSize(bytes) {
  if (bytes > MAX_PROVIDER_RESPONSE_BYTES) throw fail(413, 'Provider response is too large');
}

function countOutput(run, ...parts) {
  if (!run.managed) return;
  for (const part of parts) run.outputBytes += Buffer.byteLength(String(part ?? ''));
  checkProviderResponseSize(run.outputBytes);
}

// A detached completion can be saved only against the assistant snapshot that
// produced it. If the browser already saved a newer snapshot, its write wins.
function liveChat(workspace, onChange) {
  const active = new Map();

  function start(chatId, head, id, { noReasoning, submit, defaultReasoningEffort, managed, requireSpeech }) {
    const saved = workspace.record('chats', chatId);
    const assistant = saved.value?.messages.at(-1);
    if (saved.head !== head || assistant?.role !== 'assistant') return;
    const run = {
      chatId, id, assistant, noReasoning, submit, defaultReasoningEffort, managed, requireSpeech,
      started: Date.now(), decoder: new StringDecoder('utf8'), pending: '',
      text: '', think: '', calls: new Map(), outputBytes: 0, version: 0,
    };
    run.turnStarted = run.started - (assistant.ms || 0);
    if (active.get(chatId)?.managed) return;
    if (active.has(chatId)) forget(active.get(chatId));
    active.set(chatId, run);
    onChange();
    return run;
  }

  function touch(run) {
    run.version++;
    if (active.get(run.chatId) === run) onChange();
  }

  function reset(run) {
    Object.assign(run, { started: Date.now(), decoder: new StringDecoder('utf8'), pending: '',
      text: '', think: '', calls: new Map(), outputBytes: 0, liveCalls: null, complete: false, usage: null, context: null, field: undefined,
      roundStarted: null, roundEnded: null });
    touch(run);
  }

  function data(run, bytes) {
    run.pending += run.decoder.write(bytes);
    let end;
    while ((end = run.pending.indexOf('\n')) >= 0) {
      const event = run.pending.slice(0, end);
      if (run.managed) checkProviderResponseSize(Buffer.byteLength(event));
      const line = event.trim();
      run.pending = run.pending.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { run.complete = true; continue; }
      let chunk;
      try { chunk = JSON.parse(payload); } catch { continue; }
      append(run, chunk);
    }
    if (run.managed) checkProviderResponseSize(Buffer.byteLength(run.pending));
  }

  function append(run, chunk) {
    const delta = chunk?.choices?.[0]?.delta || chunk?.choices?.[0]?.message;
    const previousUsage = run.usage;
    if (run.readUsage) run.usage = run.readUsage(run.usage, chunk);
    else if (chunk?.usage) run.usage = chunk.usage;
    if (!delta) {
      if (run.usage !== previousUsage) touch(run);
      return;
    }
    run.version++;
    const text = typeof delta.content === 'string' ? delta.content : '';
    const thinking = delta.reasoning_content || delta.reasoning;
    countOutput(run, text, typeof thinking === 'string' ? thinking : '');
    run.text += text;
    if (!run.noReasoning && typeof thinking === 'string' && thinking) {
      run.think += thinking;
      run.field = delta.reasoning_content ? 'reasoning_content' : 'reasoning';
    }
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const [position, call] of calls.entries()) {
      if (!call || typeof call !== 'object') continue;
      const index = call.index ?? position;
      const existing = run.calls.get(index);
      const previous = existing || { id: '', name: '', args: '' };
      if (run.toolQueue?.has(previous)) continue;
      const name = call.function?.name || '';
      const args = call.function?.arguments || '';
      // Charge new entries even when a provider sends an empty tool delta.
      if (!existing && run.managed) run.outputBytes += 32;
      countOutput(run, call.id && call.id !== previous.id ? call.id : '', name, args);
      if (call.id) previous.id = call.id;
      previous.name += name;
      previous.args += args;
      run.calls.set(index, previous);
    }
    if (calls.length) run.toolQueue?.stream(run.calls);
    if (active.get(run.chatId) === run) onChange();
  }

  function finishJson(run, bytes) {
    let chunk;
    try { chunk = JSON.parse(bytes.toString('utf8')); } catch { return; }
    if (!chunk?.choices?.length) return;
    append(run, chunk);
    run.complete = true;
  }

  function snapshot(run) {
    const now = Date.now();
    const calls = run.liveCalls || [...run.calls].sort(([a], [b]) => a - b).map(([, call]) => call)
      .filter(({ name }) => name && name !== 'submit_answer' && name !== 'system_request');
    return {
      chatId: run.chatId, id: run.id, msgId: run.assistant.id, version: run.version,
      roundCount: run.assistant.rounds?.length || 0, managed: run.managed,
      elapsedMs: now - run.turnStarted,
      roundElapsedMs: run.roundStarted == null ? undefined : (run.roundEnded ?? now) - run.roundStarted,
      roundStreaming: run.roundStarted != null && run.roundEnded == null,
      context: run.context, usage: run.usage, compacting: run.compacting, compactionTarget: run.compactionTarget,
      cur: { text: run.submit ? '' : run.text, think: run.think, field: run.field, defaultReasoningEffort: run.defaultReasoningEffort, calls },
    };
  }

  async function save(run) {
    const { readSubmission } = await import('./js/submission.mjs');
    const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
    const { speechForSubmission } = await import('./js/tts-config.mjs');
    if ((run.acknowledged && !run.detached) || active.get(run.chatId) !== run) return;
    try {
      const current = workspace.record('chats', run.chatId);
      const messages = current.value?.messages;
      const base = messages?.at(-1);
      if (base?.id !== run.assistant.id || JSON.stringify(base) !== JSON.stringify(run.assistant)) return;
      const { cur } = snapshot(run);
      const rounds = base.rounds || [];
      const submission = run.submit && !cur.calls.length && readSubmission([...run.calls.values()], run.requireSpeech);
      const text = submission ? submission.answer : run.text;
      const ms = run.ended - run.started;
      const aborted = !run.complete || !!cur.calls.length || (run.submit && !submission);
      const speech = submission && !aborted && speechForSubmission(
        agentPrefs(normalizeAgentSettings(workspace.store.get('config', 'settings') || {}), current.value), submission,
      );
      const message = {
        ...base, content: (base.content || '') + text, thinking: (base.thinking || '') + run.think,
        thinkField: run.field || base.thinkField,
        rounds: text || run.think || run.usage
          ? [...rounds, { ...cur, text, calls: [], usage: run.usage, ms, ...(speech ? { speech } : {}) }]
          : rounds,
        ms: (base.ms || 0) + ms,
        ...(submission ? { turnSummary: submission.summary } : {}),
        ...(aborted ? { aborted: true } : {}),
      };
      if (run.usage) {
        message.usage = {
          prompt_tokens: (base.usage?.prompt_tokens || 0) + (run.usage.prompt_tokens ?? run.usage.prompt_eval_count ?? 0),
          completion_tokens: (base.usage?.completion_tokens || 0) + (run.usage.completion_tokens ?? run.usage.eval_count ?? 0),
        };
        message.usage.total_tokens = message.usage.prompt_tokens + message.usage.completion_tokens;
      }
      workspace.chatDelta(run.chatId, {
        head: current.head, delta: { keep: messages.length - 1, messages: [message] },
      });
    } finally { forget(run); }
  }

  function forget(run) {
    clearTimeout(run.timer);
    if (active.get(run.chatId) === run) {
      active.delete(run.chatId);
      onChange();
    }
  }

  function settle(run) {
    if (!run.ended || !run.disconnected || (run.acknowledged && !run.detached)
      || run.timer || active.get(run.chatId) !== run) return;
    // The owning tab may still be alive and using /api/resume after a socket cut.
    // Give it time to consume and acknowledge the buffer before persisting it.
    run.timer = setTimeout(() => {
      save(run).catch((error) => console.error('Could not save detached chat:', error.message));
    }, run.detached ? 0 : 10000);
    run.timer.unref();
  }

  return { active, start, data, finishJson, snapshot, forget, settle, save, reset, touch };
}

module.exports = { checkProviderResponseSize, liveChat };
