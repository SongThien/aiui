const http = require('node:http');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { fail, validId } = require('./server-workspace');
const { checkProviderResponseSize } = require('./server-live-chat');

const token = () => randomBytes(12).toString('hex');

async function readPromptJson(prompt, messages, signal, timeout, tools) {
  try {
    const response = await fetch(prompt.target, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json',
        ...(prompt.authorization ? { authorization: prompt.authorization } : {}) },
      body: JSON.stringify({ ...prompt.generation, messages, tools, stream: false }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch { signal.throwIfAborted(); }
  return null;
}

async function complete(prompt, body, signal, live, runs) {
  const transport = prompt.target.protocol === 'http:' ? http : https;
  const response = await new Promise((resolve, reject) => {
    const req = transport.request(prompt.target, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'accept-encoding': 'identity',
        ...(prompt.authorization ? { authorization: prompt.authorization } : {}) },
    }, resolve);
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });
  const json = /application\/json/i.test(response.headers['content-type'] || '');
  const ok = response.statusCode >= 200 && response.statusCode < 300;
  const streaming = ok && !json;
  const parts = [];
  let size = 0;
  for await (const bytes of response) {
    if (streaming) {
      runs.data(live, bytes);
    } else {
      size += bytes.length;
      checkProviderResponseSize(size);
      parts.push(bytes);
    }
  }
  if (!ok) throw fail(response.statusCode, 'HTTP ' + response.statusCode + ' — ' + Buffer.concat(parts).toString().slice(0, 400));
  if (json) runs.finishJson(live, Buffer.concat(parts));
  if (!live.complete) throw fail(502, 'Provider stream ended before completion');
}

function createServerTurns({ workspace, liveChats, getPrompt, getTools, providerMessages, invoke, media, providers }) {
  const { delegate } = require('./server-delegation');
  const inspector = require('./server-agent-inspector').createAgentInspector(workspace, liveChats);
  const record = run => run.delegated?.record() ?? workspace.record('chats', run.chatId);
  function publish(run) {
    if (run.delegated) {
      const calls = run.liveCalls || [...run.calls.values()];
      const names = calls.filter(c => c.phase).map(c => c.name);
      run.delegated.call.agentProgress = 'Round ' + run.round + (names.length ? ' · ' + names.join(', ') : ' · Generating…');
    }
    liveChats.touch(run.root || run);
  }
  const prefsFor = async (chat) => {
    const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
    return agentPrefs(normalizeAgentSettings(workspace.store.get('config', 'settings') || {}), chat);
  };

  function checkpoint(run, assistant = run.assistant, history) {
    if (run.delegated) return run.delegated.checkpoint(assistant, history);
    const current = workspace.record('chats', run.chatId);
    const messages = current.value?.messages;
    if (liveChats.active.get(run.chatId) !== run || messages?.at(-1)?.id !== run.assistant.id) throw fail(409, 'The running chat changed');
    if (history) workspace.checkHead(current, history.head);
    const { head, ...delta } = history ?? { head: current.head, keep: messages.length - 1, messages: [assistant] };
    workspace.chatDelta(run.chatId, { head, delta });
  }

  function pause(run, data, gate) {
    const signal = run.controller.signal;
    signal.throwIfAborted();
    if (run.steered || gate?.aborted) return Promise.resolve({});
    return new Promise((resolve, reject) => {
      const abort = () => finish(null, signal.reason);
      const cancelPending = () => { if (data.childSignal?.aborted || !run.waiting?.claim) finish({}); };
      const finish = (value, error) => {
        signal.removeEventListener('abort', abort);
        gate?.removeEventListener('abort', cancelPending);
        clearTimeout(run.claimTimer);
        run.claimTimer = null;
        run.waiting = null;
        if (error) reject(error);
        else resolve(value);
      };
      run.waiting = { ...data, key: token(), finish };
      signal.addEventListener('abort', abort, { once: true });
      gate?.addEventListener('abort', cancelPending, { once: true });
    });
  }

  function status(chatId, id) {
    const run = liveChats.active.get(chatId);
    if (!run?.managed || (id && run.id !== id)) return { done: true };
    const waiting = run.waiting;
    const pending = waiting && !waiting.claim ? {
      key: waiting.key, kind: waiting.kind, call: waiting.call, limit: waiting.limit,
      agentId: waiting.agentId, render: waiting.render, result: waiting.result, assistantId: run.assistant.id, round: run.round,
    } : null;
    return { id: run.id, waiting: pending };
  }

  function action(chatId, body) {
    const run = liveChats.active.get(chatId);
    if (!run?.managed || run.id !== body.id) return { done: true };
    if (body.steer === true) {
      run.steered ||= validId(body.messageId) ? body.messageId : true;
      if (!run.waiting?.claim) run.waiting?.finish({});
      return { ok: true };
    }
    const waiting = run.waiting;
    if (!waiting || waiting.key !== body.key) return { changed: true };
    if (waiting.kind !== 'browser-tool') {
      if (waiting.kind === 'approval' && body.approved === true && body.conversation === true) {
        run.grants.add(JSON.stringify([waiting.agentId, waiting.call.name]));
      }
      waiting.finish({ approved: body.approved === true, more: body.more === true, always: body.always === true });
      return { ok: true };
    }
    if (!waiting.claim && body.claim === true) {
      waiting.claim = token();
      waiting.begin?.();
      // A closed tab may have started a side effect. Never execute the same
      // call again automatically when its outcome is unknown.
      run.claimTimer = setTimeout(() => waiting.finish({}), 180000);
      run.claimTimer.unref();
      return { claim: waiting.claim };
    }
    if (!waiting.claim || waiting.claim !== body.claim) return { changed: true };
    const result = body.result;
    if (!result || typeof result.content !== 'string') throw fail(400, 'Invalid browser tool result');
    waiting.finish({ result });
    return { ok: true };
  }

  function toolQueue(run, tools, createToolQueue, internalCall, early) {
    const signal = run.controller.signal;
    const definitions = new Map(tools.map((tool) => [tool.function.name, tool]));
    const root = run.root || run;
    root.interactionQueue ??= Promise.resolve();
    const interact = (data, gate = signal) => {
      const outcome = root.interactionQueue.then(() => pause(root, run.delegated ? { ...data, childSignal: signal } : data, gate));
      root.interactionQueue = outcome.catch(() => {});
      return outcome;
    };
    const approve = async (call, gate) => {
      const spec = definitions.get(call.name);
      const current = record(run).value;
      const prefs = await prefsFor(current);
      const allowed = (profile) => spec && (!run.delegated || profile.agentId === current.agentId)
        && (spec.function.name === 'agent' || spec.function.name === 'list_available_agents'
          || (profile.agentTools ? profile.agentTools.includes(call.name) : !profile.disabledTools.includes(call.name)));
      const unavailable = { content: 'Tool ' + call.name + ' is unavailable to this agent.', isError: true };
      if (!allowed(prefs)) return unavailable;
      const grant = JSON.stringify([prefs.agentId, call.name]);
      if (prefs.approvalTools.includes(call.name) && !run.grants.has(grant)
        && !(await interact({ kind: 'approval', call, agentId: prefs.agentId }, gate)).approved) {
        return { content: 'Approval was not granted for ' + call.name + '.', isError: true };
      }
      signal.throwIfAborted();
      const latest = await prefsFor(record(run).value);
      if (latest.agentId !== prefs.agentId || !allowed(latest)) return unavailable;
    };
    const execute = async (call, begin, gate) => {
      const spec = definitions.get(call.name);
      if (call.name === 'agent' || call.name === 'list_available_agents') {
        begin();
        const result = await delegate({ run, call, prefsFor, workspace, providers, media, generate, gate, inspector });
        for (const ref of result.media || []) run.delegated?.ids.add(ref.id);
        return result;
      }
      if (spec.serverId === 'alarm') {
        return (await interact({ kind: 'browser-tool', call, begin }, gate)).result
          || { content: 'The browser tool did not return a result.', isError: true };
      }
      begin();
      const result = await invoke(spec, call, run, signal);
      for (const ref of result.media || []) run.delegated?.ids.add(ref.id);
      if (!result.render) return result;
      const { render, ...output } = result;
      return (await interact({ kind: 'browser-tool', call, render, result: output })).result
        || { ...output, isError: true };
    };
    return createToolQueue({
      parallel: run.prefs.parallelTools !== false, early, signal, approve, execute,
      include: (call) => !run.submit || !internalCall(call.name),
      canStart: (call) => definitions.has(call.name),
      update: () => publish(run),
    });
  }

  async function generate(run, input) {
    const { toolRoundLimit } = await import('./js/agents.mjs');
    const { internalCall, readSubmission } = await import('./js/submission.mjs');
    const { speechForSubmission } = await import('./js/tts-config.mjs');
    const { readGenerationUsage } = await import('./js/generation-stats.mjs');
    const { HostedContextManager } = await import('./js/server-context.mjs');
    const { setTurnSummary } = await import('./js/compaction-policy.mjs');
    const { createToolQueue } = await import('./js/tool-queue.mjs');
    run.readUsage = readGenerationUsage;
    const { source, request, toolNames } = input;
    const signal = run.controller.signal;
    const assistant = run.assistant;
    const interruptForSteering = () => {
      if (!run.steered) return false;
      if (typeof run.steered === 'string') assistant.steeringMessageId = run.steered;
      return true;
    };
    const context = new HostedContextManager({
      run, source, continued: input.continued === true, toolNames, prefsFor, getTools, providerMessages, readPromptJson,
      getPrompt: (source, countTarget) => getPrompt(source, countTarget, run.delegated),
      record: () => record(run),
      checkpoint: (message, history) => checkpoint(run, message, history),
      publish: () => publish(run),
    });
    const recordRound = (round) => {
      context.appendAssistantRound(round);
      liveChats.reset(run);
    };
    let limit = run.prefs.unlimitedTurns || input.unlimited === true ? Infinity : toolRoundLimit(run.prefs.agenticTurns);
    let rounds = 0;
    let reminders = 0;
    let recovery = source.delta.recovery;
    let inProgress;
    const currentRound = (calls) => ({
      text: run.submit ? '' : run.text, think: run.think, field: run.field,
      defaultReasoningEffort: run.defaultReasoningEffort, calls,
      usage: run.usage, ms: (run.roundEnded ?? Date.now()) - run.started,
    });
    try {
      while (true) {
        signal.throwIfAborted();
        if (run.round && interruptForSteering()) {
          checkpoint(run);
          break;
        }
        run.round = rounds + 1;
        let drops = 0;
        let retryingOverflow = false;
        let tools;
        let queue;
        let requireSpeech;
        for (;;) {
          liveChats.reset(run);
          const prepared = await context.prepareRequest({ recovery, retryingOverflow });
          const { prompt, messages, stats } = prepared;
          tools = prepared.tools;
          requireSpeech = prompt.requireSpeech;
          run.context = stats;
          if (run.delegated) {
            run.system = prompt.messages.find(m => m.role === 'system')?.content || '';
            run.lastContextTokens = stats?.used;
          }
          publish(run);
          run.defaultReasoningEffort = prompt.defaultReasoningEffort;
          queue = toolQueue(run, tools || [], createToolQueue, internalCall, !recovery && run.prefs.earlyParallelTools !== false);
          run.toolQueue = queue;
          run.roundStarted = run.started;
          liveChats.touch(run);
          try {
            await complete(prompt, {
              ...prompt.generation, stream: true, stream_options: request.stream_options,
              messages, tools,
            }, signal, run, liveChats).finally(() => {
              run.roundEnded = Date.now();
              liveChats.touch(run);
            });
            break;
          } catch (error) {
            if (queue.calls.length) {
              queue.cancelPending();
              inProgress = currentRound(queue.calls);
              await queue.settle();
              throw error;
            }
            signal.throwIfAborted();
            if (!retryingOverflow && /context.{0,40}(?:length|limit|window)|too many tokens|prompt.{0,30}too long/i.test(error.message)) {
              retryingOverflow = true;
              continue;
            }
            if (drops >= 3 || (error.status && ![502, 503, 504].includes(error.status))) throw error;
            drops++;
            await delay(5000, null, { signal });
          } finally {
            run.toolQueue = null;
          }
        }

        rounds++;
        const calls = [...run.calls].sort(([a], [b]) => a - b).map(([, call]) => call).filter(({ name }) => name);
        for (const call of calls) {
          call.id ||= 'call_' + token();
          call.args ||= '{}';
        }
        const work = run.submit ? calls.filter(({ name }) => !internalCall(name)) : calls;
        const submission = run.submit && !work.length && readSubmission(calls, requireSpeech);
        inProgress = currentRound([]);
        if (submission) {
          inProgress.text = submission.answer;
          inProgress.speech = speechForSubmission(run.prefs, submission);
          setTurnSummary(assistant, submission.summary);
        } else if (run.submit && !work.length && input.continued && !requireSpeech) {
          inProgress.text = run.text;
        } else if (run.submit && (!work.length || recovery)) {
          if (interruptForSteering() || reminders >= 2) {
            assistant.aborted = !run.steered || undefined;
            if (run.steered && !inProgress.think && recovery && assistant.rounds.at(-1)?.submissionRetry) {
              delete assistant.rounds.at(-1).submissionRetry;
            }
            recordRound(inProgress);
            inProgress = null;
            break;
          }
          recovery = { id: 'system_' + token(), draft: run.text, reasoning: source.delta.caps?.think && !run.prefs.dropReasoning ? run.think : '', field: run.field || 'reasoning_content' };
          recordRound({ ...inProgress, submissionRetry: true });
          inProgress = null;
          reminders++;
          rounds--;
          continue;
        }
        if (work.length) {
          reminders = 0;
          recovery = undefined;
          inProgress.calls = work;
          run.liveCalls = work;
          liveChats.touch(run);
          queue.finish(work);
          await queue.settle();
          signal.throwIfAborted();
        }
        const interrupted = work.length && interruptForSteering();
        recordRound(inProgress);
        inProgress = null;
        if (!work.length || interrupted) break;
        if (rounds >= limit) {
          const decision = !run.delegated && run.prefs.continueButton !== false ? await pause(run, { kind: 'round-limit', limit }) : {};
          if (!decision.more) {
            if (!interruptForSteering()) assistant.capped = limit;
            checkpoint(run);
            break;
          }
          if (decision.always) limit = Infinity;
          rounds = 0;
        }
      }
    } catch (error) {
      if (liveChats.active.get(run.chatId) !== (run.root || run)) return;
      assistant.aborted = true;
      if (!signal.aborted) assistant.runError = error.message;
      if (inProgress) {
        for (const call of inProgress.calls) {
          if (call.result == null) Object.assign(call, { result: 'Stopped.', isError: true });
        }
        recordRound(inProgress);
      } else if (run.text || run.think) {
        recordRound(currentRound([]));
      } else checkpoint(run);
    } finally {
      if (!run.delegated) liveChats.forget(run);
    }
  }

  async function start(id, input) {
    if (!validId(id)) throw fail(400, 'Invalid turn id');
    const { chatId, head } = input.source;
    const current = workspace.record('chats', chatId);
    if (current.value?.messages.some((message) => Array.isArray(message.serverRunIds) && message.serverRunIds.includes(id))) return { id };
    const existing = liveChats.active.get(chatId);
    if (existing?.id === id && existing.managed) return { id };
    if (existing) throw fail(409, 'This chat already has a running turn');
    if (current.head !== head) throw Object.assign(fail(409, 'Chat prompt revision changed'), { promptStale: true });
    const prefs = await prefsFor(current.value);
    if (input.stopped()) return { id, stopped: true };
    const active = liveChats.active.get(chatId);
    if (active?.managed && active.id === id) return { id };
    if (active) throw fail(409, 'This chat already has a running turn');
    const run = liveChats.start(chatId, head, id, {
      managed: true, noReasoning: prefs.noReasoning, submit: input.toolNames?.includes('submit_answer'),
    });
    if (!run) throw fail(409, 'This chat has no matching assistant draft');
    run.controller = new AbortController();
    run.prefs = prefs;
    const requested = new Set(Array.isArray(input.approvals) ? input.approvals : []);
    run.grants = new Set(prefs.approvalTools.filter((name) => requested.has(name)).map((name) => JSON.stringify([prefs.agentId, name])));
    const a = run.assistant;
    a.rounds ||= [];
    a.toolCalls ||= [];
    a.content ||= '';
    a.thinking ||= '';
    delete a.runError;
    delete a.steeringMessageId;
    const previousIds = Array.isArray(a.serverRunIds) ? a.serverRunIds : [];
    a.serverRunIds = [...previousIds.slice(-31), id];
    try { checkpoint(run); }
    catch (error) { liveChats.forget(run); throw error; }
    void generate(run, input).catch((error) => {
      liveChats.forget(run);
      console.error('Could not finish server turn:', error.message);
    });
    return { id };
  }

  return { start, status, action, inspect: inspector.inspect };
}

module.exports = { createServerTurns };
