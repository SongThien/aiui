const http = require('node:http');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { fail, validId } = require('./server-workspace');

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
  const parts = [];
  let size = 0;
  for await (const bytes of response) {
    size += bytes.length;
    if (size > 12 * 1024 * 1024) throw fail(413, 'Provider response is too large');
    if (ok && !json) runs.data(live, bytes);
    else parts.push(bytes);
  }
  if (!ok) throw fail(response.statusCode, 'HTTP ' + response.statusCode + ' — ' + Buffer.concat(parts).toString().slice(0, 400));
  if (json) runs.finishJson(live, Buffer.concat(parts));
  if (!live.complete) throw fail(502, 'Provider stream ended before completion');
}

function createServerTurns({ workspace, liveChats, getPrompt, getTools, providerMessages, invoke }) {
  const prefsFor = async (chat) => {
    const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
    return agentPrefs(normalizeAgentSettings(workspace.store.get('config', 'settings') || {}), chat);
  };

  function checkpoint(run, assistant = run.assistant) {
    const current = workspace.record('chats', run.chatId);
    const messages = current.value?.messages;
    if (liveChats.active.get(run.chatId) !== run || messages?.at(-1)?.id !== run.assistant.id) throw fail(409, 'The running chat changed');
    workspace.chatDelta(run.chatId, {
      head: current.head, delta: { keep: messages.length - 1, messages: [assistant] },
    });
  }

  function pause(run, data) {
    const signal = run.controller.signal;
    signal.throwIfAborted();
    if (run.steered) return Promise.resolve({});
    return new Promise((resolve, reject) => {
      const abort = () => finish(null, signal.reason);
      const finish = (value, error) => {
        signal.removeEventListener('abort', abort);
        clearTimeout(run.claimTimer);
        run.claimTimer = null;
        run.waiting = null;
        if (error) reject(error);
        else resolve(value);
      };
      run.waiting = { ...data, key: token(), finish };
      signal.addEventListener('abort', abort, { once: true });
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
      run.steered = true;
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

  async function execute(run, calls, tools) {
    const signal = run.controller.signal;
    const definitions = new Map(tools.map((tool) => [tool.function.name, tool]));
    let interactionQueue = Promise.resolve();
    const interact = (data) => {
      const outcome = interactionQueue.then(() => pause(run, data));
      interactionQueue = outcome;
      return outcome;
    };
    const exec = async (call) => {
      const spec = definitions.get(call.name);
      const current = workspace.record('chats', run.chatId).value;
      const prefs = await prefsFor(current);
      const allowed = spec && (prefs.agentTools ? prefs.agentTools.includes(call.name) : !prefs.disabledTools.includes(call.name));
      const unavailable = { content: 'Tool ' + call.name + ' is unavailable to this agent.', isError: true };
      const denied = { content: 'Approval was not granted for ' + call.name + '.', isError: true };
      let result = unavailable;
      if (allowed) {
        const grant = JSON.stringify([prefs.agentId, call.name]);
        if (prefs.approvalTools.includes(call.name) && !run.grants.has(grant)) {
          // Each call still needs its own decision. Serialize prompts even
          // when the provider asked for parallel execution.
          if (!(await interact({ kind: 'approval', call, agentId: prefs.agentId })).approved) {
            Object.assign(call, { result: denied.content, isError: true });
            liveChats.touch(run);
            return;
          }
        }
        signal.throwIfAborted();
        const latest = await prefsFor(workspace.record('chats', run.chatId).value);
        const stillAllowed = latest.agentId === prefs.agentId
          && (latest.agentTools ? latest.agentTools.includes(call.name) : !latest.disabledTools.includes(call.name));
        if (!stillAllowed) {
          Object.assign(call, { result: unavailable.content, isError: true });
          liveChats.touch(run);
          return;
        }
        try {
          if (spec.serverId === 'alarm' || spec.function.name === 'canvas__render') {
            // Browser rendering and the alarm UI share this run's interaction slot.
            result = (await interact({ kind: 'browser-tool', call })).result
              || { content: 'The browser tool did not return a result.', isError: true };
          } else {
            result = await invoke(spec, call, run, signal);
            if (result.render) {
              const { render, ...output } = result;
              result = (await interact({ kind: 'browser-tool', call, render, result: output })).result
                || { ...output, isError: true };
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          result = { content: 'Tool call failed: ' + error.message, isError: true };
        }
      }
      signal.throwIfAborted();
      call.result = result.content;
      call.isError = !!result.isError;
      if (result.images?.length) call.images = result.images;
      if (result.media?.length) call.media = result.media;
      liveChats.touch(run);
    };
    if (run.prefs.parallelTools === false) {
      for (const call of calls) await exec(call);
    } else await Promise.all(calls.map(exec));
  }

  async function generate(run, input) {
    const { toolRoundLimit } = await import('./js/agents.mjs');
    const { internalCall, readSubmission } = await import('./js/submission.mjs');
    const { inputTokens, readGenerationUsage, sumGenerationUsage } = await import('./js/generation-stats.mjs');
    const { TOOL_CAPS, ANSWER_CAPS } = await import('./js/prompt-data.mjs');
    run.readUsage = readGenerationUsage;
    const { source, request, toolNames } = input;
    const signal = run.controller.signal;
    const assistant = run.assistant;
    let limit = run.prefs.unlimitedTurns || input.unlimited === true ? Infinity : toolRoundLimit(run.prefs.agenticTurns);
    let rounds = 0;
    let reminders = 0;
    let recovery = source.delta.recovery;
    let recoveryThinking = '';
    let passes = source.delta.passes || [];
    let inProgress;
    let followingTools = false;
    let supportsCount = true;
    let baseline;
    let roundEstimate;
    const { estimatePrompt, estimateFromCalibration, promptCalibration } = await import('./js/prompt-estimate.mjs');
    const { dropOldAttachments, capToolOutput, capAnswers } = await import('./js/prompt-data.mjs');
    const { applyToolCompaction, contextBudget, planToolCompaction } = await import('./js/compaction-policy.mjs');
    const shrink = [
      dropOldAttachments,
      ...TOOL_CAPS.map((cap) => (messages) => capToolOutput(messages, cap)),
      ...ANSWER_CAPS.map((cap) => (messages) => capAnswers(messages, cap)),
    ];

    const estimateContext = (prompt, tools) => {
      const raw = estimatePrompt(prompt.messages, tools);
      return { used: estimateFromCalibration(raw, baseline), raw, exact: false };
    };

    const measure = async (prompt, tools, head) => {
      if (supportsCount) {
        const target = new URL(prompt.target);
        target.pathname += '/input_tokens';
        const countPrompt = await getPrompt({ ...source, head }, target.href);
        const j = await readPromptJson(countPrompt, providerMessages(prompt.messages), signal, 3500, tools);
        const count = Number(j?.input_tokens ?? j?.count);
        if (Number.isFinite(count) && count > 0) return { used: count, exact: true };
        supportsCount = false;
      }
      return estimateContext(prompt, tools);
    };

    const fitPrompt = async (prompt, tools, head, limit, context) => {
      context ??= await measure(prompt, tools, head);
      for (const pass of shrink) {
        if (context.used <= limit) break;
        pass(prompt.messages);
        context = await measure(prompt, tools, head);
      }
      return context;
    };

    const summarize = async ({ from, upto }, head, limit) => {
      run.compacting = true;
      liveChats.touch(run);
      try {
        const prompt = await getPrompt({ ...source, head, delta: {
          ...source.delta, kind: 'summary', assistantId: assistant.id, from, upto, passes: [],
        } });
        const context = await fitPrompt(prompt, undefined, head, limit);
        if (context.used > limit) return null;
        const answer = await readPromptJson(prompt, providerMessages(prompt.messages), signal, 300000);
        return answer?.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      } finally {
        run.compacting = false;
        liveChats.touch(run);
      }
    };

    const fitContext = async (prompt, tools, current, prefs, promptSource) => {
      const { window, limit, threshold, target } = contextBudget(prefs, source.delta.caps?.ctx);
      if (!window) return { prompt };
      let head = current.head;
      let context = await measure(prompt, tools, head);
      let goal = limit;
      const plan = prefs.autoCompact !== false && context.used >= threshold && !recovery
        ? planToolCompaction(assistant, prefs) : null;
      if (plan) {
        const text = plan.kind === 'summary' ? await summarize(plan, head, Math.min(limit, Math.floor(window * 0.8))) : null;
        if (plan.kind !== 'summary' || text) {
          const next = { ...assistant };
          applyToolCompaction(next, plan, text);
          checkpoint(run, next);
          applyToolCompaction(assistant, plan, text);
          head = workspace.record('chats', run.chatId).head;
          prompt = await getPrompt({ ...promptSource, head });
          context = undefined;
          goal = target;
        }
      }
      return { prompt, context: await fitPrompt(prompt, tools, head, goal, context) };
    };

    const recordRound = (round) => {
      const actual = inputTokens(round.usage);
      if (!signal.aborted && Number.isFinite(actual) && actual > 0 && roundEstimate > 0) {
        baseline = promptCalibration(roundEstimate, actual, baseline?.scale);
      }
      const next = {
        ...assistant,
        rounds: [...assistant.rounds, round],
        content: assistant.content + round.text,
        thinking: assistant.thinking + round.think,
        thinkField: round.field || assistant.thinkField,
        toolCalls: [...assistant.toolCalls, ...round.calls],
        usage: sumGenerationUsage(assistant.usage, round.usage),
        ms: (assistant.ms || 0) + round.ms,
      };
      checkpoint(run, next);
      Object.assign(assistant, next);
      liveChats.reset(run);
    };
    try {
      while (!run.steered || !run.round) {
        signal.throwIfAborted();
        run.round = rounds + 1;
        let drops = 0;
        let compacted = false;
        let tools;
        for (;;) {
          liveChats.reset(run);
          roundEstimate = undefined;
          const current = workspace.record('chats', run.chatId);
          const promptSource = { ...source, head: current.head, delta: { ...source.delta, passes, recovery } };
          let prompt = await getPrompt(promptSource);
          const prefs = await prefsFor(current.value);
          const permitted = (name) => internalCall(name) ? run.submit
            : (prefs.agentTools ? prefs.agentTools.includes(name) : !prefs.disabledTools.includes(name));
          const all = followingTools && !!source.delta.caps?.tools;
          tools = await getTools(toolNames?.filter(permitted), prompt.configuredTools, all);
          if (all) tools = tools.filter((tool) => permitted(tool.function.name));
          let context;
          if (followingTools && !compacted) ({ prompt, context } = await fitContext(prompt, tools, current, prefs, promptSource));
          const { raw, ...roundContext } = context ?? estimateContext(prompt, tools);
          roundEstimate = raw;
          run.context = roundContext;
          liveChats.touch(run);
          run.defaultReasoningEffort = prompt.defaultReasoningEffort;
          try {
            await complete(prompt, {
              ...prompt.generation, stream: true, stream_options: request.stream_options,
              messages: providerMessages(prompt.messages), tools,
            }, signal, run, liveChats);
            break;
          } catch (error) {
            signal.throwIfAborted();
            if (!compacted && /context.{0,40}(?:length|limit|window)|too many tokens|prompt.{0,30}too long/i.test(error.message)) {
              compacted = true;
              passes = [['attachments'], ['tools', TOOL_CAPS.at(-1)], ['answers', ANSWER_CAPS.at(-1)]];
              continue;
            }
            if (drops >= 3 || (error.status && ![502, 503, 504].includes(error.status))) throw error;
            drops++;
            await delay(5000, null, { signal });
          }
        }

        rounds++;
        const calls = [...run.calls.values()].filter(({ name }) => name).map((call) => ({ ...call, id: call.id || 'call_' + token(), args: call.args || '{}' }));
        const work = run.submit ? calls.filter(({ name }) => !internalCall(name)) : calls;
        const submission = run.submit && !work.length && readSubmission(calls);
        inProgress = {
          text: run.submit ? '' : run.text, think: run.think, field: run.field,
          defaultReasoningEffort: run.defaultReasoningEffort, calls: [],
          usage: run.usage, ms: Date.now() - run.started,
        };
        if (submission) {
          inProgress.text = submission.answer;
          assistant.turnSummary = submission.summary;
        } else if (run.submit && !work.length && input.continued) {
          inProgress.text = run.text;
        } else if (run.submit && (!work.length || recovery)) {
          if (run.steered || reminders >= 2) {
            assistant.aborted = !run.steered || undefined;
            if (run.steered) inProgress.think ||= recoveryThinking;
            recordRound(inProgress);
            inProgress = null;
            break;
          }
          recoveryThinking = inProgress.think;
          recovery = { id: 'system_' + token(), draft: run.text, reasoning: source.delta.caps?.think && !run.prefs.dropReasoning ? run.think : '', field: run.field || 'reasoning_content' };
          recordRound({ ...inProgress, think: '' });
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
          await execute(run, work, tools || []);
        }
        recordRound(inProgress);
        inProgress = null;
        if (!work.length || run.steered) break;
        followingTools = true;
        if (rounds >= limit) {
          const decision = run.prefs.continueButton !== false ? await pause(run, { kind: 'round-limit', limit }) : {};
          if (!decision.more) {
            if (!run.steered) assistant.capped = limit;
            checkpoint(run);
            break;
          }
          if (decision.always) limit = Infinity;
          rounds = 0;
        }
      }
    } catch (error) {
      if (liveChats.active.get(run.chatId) !== run) return;
      assistant.aborted = true;
      if (!signal.aborted) assistant.runError = error.message;
      if (inProgress) {
        for (const call of inProgress.calls) {
          if (call.result == null) Object.assign(call, { result: 'Stopped.', isError: true });
        }
        recordRound(inProgress);
      } else if (run.text || run.think) {
        recordRound({ text: run.submit ? '' : run.text, think: run.think, field: run.field, calls: [], usage: run.usage, ms: Date.now() - run.started });
      } else checkpoint(run);
    } finally {
      liveChats.forget(run);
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

  return { start, status, action };
}

module.exports = { createServerTurns };
