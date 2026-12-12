import { internalCall } from './submission.mjs';
import { inputTokens, sumGenerationUsage } from './generation-stats.mjs';
import { ANSWER_CAPS, TOOL_CAPS, applyHistoryTrim, checkpointIndex, roundsTranscript, strippedMessageIds } from './prompt-data.mjs';
import { CPT, estimatePrompt, estimateFromCalibration, promptCalibration } from './prompt-estimate.mjs';
import { applyToolCompaction, contextBudget, planEarlierTurnSummary, planToolCompaction, useSavedToolSummary } from './compaction-policy.mjs';
import { startsChatTurn } from './chat-window.mjs';
import { compactingRounds, compactingTurns } from './context-inspection.mjs';

const trimSteps = TOOL_CAPS.length + ANSWER_CAPS.length;

export class HostedContextManager {
  #followingTools = false;
  #supportsCount = true;
  #baseline;
  #model;
  #roundEstimate;

  constructor({ run, source, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish }) {
    Object.assign(this, { run, source, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish });
    this.signal = run.controller.signal;

  }

  #estimate(prompt, tools) {
    const raw = estimatePrompt(prompt.messages, tools);
    return { used: estimateFromCalibration(raw, this.#baseline), raw, exact: false };
  }

  async #measure(prompt, tools, head, partial = false) {
    if (this.#supportsCount) {
      const target = new URL(prompt.target);
      target.pathname += '/input_tokens';
      const countPrompt = await this.getPrompt({ ...this.source, head }, target.href);
      const countRequest = { ...countPrompt, generation: prompt.generation };
      const j = await this.readPromptJson(countRequest, this.providerMessages(prompt.messages), this.signal, 12000, tools);
      const count = Number(j?.input_tokens ?? j?.count);
      if (Number.isFinite(count) && count > 0) return { used: count, exact: j.exact !== false };
      this.#supportsCount = false;
    }
    if (!partial) return this.#estimate(prompt, tools);
    const raw = estimatePrompt(prompt.messages, tools);
    return { used: Math.ceil(raw * (this.#baseline?.scale ?? 1)), raw, exact: false };
  }

  async #fitSummaryPrompt(prompt, head, limit) {
    let context = await this.#measure(prompt, undefined, head);
    for (let i = 0; i < trimSteps; i++) {
      if (context.used <= limit) break;
      const changed = applyHistoryTrim(prompt.messages, i + 1, i);
      if (!changed) continue;
      context = await this.#measure(prompt, undefined, head);
    }
    return context;
  }

  async #summarize({ from, upto }, head, limit) {
    const { run, source } = this;
    run.compacting = true;
    run.compactionTarget = compactingRounds(this.record().value, run.assistant, from, upto);
    this.publish();
    try {
      const summarySource = { ...source, head, delta: {
        ...source.delta, kind: 'summary', assistantId: run.assistant.id, from, upto, passes: [],
      } };
      let prompt = await this.getPrompt(summarySource);
      let context = await this.#fitSummaryPrompt(prompt, head, limit);
      if (context.used > limit) {
        const transcript = roundsTranscript(this.record().value, run.assistant, from, upto);
        let flatLength = Math.min(transcript.length, Math.floor(limit * 0.9) * CPT);
        while (context.used > limit) {
          this.signal.throwIfAborted();
          prompt = await this.getPrompt({ ...summarySource, delta: { ...summarySource.delta, flatLength } });
          context = await this.#measure(prompt, undefined, head);
          if (!flatLength && context.used > limit) return null;
          flatLength = Math.floor(flatLength * Math.min(0.8, limit / context.used * 0.9));
        }
      }
      const answer = await this.readPromptJson(prompt, this.providerMessages(prompt.messages), this.signal, 300000);
      return answer?.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    } finally {
      run.compacting = false;
      delete run.compactionTarget;
      this.publish();
    }
  }

  #foldEarlierToolHistory(prefs) {
    const { head, value } = this.record();
    const stripped = strippedMessageIds(value);
    const first = checkpointIndex(value) + 1;
    const end = value.messages.findLastIndex(startsChatTurn);
    let changed = false;
    const messages = value.messages.slice(first).map((message, index) => {
      if (first + index >= end || message.role !== 'assistant' || stripped.has(message.id)) return message;
      const next = { ...message };
      if (!useSavedToolSummary(next, prefs)) return message;
      changed = true;
      return next;
    });
    if (!changed) return false;
    this.checkpoint(this.run.assistant, { head, keep: first, messages });
    return true;
  }

  async #summarizeEarlierTurns(prefs, target, used, tools, promptSource, omitRollingSummary) {
    const { head, value } = this.record();
    const { run, source } = this;
    const plan = await planEarlierTurnSummary(value, prefs, target, async (startAt, rawTurn) => {
      this.signal.throwIfAborted();
      const prompt = await this.getPrompt({ ...promptSource, head, delta: {
        ...promptSource.delta, fromTurn: value.messages[startAt].id, rawTurn, omitRollingSummary,
        recovery: rawTurn ? undefined : promptSource.delta.recovery,
      } });
      return (await this.#measure(prompt, rawTurn ? undefined : tools, head, true)).used;
    }, { used });
    if (!plan) return false;
    run.compacting = true;
    run.compactionTarget = compactingTurns(value, plan.ids);
    this.publish();
    try {
      const prompt = await this.getPrompt({ ...source, head, delta: { ...source.delta, kind: 'stripped-summary', ...plan, passes: [] } });
      const answer = await this.readPromptJson(prompt, this.providerMessages(prompt.messages), this.signal, 300000);
      this.signal.throwIfAborted();
      const text = answer?.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (!text) throw new Error('The model returned an empty earlier-turn summary.');
      const { messages, ...meta } = value;
      meta.strippedSummary = { text, ids: [...strippedMessageIds(value), ...plan.ids] };
      this.checkpoint(run.assistant, { head, meta });
      return true;
    } finally {
      run.compacting = false;
      delete run.compactionTarget;
      this.publish();
    }
  }

  async #fitContext(prompt, tools, prefs, promptSource, retryingOverflow) {
    const { window, limit, threshold, target } = contextBudget(prefs, this.source.delta.caps?.ctx);
    let { head } = promptSource;
    let context = await this.#measure(prompt, tools, head);
    if (!window) return { prompt, context };
    let compacted = false;
    const { assistant } = this.run;
    const rebuild = async () => {
      head = this.record().head;
      prompt = await this.getPrompt({ ...promptSource, head });
      context = await this.#measure(prompt, tools, head);
      compacted = true;
    };
    const shouldCompact = prefs.autoCompact !== false && (retryingOverflow || context.used >= threshold);
    if (shouldCompact) {
      if (this.#foldEarlierToolHistory(prefs)) await rebuild();
      let omitRollingSummary = true;
      while (context.used > target) {
        const summarized = await this.#summarizeEarlierTurns(prefs, target, context.used, tools, promptSource, omitRollingSummary);
        if (summarized) await rebuild();
        else if (!omitRollingSummary) break;
        omitRollingSummary = false;
      }
    }
    const foldRounds = async plan => {
      const text = plan.kind === 'summary' ? await this.#summarize(plan, head, Math.min(limit, Math.floor(window * 0.8))) : null;
      if (plan.kind !== 'summary' || text) {
        const next = { ...assistant };
        applyToolCompaction(next, plan, text);
        this.checkpoint(next);
        applyToolCompaction(assistant, plan, text);
        await rebuild();
      }
    };
    if (shouldCompact && context.used > target) {
      const plan = planToolCompaction(assistant, prefs, { required: true });
      if (plan) await foldRounds(plan);
      const upto = assistant.rounds.length;
      const from = assistant.roundsFrom || assistant.contextFold?.upto || 0;
      if (context.used > limit && assistant.rounds.slice(from).some(round => round.calls?.length)) {
        await foldRounds({ kind: prefs.compactMode === 'strip' ? 'strip' : 'summary', from, upto });
      }
    }
    if (retryingOverflow && !compacted) throw new Error('Context window exceeded: the provider rejected the prompt and compaction could not shorten it.');
    if (context.used > limit) {
      throw new Error(`Context window exceeded: prompt needs ${context.used} tokens but only ${limit} fit. Compact older turns or remove large attachments before continuing.`);
    }
    return { prompt, context };
  }

  async prepareRequest({ recovery, retryingOverflow }) {
    this.#roundEstimate = undefined;
    this.signal.throwIfAborted();
    const { source, run } = this;
    const { head, value } = this.record();
    const promptSource = { ...source, head, delta: { ...source.delta, recovery } };
    let prompt = await this.getPrompt(promptSource);
    const model = prompt.generation?.model;
    if (!this.#model || this.#model.model !== model || this.#model.providerId !== value.providerId) {
      this.#model = { model, providerId: value.providerId };
      this.#baseline = value.messages.findLast(({ hostedPromptCalibration: saved }) =>
        model && saved?.model === model && saved.providerId === value.providerId
        && [saved.estimate, saved.actual, saved.scale].every((n) => Number.isFinite(n) && n > 0))?.hostedPromptCalibration;
    }
    const prefs = await this.prefsFor(value);
    const permitted = (name) => internalCall(name) ? run.submit
      : (prefs.agentTools ? prefs.agentTools.includes(name) : !prefs.disabledTools.includes(name));
    const all = this.#followingTools && !!source.delta.caps?.tools;
    let tools = await this.getTools(this.toolNames?.filter(permitted), prompt.configuredTools, all, prompt.requireSpeech);
    if (all) tools = tools.filter((tool) => permitted(tool.function.name));
    // Check the actual server-built payload before every completion, including
    // the first call of a Continue after the server and browser have restarted.
    const fitted = await this.#fitContext(prompt, tools, prefs, promptSource, retryingOverflow);
    prompt = fitted.prompt;
    const { context } = fitted;
    const { raw, ...stats } = context ?? this.#estimate(prompt, tools);
    this.#roundEstimate = raw;
    this.signal.throwIfAborted();
    return { prompt, messages: this.providerMessages(prompt.messages), tools, stats };
  }

  appendAssistantRound(round) {
    const actual = inputTokens(round.usage);
    const calibrated = !this.signal.aborted && Number.isFinite(actual) && actual > 0 && this.#roundEstimate > 0;
    if (calibrated) {
      this.#baseline = promptCalibration(this.#roundEstimate, actual, this.#baseline?.scale);
    }
    const { assistant } = this.run;
    const next = {
      ...assistant,
      rounds: [...assistant.rounds, round],
      content: assistant.content + round.text,
      thinking: assistant.thinking + round.think,
      thinkField: round.field || assistant.thinkField,
      toolCalls: [...assistant.toolCalls, ...round.calls],
      usage: sumGenerationUsage(assistant.usage, round.usage),
      ms: (assistant.ms || 0) + round.ms,
      ...(assistant.hostedContextTrim > 0 && assistant.hostedTrimRounds == null ? { hostedTrimRounds: assistant.rounds.length } : {}),
    };
    if (calibrated && this.#model?.model) next.hostedPromptCalibration = { ...this.#model, ...this.#baseline };
    this.checkpoint(next);
    Object.assign(assistant, next);
    if (round.calls.length) this.#followingTools = true;
  }
}
