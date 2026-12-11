import { internalCall } from './submission.mjs';
import { inputTokens, sumGenerationUsage } from './generation-stats.mjs';
import { ANSWER_CAPS, TOOL_CAPS, applyHistoryTrim, historyTrimPasses, roundsTranscript } from './prompt-data.mjs';
import { CPT, estimatePrompt, estimateFromCalibration, promptCalibration } from './prompt-estimate.mjs';
import { applyToolCompaction, contextBudget, planToolCompaction } from './compaction-policy.mjs';

const trimSteps = TOOL_CAPS.length + ANSWER_CAPS.length;

export class HostedContextManager {
  #followingTools = false;
  #supportsCount = true;
  #baseline;
  #roundEstimate;
  #historyTrimPasses = 0;

  constructor({ run, source, continued = false, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish }) {
    Object.assign(this, { run, source, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish });
    this.signal = run.controller.signal;
    this.resuming = continued;

  }

  #estimate(prompt, tools) {
    const raw = estimatePrompt(prompt.messages, tools);
    return { used: estimateFromCalibration(raw, this.#baseline), raw, exact: false };
  }

  async #measure(prompt, tools, head) {
    if (this.#supportsCount) {
      const target = new URL(prompt.target);
      target.pathname += '/input_tokens';
      const countPrompt = await this.getPrompt({ ...this.source, head }, target.href);
      const j = await this.readPromptJson(countPrompt, this.providerMessages(prompt.messages), this.signal, 3500, tools);
      const count = Number(j?.input_tokens ?? j?.count);
      if (Number.isFinite(count) && count > 0) return { used: count, exact: true };
      this.#supportsCount = false;
    }
    return this.#estimate(prompt, tools);
  }

  #applyHistoryTrim(prompt) {
    applyHistoryTrim(prompt.messages, this.#historyTrimPasses, prompt.historyTrimPasses || 0);
  }

  async #fitPrompt(prompt, tools, head, limit, context, remember = false) {
    context ??= await this.#measure(prompt, tools, head);
    for (let i = remember ? this.#historyTrimPasses : 0; i < trimSteps; i++) {
      if (context.used <= limit) break;
      const changed = applyHistoryTrim(prompt.messages, i + 1, i);
      if (!changed) continue;
      if (remember) this.#historyTrimPasses = i + 1;
      context = await this.#measure(prompt, tools, head);
    }
    return context;
  }

  async #summarize({ from, upto }, head, limit) {
    const { run, source } = this;
    run.compacting = true;
    this.publish();
    try {
      const summarySource = { ...source, head, delta: {
        ...source.delta, kind: 'summary', assistantId: run.assistant.id, from, upto, passes: [],
      } };
      let prompt = await this.getPrompt(summarySource);
      let context = await this.#fitPrompt(prompt, undefined, head, limit);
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
      this.publish();
    }
  }

  async #fitContext(prompt, tools, prefs, promptSource, retryingOverflow) {
    const { window, limit, threshold, target } = contextBudget(prefs, this.source.delta.caps?.ctx);
    let { head } = promptSource;
    // A new replay starts with full history. Keep the same caps for this turn
    // before measuring, so calibration never compares a trimmed round with a
    // suddenly untrimmed prefix. The saved conversation remains untouched.
    this.#applyHistoryTrim(prompt);
    if (!window) return { prompt };
    let context = await this.#measure(prompt, tools, head);
    let compacted = false;
    const { assistant } = this.run;
    // Legacy saves only have actual usage, not the caps that produced it. If
    // the estimator is cold, treat an oversized or previously folded turn as
    // a signal to fit the replay, not as a count of this particular payload.
    const legacyResume = this.resuming && !context.exact && !this.#historyTrimPasses
      && prefs.autoCompact !== false && (assistant.earlySummary || assistant.contextFold
        || assistant.rounds.some(({ usage }) => inputTokens(usage) >= threshold));
    const plan = prefs.autoCompact !== false && (retryingOverflow || context.used >= threshold)
      ? planToolCompaction(assistant, prefs, { required: true }) : null;
    if (plan) {
      const text = plan.kind === 'summary' ? await this.#summarize(plan, head, Math.min(limit, Math.floor(window * 0.8))) : null;
      if (plan.kind !== 'summary' || text) {
        const next = { ...assistant };
        applyToolCompaction(next, plan, text);
        this.checkpoint(next);
        applyToolCompaction(assistant, plan, text);
        if (this.#baseline) this.#baseline = { scale: this.#baseline.scale };
        head = this.record().head;
        prompt = await this.getPrompt({ ...promptSource, head });
        this.#applyHistoryTrim(prompt);
        context = undefined;
        compacted = true;
      }
    }
    if (retryingOverflow && !compacted) {
      // Overflow retries take the strongest caps and keep them for subsequent rounds.
      applyHistoryTrim(prompt.messages, trimSteps, this.#historyTrimPasses);
      this.#historyTrimPasses = trimSteps;
      context = undefined;
    }
    const softLimit = compacted || legacyResume ? target
      : prefs.autoCompact !== false && context?.used >= threshold ? threshold : limit;
    context = await this.#fitPrompt(prompt, tools, head, softLimit, context, true);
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
    const savedTrim = historyTrimPasses(value);
    this.#historyTrimPasses = Math.max(this.#historyTrimPasses, savedTrim, prompt.historyTrimPasses || 0);
    const prefs = await this.prefsFor(value);
    const permitted = (name) => internalCall(name) ? run.submit
      : (prefs.agentTools ? prefs.agentTools.includes(name) : !prefs.disabledTools.includes(name));
    const all = this.#followingTools && !!source.delta.caps?.tools;
    let tools = await this.getTools(this.toolNames?.filter(permitted), prompt.configuredTools, all);
    if (all) tools = tools.filter((tool) => permitted(tool.function.name));
    // Check the actual server-built payload before every completion, including
    // the first call of a Continue after the server and browser have restarted.
    const fitted = await this.#fitContext(prompt, tools, prefs, promptSource, retryingOverflow);
    prompt = fitted.prompt;
    const { context } = fitted;
    this.resuming = false;
    const { raw, ...stats } = context ?? this.#estimate(prompt, tools);
    this.#roundEstimate = raw;
    this.signal.throwIfAborted();
    // Save newly applied caps before sending, even if this round is stopped
    // during prefill and never produces a response checkpoint.
    if (this.#historyTrimPasses > savedTrim) {
      const next = { ...run.assistant, hostedContextTrim: this.#historyTrimPasses };
      this.checkpoint(next);
      run.assistant.hostedContextTrim = next.hostedContextTrim;
    }
    return { prompt, messages: this.providerMessages(prompt.messages), tools, stats };
  }

  appendAssistantRound(round) {
    const actual = inputTokens(round.usage);
    if (!this.signal.aborted && Number.isFinite(actual) && actual > 0 && this.#roundEstimate > 0) {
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
      hostedContextTrim: this.#historyTrimPasses,
    };
    this.checkpoint(next);
    Object.assign(assistant, next);
    if (round.calls.length) this.#followingTools = true;
  }
}
