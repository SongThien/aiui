/* Alarm tool schemas and commands, shared by the browser and its server-backed store. */

import {
  DEFAULT_MESSAGE, alarmId, cleanName, fmtDuration, getAlarm, listAlarms,
  patchAlarm, removeAlarm, resolveTarget, saveAlarm, saveReminder, parseDuration,
} from './alarm-store.js';

export const ALARM_SERVER_ID = 'alarm';

/* Names the model must recognise: sanitised server name, then the tool. */
const alarmTool = (server, tool) => `${cleanName(server)}__${cleanName(tool)}`.slice(0, 64);

export function isAlarmTool(name) {
  return String(name || '').startsWith('alarm__');
}

/* The model-facing shape is grouped by concern — schedule / action / condition /
   delivery — so a tool's payload (action.args) can never be confused with the
   user-facing alert (delivery.message). Rows keep the flat spelling the runtime
   ticks on; this normalizer is the one place the two meet, and it also accepts
   the older flat form so calls written against it keep working. */
export function normalizeAlarmInput(args = {}) {
  const sch = args.schedule || {};
  const act = args.action || {};
  const cond = args.condition && typeof args.condition === 'object' ? args.condition : {};
  const del = args.delivery || {};
  return {
    // schedule
    start_after: durationInput(sch.start_after ?? sch.startAfter ?? args.start_after ?? args.startAfter),
    every: durationInput(sch.interval ?? sch.every ?? args.every),
    repeat: sch.repeat_count ?? sch.repeat ?? args.repeat,
    // action
    tool: act.tool ?? args.tool,
    args: act.args ?? args.args,
    // condition — { type: "contains", value: "…" } in the nested form,
    // a plain string ("contains") or the old { condition, value } in the flat one
    condition: cond.type ?? (typeof args.condition === 'string' ? args.condition : undefined) ?? args.condition_type,
    value: cond.value ?? args.value,
    // delivery
    target: del.target ?? args.target,
    message: del.message ?? args.message,
    askAi: del.ask_ai ?? args.ask_ai ?? args.askAi,
    // pass-through
    name: args.name,
    enabled: args.enabled,
  };
}

function durationInput(value) { return typeof value === 'number' ? String(value) : value; }

export { alarmToolDefs } from './alarm-definitions.mjs';

/* One-line summary of an alarm, for the tool result and the model alike. */
export function alarmOneLine(a) {
  const every = fmtDuration(a.everyMs);
  const wait = a.startAt > Date.now() ? `, starts in ${fmtDuration(a.startAt - Date.now())}` : (a.startAfterMs ? `, started after ${fmtDuration(a.startAfterMs)}` : '');
  const tgt = !a.target || a.target === 'new' ? 'a new chat' : a.target;
  if (a.type === 'reminder') {
    const recurrence = a.everyMs ? `every ${every}` : 'once';
    return `${a.name} (${a.enabled ? 'running' : 'stopped'}) reminds ${tgt} ${recurrence}${wait}`;
  }
  return `${a.name} (${a.enabled ? 'running' : 'stopped'}) calls ${a.tool}${wait} every ${every}, fires when ${a.condition}`
    + `${a.value ? ' ' + JSON.stringify(a.value) : ''}, stops after ${a.repeat ? a.repeat : 'unlimited'} fires`
    + ` (fired ${a.fireCount}), ${a.askAi === false ? 'delivers directly to' : 'asking AI in'} ${tgt}`;
}

/* The editor keeps a server pick and a bare tool name apart; the store only ever
   holds the "server__tool" ref the server resolves on every check. */
export function toolRefFor(server, tool) {
  const t = String(tool || '').trim();
  if (!server || !t) return t;
  if (/(?:__|\/)/.test(t)) return t;
  return `${cleanName(server.name || server.id)}__${t}`;
}

/* The message is stored with its placeholders; they are filled at fire time so
   that {output} and {time} carry the check that fired. */
export function fillAlarmMessage(a, output = '') {
  const at = new Date(Date.now()).toLocaleString();
  const ref = String(a.tool || '');
  const [srv, ...rest] = ref.split(/__|(?<=.)\//);
  return String(a.message || DEFAULT_MESSAGE)
    .replace(/\{output\}/g, output || '(no output)')
    .replace(/\{name\}/g, a.name || '')
    .replace(/\{server\}/g, rest.length ? srv : '')
    .replace(/\{tool\}/g, rest.length ? rest.join('/') : ref)
    .replace(/\{condition\}/g, a.condition || '')
    .replace(/\{value\}/g, a.value || '')
    .replace(/\{time\}/g, at);
}

function brief(a) {
  const bits = [`[${a.id}] ${alarmOneLine(a)}`, `  message: ${JSON.stringify(a.message)}`];
  bits.push(`  last check ${a.lastStatus || 'never'}${a.lastError ? ': ' + a.lastError : ''}`);
  if (a.note) bits.push(`  note: ${a.note}`);
  return bits.join('\n');
}

function ok(text) { return { content: String(text).slice(0, 20000), isError: false }; }
function bad(text) { return { content: String(text).slice(0, 4000), isError: true }; }

/* mcp.js hands over the chat the turn belongs to and the live MCP tool list. */
export async function alarmToolsCall(name, args, ctx = {}) {
  const session = ctx.sessionId || '';
  const ref = args.alarm ?? args.name;
  switch (name) {
    case 'alarm__list': {
      const list = listAlarms();
      if (!list.length) return ok('no alarms yet - create one with alarm__create');
      return ok(`${list.length} alarm(s):\n\n` + list.map(brief).join('\n\n'));
    }
    case 'alarm__servers': {
      const servers = (ctx.servers || []).filter((s) => s.id !== ALARM_SERVER_ID);
      if (!servers.length) return ok('no MCP servers configured - an alarm needs a tool to call');
      return ok(servers.map((s) => `${s.name}${s.enabled === false ? ' (disabled)' : ''}: `
        + (s.tools || []).map((t) => alarmTool(s.name, t.name)).join(', ') || `${s.name}: (no tools)`).join('\n'));
    }
    case 'alarm__create': {
      /* the nested schedule/action/condition/delivery shape is the documented
         form; normalizeAlarmInput also folds the older flat spelling into it */
      const n = normalizeAlarmInput(args);
      if (Array.isArray(ctx.servers) && ctx.servers.length) {
        const serverPart = String(n.tool || '').split(/__|\//)[0];
        const known = ctx.servers.some((s) => cleanName(s.name || s.id) === serverPart && s.enabled !== false);
        if (!known) return bad(`unknown or disabled MCP server in tool ${JSON.stringify(n.tool)}`);
      }
      const r = saveAlarm({
        name: n.name,
        tool: n.tool,
        args: n.args || {},
        every: n.every ?? n.everyMs,
        everyMs: args.everySeconds !== undefined ? Math.round(Number(args.everySeconds) * 1000) : undefined,
        startAfter: n.start_after ?? 0,
        condition: n.condition ?? 'always',
        value: n.value ?? '',
        message: n.message ?? DEFAULT_MESSAGE,
        target: resolveTarget(n.target, session),
        askAi: n.askAi ?? false,
        repeat: n.repeat ?? 0,
        enabled: args.enabled !== false,
      });
      if (r.error) return bad(r.error);
      patchAlarm(r.alarm.id, { originChatId: session });
      const a = r.alarm;
      return ok(`alarm created - ${alarmOneLine(a)}.\n`
        + `Its output arrives later, as a tool call and its result, in ${a.target === 'new' ? 'a chat created for it' : 'the target chat'}. `
        + `If you need the tool's answer while you are still deciding, call ${a.tool} with the same arguments yourself.\n`
        + `Created alarm details: ${JSON.stringify({ id: a.id, name: a.name, type: 'monitor', next_run_at: a.startAt || a.createdAt, target: a.target, ask_ai: a.askAi !== false })}`);
    }
    case 'alarm__create_reminder': {
      const schedule = args.schedule || {};
      let startAt = 0;
      if (schedule.at) { startAt = Date.parse(schedule.at); if (!Number.isFinite(startAt)) return bad('schedule.at must be a valid ISO date/time'); }
      let startAfterMs = 0;
      if (!startAt && schedule.start_after != null) {
        const parsed = parseDuration(schedule.start_after); if (parsed.error) return bad(parsed.error);
        startAfterMs = parsed.ms; startAt = Date.now() + startAfterMs;
      }
      let everyMs = 0;
      if (schedule.interval != null) { const parsed = parseDuration(schedule.interval); if (parsed.error) return bad(parsed.error); everyMs = parsed.ms; }
      const r = saveReminder({ name: args.name || 'reminder', message: args.message,
        startAt: startAt || Date.now(), startAfterMs, everyMs,
        repeat: everyMs ? Number(schedule.repeat_count || 0) : 1,
        target: resolveTarget(args.delivery?.target || (session ? 'current' : 'new'), session), enabled: true });
      if (r.error) return bad(r.error);
      patchAlarm(r.alarm.id, { originChatId: session });
      const a = r.alarm;
      return ok(JSON.stringify({ id: a.id, name: a.name, type: 'reminder', message: a.message,
        target: a.target, next_run_at: a.startAt }));
    }
    case 'alarm__update': {
      const cur = getAlarm(ref);
      if (!cur) return bad(`no alarm ${JSON.stringify(String(ref ?? ''))} in this browser`);
      const n = normalizeAlarmInput(args);
      if (cur.type === 'reminder') {
        let startAt = cur.startAt;
        if (n.start_after !== undefined) {
          const parsed = parseDuration(n.start_after); if (parsed.error) return bad(parsed.error);
          startAt = Date.now() + parsed.ms;
        }
        let everyMs = cur.everyMs || 0;
        if (n.every !== undefined) { const parsed = parseDuration(n.every); if (parsed.error) return bad(parsed.error); everyMs = parsed.ms; }
        const changedReminder = saveReminder({ name: n.name ?? cur.name, message: n.message ?? cur.message,
          startAt, everyMs, repeat: n.repeat ?? cur.repeat, target: n.target !== undefined ? resolveTarget(n.target, session || cur.originChatId) : cur.target,
          enabled: n.enabled ?? cur.enabled }, cur);
        if (changedReminder.error) return bad(changedReminder.error);
        return ok(`reminder updated - ${JSON.stringify({ id: cur.id, name: changedReminder.alarm.name, next_run_at: changedReminder.alarm.startAt, target: changedReminder.alarm.target })}`);
      }
      const r = saveAlarm({
        name: n.name ?? cur.name,
        tool: n.tool ?? cur.tool,
        serverId: n.tool ? '' : cur.serverId,
        args: n.args ?? cur.args,
        every: n.every ?? n.everyMs,
        everyMs: args.everySeconds !== undefined ? Math.round(Number(args.everySeconds) * 1000) : undefined,
        ...(n.start_after !== undefined ? { startAfter: n.start_after } : {}),
        condition: n.condition ?? cur.condition,
        value: n.value ?? cur.value,
        message: n.message ?? cur.message,
        target: n.target !== undefined ? resolveTarget(n.target, session || cur.originChatId) : cur.target,
        repeat: n.repeat ?? cur.repeat,
        enabled: n.enabled ?? cur.enabled,
          askAi: n.askAi ?? cur.askAi ?? true,
      }, cur);
      if (r.error) return bad(r.error);
      return ok(`alarm updated - ${alarmOneLine(getAlarm(r.alarm.id) || r.alarm)}`);
    }
    case 'alarm__pause': {
      const cur = getAlarm(ref);
      if (!cur) return bad(`no alarm ${JSON.stringify(String(ref ?? ''))} in this browser`);
      const on = !!args.enabled;
      const a = patchAlarm(cur.id, {
        enabled: on,
        note: '',
        ...(on && args.resetFires !== false ? { fireCount: 0, lastStatus: '', lastError: '' } : {}),
      });
      return ok(`${a.enabled ? 'running' : 'stopped'} - ${alarmOneLine(a)}`);
    }
    case 'alarm__remove': {
      const cur = getAlarm(ref);
      if (!cur) return bad(`no alarm ${JSON.stringify(String(ref ?? ''))} in this browser`);
      removeAlarm(cur.id);
      return ok(`removed ${cur.name}`);
    }
    case 'alarm__run': {
      const cur = getAlarm(ref);
      if (!cur) return bad(`no alarm ${JSON.stringify(String(ref ?? ''))} in this browser`);
      /* The runtime owns the check and the injection - one code path for the
         clock, the Test button and this tool, so they cannot drift apart. */
      const { runAlarmNow } = await import('./alarms.js');
      const r = await runAlarmNow(cur.id, { session });
      if (r.error) return bad(r.error);
      return ok(`checked ${cur.name}: ${r.status}${r.error ? ': ' + r.error : ''}`
        + ` - ${r.matched ? 'matched' : 'did not match'}\noutput from the first check:\n${r.output || '(empty)'}`
        + `${r.fired ? `\n\ndelivered to ${r.target}` : r.matched ? '\n\nmatched without delivery' : ''}`);
    }
    case 'alarm__preview': {
      const cur = getAlarm(ref);
      if (!cur) return bad(`no alarm ${JSON.stringify(String(ref ?? ''))} in this browser`);
      const { runAlarmNow } = await import('./alarms.js');
      const r = await runAlarmNow(cur.id, { dry: true, session });
      if (r.error) return bad(r.error);
      return ok(`previewed ${cur.name}: ${r.status}${r.error ? ': ' + r.error : ''} - ${r.matched ? 'condition matched' : 'condition did not match'}\noutput:\n${r.output || '(empty)'}`);
    }
    default:
      return bad(`unknown tool ${JSON.stringify(String(name))}`);
  }
}
