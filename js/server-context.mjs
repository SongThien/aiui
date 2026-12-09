import { internalCall } from './submission.mjs';
import { inputTokens, sumGenerationUsage } from './generation-stats.mjs';
import { ANSWER_CAPS, TOOL_CAPS, capAnswers, capToolOutput, roundsTranscript } from './prompt-data.mjs';
import { CPT, estimatePrompt, estimateFromCalibration, promptCalibration } from './prompt-estimate.mjs';
import { applyToolCompaction, contextBudget, planToolCompaction } from './compaction-policy.mjs';

const shrink = [
  ...TOOL_CAPS.map((cap) => (messages) => capToolOutput(messages, cap)),
  ...ANSWER_CAPS.map((cap) => (messages) => capAnswers(messages, cap)),
];

export class HostedContextManager {
  #followingTools = false;
  #supportsCount = true;
  #baseline;
  #roundEstimate;

  constructor({ run, source, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish }) {
    Object.assign(this, { run, source, toolNames, record, checkpoint, prefsFor, getPrompt, getTools, providerMessages, readPromptJson, publish });
    this.signal = run.controller.signal;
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

  async #fitPrompt(prompt, tools, head, limit, context) {
    context ??= await this.#measure(prompt, tools, head);
    for (const pass of shrink) {
      if (context.used <= limit) break;
      pass(prompt.messages);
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
    if (!window) return { prompt };
    let { head } = promptSource;
    let context = await this.#measure(prompt, tools, head);
    let compacted = false;
    const { assistant } = this.run;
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
        context = undefined;
        compacted = true;
      }
    }
    if (retryingOverflow && !compacted) {
      capToolOutput(prompt.messages, TOOL_CAPS.at(-1));
      capAnswers(prompt.messages, ANSWER_CAPS.at(-1));
      context = undefined;
    }
    return { prompt, context: await this.#fitPrompt(prompt, tools, head, compacted ? target : limit, context) };
  }

  async prepareRequest({ recovery, retryingOverflow }) {
    this.#roundEstimate = undefined;
    this.signal.throwIfAborted();
    const { source, run } = this;
    const { head, value } = this.record();
    const promptSource = { ...source, head, delta: { ...source.delta, recovery } };
    let prompt = await this.getPrompt(promptSource);
    const prefs = await this.prefsFor(value);
    const permitted = (name) => internalCall(name) ? run.submit
      : (prefs.agentTools ? prefs.agentTools.includes(name) : !prefs.disabledTools.includes(name));
    const all = this.#followingTools && !!source.delta.caps?.tools;
    let tools = await this.getTools(this.toolNames?.filter(permitted), prompt.configuredTools, all);
    if (all) tools = tools.filter((tool) => permitted(tool.function.name));
    let context;
    // The browser has already fitted the initial request. After a tool batch,
    // this manager sees the saved results and the tool definitions for the next round.
    if (this.#followingTools || retryingOverflow) {
      ({ prompt, context } = await this.#fitContext(prompt, tools, prefs, promptSource, retryingOverflow));
    }
    const { raw, ...stats } = context ?? this.#estimate(prompt, tools);
    this.#roundEstimate = raw;
    this.signal.throwIfAborted();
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
    };
    this.checkpoint(next);
    Object.assign(assistant, next);
    if (round.calls.length) this.#followingTools = true;
  }
}
