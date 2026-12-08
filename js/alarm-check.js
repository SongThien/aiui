/* Legacy browser-mode alarm checks. The server scheduler shares the condition evaluator. */

import { callTool } from './mcp.js';

const TIMEOUT_MS = 120000;
const OUTPUT_MAX = 20000;
/* The errors that mean "this alarm can never fire as written": the browser
   pauses it instead of hammering the same failure every tick. A server that is
   merely down, restarting or slow is not in that list — those are retried. */
const FATAL = [/unknown mcp server/i, /no mcp server/i, /is disabled/i, /no such tool/i, /unknown tool/i];

/* The tool ref as the model spells it ("server__tool"); an old row may still
   hold the "server/tool" form. */
const refOf = (a) => String(a.tool || '').replace('/', '__');

import { evalCondition } from './alarm-condition.mjs';

/* Runs one check and answers with the shape the runtime expects: { ok, status,
   error, matched, output, ms, fatal }. `session` is the chat the alarm answers
   to, passed through to the tool call so a per-chat server sees the right one. */
export async function checkAlarm(alarm, lastOutput = '', session = '') {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const result = await callTool(
      { id: 'alarm_check_' + started, name: refOf(alarm), args: JSON.stringify(alarm.args || {}) },
      ctl.signal,
      session || null,
    );
    const output = String(result.content || '').slice(0, OUTPUT_MAX);
    if (result.isError) {
      const error = output || 'the tool returned an error';
      return { ok: false, status: 'error', matched: false, output, ms: Date.now() - started,
        fatal: FATAL.some((re) => re.test(error)), error };
    }
    const cond = evalCondition(alarm.condition, alarm.value, output, lastOutput);
    if (cond.bad) return { ok: false, status: 'badcond', matched: false, output, ms: Date.now() - started, fatal: true, error: cond.bad };
    return { ok: true, status: 'ok', error: null, matched: cond.matched, output, ms: Date.now() - started, fatal: false };
  } catch (err) {
    const aborted = err?.name === 'AbortError';
    return { ok: false, status: 'error', matched: false, output: '', ms: Date.now() - started, fatal: false,
      error: aborted ? 'the check took too long (120s) and was cancelled' : (err?.message || String(err)) };
  } finally {
    clearTimeout(timer);
  }
}