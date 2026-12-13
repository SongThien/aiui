import { internalCall } from './submission.mjs';
import { isDelegationTool } from './agents.mjs';
import { inputTokens, sumGenerationUsage } from './generation-stats.mjs';
import { checkpointIndex, roundsTranscript, strippedMessageIds } from './prompt-data.mjs';
import { estimatePrompt, estimateFromCalibration, promptCalibration } from './prompt-estimate.mjs';
import { SUMMARY_THRESHOLD, replayNotes, replaceNote, summarizeParts, summaryPart, summaryText } from './summary-core.mjs';
import { applyToolCompaction, contextBudget, planEarlierTurnSummary, planToolCompaction, useSavedToolSummary } from './compaction-policy.mjs';
import { startsChatTurn } from './chat-window.mjs';
import { compactingRounds, compactingTurns } from './context-inspection.mjs';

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

  async #completeSummary(prompt) {
    const answer = await this.readPromptJson(prompt, this.providerMessages(prompt.messages), this.signal, 300000);
    this.signal.throwIfAborted();
    return summaryText(answer?.choices?.[0]);
  }

  #parts(prompt, text, head, limit, shorten = false) {
    return summarizeParts(text, limit,
      part => ({ ...prompt, messages: summaryPart(text, part, shorten) }),
      async request => (await this.#measure(request, undefined, head, true)).used,
      request => this.#completeSummary(request));
  }

  async #shortenNotes(prefs, prompt, limit) {
    const { run } = this;
    const { head, value } = this.record();
    let framing, changed = false;
    const next = { ...value, messages: value.messages.map(m => ({ ...m })) };
    const count = async text => (await this.#measure({ ...prompt, messages: [{ role: 'user', content: text }] }, undefined, head, true)).used;
    for (const note of replayNotes(value, prefs.compactMode)) {
      if (new TextEncoder().encode(note.text).length <= SUMMARY_THRESHOLD) continue;
      framing ??= await count('');
      const tokens = await count(note.text) - framing;
      if (tokens <= SUMMARY_THRESHOLD) continue;
      run.compacting = true;
      run.compactionTarget = compactingTurns(value, note.ids);
      this.publish();
      try {
        const request = { ...prompt, generation: { model: prompt.generation.model, max_tokens: 2048 } };
        const text = await this.#parts(request, note.text, head, limit, true);
        if (await count(text) - framing >= tokens) throw new Error('The model did not shorten the summary.');
        replaceNote(next, note, text);
        changed = true;
      } finally {
        run.compacting = false;
        delete run.compactionTarget;
        this.publish();
      }
    }
    if (changed) {
      const { messages, ...meta } = next;
      this.checkpoint(run.assistant, { head, keep: 0, messages, meta });
      const active = messages.find(m => m.id === run.assistant.id);
      if (active) for (const field of ['earlySummary', 'turnSummary']) {
        if (active[field] !== value.messages.at(-1)?.[field]) run.assistant[field] = active[field];
      }
    }
    return changed;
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
      const prompt = await this.getPrompt(summarySource);
      const context = await this.#measure(prompt, undefined, head, true);
      if (context.used > limit) {
        const value = this.record().value;
        const assistant = value.messages.find(m => m.id === run.assistant.id);
        return await this.#parts(prompt, roundsTranscript(value, assistant, from, upto), head, limit);
      }
      return await this.#completeSummary(prompt);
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
      const text = await this.#completeSummary(prompt);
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
      if (await this.#shortenNotes(prefs, prompt, Math.min(limit, Math.floor(window * 0.8)))) await rebuild();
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
      if (this.record().head !== head) throw new Error('The chat changed during compaction.');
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
    const permitted = (name) => isDelegationTool(name) ? !!prompt.delegate : internalCall(name) ? run.submit
      : (prefs.agentTools ? prefs.agentTools.includes(name) : !prefs.disabledTools.includes(name));
    const all = (this.#followingTools || !!run.delegated) && !!source.delta.caps?.tools;
    let tools = await this.getTools(this.toolNames?.filter(permitted), prompt.configuredTools, all, prompt.requireSpeech, prompt.delegate);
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
