/* Alarm definitions and the client copy of the server alarm list. */

import { api, serverMode } from './server-api.js';

export const LS_ALARMS = 'aiui.alarms';
export const LS_AUTO = 'aiui.alarms.auto'; // run alarms at all? (per browser)
export const TICK_MS = 1000;               // the browser-side clock

import { CONDITIONS, MAX_REPEAT } from './alarm-definitions.mjs';
export { CONDITIONS, MAX_REPEAT };
export const TEXT_CONDITIONS = ['contains', 'not_contains', 'regex', 'eq', 'ne'];
export const NUMBER_CONDITIONS = ['gt', 'lt', 'gte', 'lte'];
export const PLACEHOLDERS = ['output', 'name', 'server', 'tool', 'condition', 'value', 'time'];
export const EVERY_MIN = 1000;
export const EVERY_MAX = 30 * 24 * 60 * 60 * 1000;
export const START_MAX = 365 * 24 * 60 * 60 * 1000; // a first check at most a year out
export const DEFAULT_MESSAGE = 'Alarm {name} fired: {server}/{tool} returned an output matching '
  + '{condition} {value} at {time}.\n\nLook at the tool output above and act on it.';
export const ALARM_TOO = 'Alarm too many times.';

/* Durations as people write them: "30s", "5m", "2h 30m", "1d", plain numbers
   mean seconds ("90" = 1m 30s). One parser shared by the editor, the alarm__*
   tools and the list labels, so what the model sends and what the form saves
   can never drift apart. Returns {ms} or {error}. */
export function parseDuration(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return { error: 'a duration is required (e.g. "45s", "10m", "2h 30m", "1d")' };
  if (/^\d+(?:\.\d+)?$/.test(s)) return { ms: Math.round(Number(s) * 1000) }; // bare number = seconds
  const UNIT = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, w: 7 * 24 * 60 * 60 * 1000 };
  let ms = 0;
  let any = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(s|m|h|d|w)\b/g)) {
    ms += Number(m[1]) * UNIT[m[2]];
    any = true;
  }
  if (!any) return { error: `"${v}" is not a duration — write it as "45s", "10m", "2h 30m" or "1d"` };
  return { ms: Math.round(ms) };
}

/* The inverse, for labels: 3725000 -> "1h 2m" (never "1h 2m 5s" noise). */
export function fmtDuration(ms) {
  let t = Math.round(Number(ms || 0) / 1000);
  if (!t) return '0s';
  const bits = [];
  const w = Math.floor(t / 604800); t %= 604800;
  const d = Math.floor(t / 86400); t %= 86400;
  const h = Math.floor(t / 3600); t %= 3600;
  const m = Math.floor(t / 60); t %= 60;
  if (w) bits.push(w + 'w');
  if (d) bits.push(d + 'd');
  if (h) bits.push(h + 'h');
  if (m) bits.push(m + 'm');
  if (t && bits.length < 2) bits.push(t + 's');
  return bits.slice(0, 2).join(' ');
}

const clean = (v) => String(v || '').replace(/[^\w-]/g, '_');
const aid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

let rows = null;         // the parsed store, loaded on first use
const subs = new Set();  // views that redraw when the store moves

/* util.js owns the real one, but it needs a document; this file is also loaded
   in places that have none (the tests), so failing to save must not throw. */
const notify = globalThis.notify || (() => {});

export function listAlarms() {
  if (!rows) {
    try {
      const v = JSON.parse(localStorage.getItem(LS_ALARMS) || '[]');
      rows = Array.isArray(v) ? v : [];
    } catch {
      rows = [];
    }
  }
  return rows;
}

export function getAlarm(ref) {
  const s = String(ref || '');
  return listAlarms().find((a) => a.id === s || a.name === s) || null;
}

/* Insert (no id) or overwrite (id present), after a short validation. Returns
   {alarm} or {error}. */
export function saveAlarm(input = {}, existing = {}) {
  const name = clean(input.name ?? existing.name ?? '');
  if (!name) return { error: 'name is required (letters, digits, - and _)' };
  if (name === 'alarm') return { error: '"alarm" is reserved for the alarm tools themselves' };
  const tool = String(input.tool ?? existing.tool ?? '').trim();
  const okTool = (t) => !!t && ((t.includes('__') && !t.startsWith('__') && !t.endsWith('__'))
    || (t.includes('/') && !t.startsWith('/') && !t.endsWith('/')));
  if (!okTool(tool)) {
    return { error: 'tool must name the MCP tool as the tool list shows it: "server__tool" (or "server/tool")' };
  }
  /* `every` may arrive as a human duration ("2h 30m"), a bare number string
     (seconds, the tool convention) or raw milliseconds (the editor's internal
     spelling) — all three settle into everyMs. */
  const everyIn = input.everyMs ?? input.every ?? input.everySeconds ?? existing.everyMs;
  let everyMs;
  if (typeof everyIn === 'string' && /^\d+(?:\.\d+)?$/.test(everyIn.trim())) {
    const p = parseDuration(everyIn); // bare number string = seconds
    if (p.error) return { error: `every: ${p.error}` };
    everyMs = p.ms;
  } else if (typeof everyIn === 'number' && Number.isFinite(everyIn)) everyMs = Math.floor(everyIn);
  else {
    const p = parseDuration(everyIn);
    if (p.error) return { error: `every: ${p.error}` };
    everyMs = p.ms;
  }
  if (everyMs < EVERY_MIN) return { error: `every must be at least 1s (got ${fmtDuration(everyMs) || '0s'})` };
  if (everyMs > EVERY_MAX) return { error: 'every must be at most 30d' };
  /* Same for the delay before the first check: "remind me in 2h" is an alarm
     that simply must not tick before then. */
  const startIn = input.startAfterMs ?? input.startAfter ?? input.start_after ?? existing.startAfterMs ?? 0;
  let startAfterMs;
  if (startIn === 0 || startIn === '' || startIn == null) startAfterMs = 0;
  else if (typeof startIn === 'number' && Number.isFinite(startIn)) startAfterMs = Math.max(0, Math.floor(startIn));
  else {
    const p = parseDuration(startIn);
    if (p.error) return { error: `start_after: ${p.error}` };
    startAfterMs = p.ms;
  }
  if (startAfterMs > START_MAX) return { error: 'start_after must be at most 1 year' };
  const condition = String(input.condition ?? existing.condition ?? 'contains');
  if (!CONDITIONS.includes(condition)) return { error: `condition must be one of: ${CONDITIONS.join(', ')}` };
  const value = String(input.value ?? existing.value ?? '').trim();
  if (value.length > 4000) return { error: 'value must be a short string, at most 4000 characters' };
  if (TEXT_CONDITIONS.includes(condition) && !value) return { error: `value is required for the "${condition}" condition` };
  if (NUMBER_CONDITIONS.includes(condition) && !Number.isFinite(Number(value))) {
    return { error: `value must be a number for the "${condition}" condition` };
  }
  if (condition === 'regex') {
    try { new RegExp(value); } catch { return { error: `value is not a valid regex: ${value}` }; }
  }
  const askAi = input.askAi ?? existing.askAi ?? true;
  const message = String(input.message ?? existing.message ?? '').trim() || (askAi ? DEFAULT_MESSAGE : 'Alarm {name} matched at {time}.');
  if (message.length > 8000) return { error: 'message must be at most 8000 characters' };
  // match() is null when the message has no placeholder at all — the common case
  const bad = (message.match(/\{([A-Za-z_]+)\}/g) || [])
    .filter((ph) => !PLACEHOLDERS.includes(ph.slice(1, -1)));
  if (bad.length) return { error: `unknown placeholder(s) ${bad.join(', ')} in message. Use only: ${PLACEHOLDERS.join(', ')}` };
  const repeat = Math.floor(Number(input.repeat ?? existing.repeat ?? 0));
  if (!Number.isFinite(repeat) || repeat < 0 || repeat > MAX_REPEAT) {
    return { error: `repeat must be a whole number of fires, 0 for unlimited, up to ${MAX_REPEAT}` };
  }
  const target = String(input.target ?? existing.target ?? 'new').trim() || 'new';
  if (target.length > 100) return { error: 'target must be "new", "current" or a chat id' };
  const args = input.args ?? existing.args ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'args must be a JSON object' };
  const now = Date.now();
  const alarm = {
    ...existing,
    id: existing.id || aid(),
    name,
    serverId: String(input.serverId ?? existing.serverId ?? '').trim(),
    tool,
    args,
    everyMs,
    startAfterMs,
    // the moment the schedule anchors on: set once at creation, so edits to
    // start_after move it deliberately rather than by accident
    startAt: Object.hasOwn(input, 'startAfter') || Object.hasOwn(input, 'start_after') || Object.hasOwn(input, 'startAfterMs')
      ? now + startAfterMs : existing.id ? (existing.startAt || 0) : now + startAfterMs,
    condition,
    value,
    message,
    repeat,
    target,
    enabled: input.enabled ?? existing.enabled ?? true,
    askAi,
    createdAt: existing.createdAt || now,
    updatedAt: now,
    // run stats: the clock and the counter live here, so the schedule survives
    fireCount: Number.isFinite(existing.fireCount) ? existing.fireCount : 0,
    lastRun: Number.isFinite(existing.lastRun) ? existing.lastRun : 0,
    lastCheckAt: existing.lastCheckAt || 0,
    lastFiredAt: existing.lastFiredAt || 0,
    lastStatus: existing.lastStatus || '',
    lastError: existing.lastError || '',
    lastOutput: existing.lastOutput || '',
    lastInput: existing.lastInput || '',
    lastMs: existing.lastMs || 0,
    lastDelivered: existing.lastDelivered || '',
    note: existing.note || '',
    originChatId: existing.originChatId || '',
  };
  const rows = listAlarms();
  const i = rows.findIndex((a) => a.id === alarm.id);
  if (i >= 0) rows[i] = alarm; else rows.push(alarm);
  persist(alarm);
  return { alarm };
}

export function saveReminder(input = {}, existing = {}) {
  const name = clean(input.name ?? existing.name ?? 'reminder') || 'reminder';
  const message = String(input.message ?? existing.message ?? '').trim();
  if (!message) return { error: 'message is required' };
  if (message.length > 8000) return { error: 'message must be at most 8000 characters' };
  const now = Date.now();
  const delay = Number(input.startAfterMs ?? existing.startAfterMs ?? 0);
  const startAt = Number(input.startAt ?? (input.startAfterMs == null ? existing.startAt : null) ?? now + delay);
  if (!Number.isFinite(delay) || delay < 0 || !Number.isFinite(new Date(startAt).getTime())) return { error: 'Choose a valid reminder time' };
  const everyMs = Number(input.everyMs ?? existing.everyMs ?? 0);
  if (!Number.isFinite(everyMs)) return { error: 'Choose a valid repeat interval' };
  if (everyMs && (everyMs < EVERY_MIN || everyMs > EVERY_MAX)) return { error: 'repeat interval must be 1s to 30d' };
  const target = String(input.target ?? existing.target ?? 'new');
  const repeat = everyMs ? Number(input.repeat ?? (existing.everyMs ? existing.repeat : 0) ?? 0) : 1;
  if (!Number.isInteger(repeat) || repeat < 0 || repeat > MAX_REPEAT) return { error: `repeat must be a whole number of fires, 0 for unlimited, up to ${MAX_REPEAT}` };
  const alarm = { ...existing, id: existing.id || aid(), type: 'reminder', name, tool: '', args: {}, message,
    startAfterMs: delay, startAt, everyMs, repeat,
    condition: 'always', value: '', target, enabled: input.enabled ?? existing.enabled ?? true,
    createdAt: existing.createdAt || now, updatedAt: now, fireCount: existing.fireCount || 0,
    lastRun: existing.lastRun || 0, lastFiredAt: existing.lastFiredAt || 0, originChatId: existing.originChatId || '' };
  const rows = listAlarms(); const i = rows.findIndex((a) => a.id === alarm.id);
  if (i >= 0) rows[i] = alarm; else rows.push(alarm);
  persist(alarm); return { alarm };
}

/* Partial change by id/name; keeps the store honest about "finished" alarms. */
export function patchAlarm(ref, patch = {}) {
  const row = getAlarm(ref);
  if (!row) return null;
  Object.assign(row, patch);
  row.updatedAt = Date.now();
  if (row.repeat && row.fireCount >= row.repeat) { row.enabled = false; row.note = ALARM_TOO; }
  persist(row, false, patch.fireCount === 0);
  return row;
}

export function removeAlarm(ref) {
  const rows = listAlarms();
  const i = rows.findIndex((a) => a.id === ref || a.name === ref);
  if (i < 0) return false;
  const [removed] = rows.splice(i, 1);
  persist(removed, true);
  return true;
}

/* The cross-tab fire slot. Whichever tab wrote lastRun keeps the slot: all tabs
   share this localStorage, and a write is synchronous, so the last writer wins
   and the others see their own value overwritten and stand down. */
export function claimSlot(ref, runAt) {
  const row = getAlarm(ref);
  if (!row) return false;
  row.lastRun = runAt;
  persist(row);
  return getAlarm(ref)?.lastRun === runAt;
}

/* "This chat" and every other relative wording only mean something to the tab
   that created the alarm, so a concrete chat id is what gets stored. */
export function resolveTarget(target, sessionId = '') {
  const t = String(target || 'new').trim().replace(/[\s-]+/g, '_');
  if (t === 'new' || t === 'this_chat' && !sessionId) return 'new';
  if (t === 'current' || t === 'this' || t === 'this_chat') return sessionId;
  return t;
}

/* A target chat that no longer exists parked the alarm rather than firing into
   nowhere; the Alarms tab clears the note when the target is pointed again. */
export function parkedBecause(a, alive) {
  return a.target && a.target !== 'new' && !alive ? serverMode() ? 'the target chat is unavailable' : 'the target chat is gone from this browser' : '';
}

export function autoRun() {
  if (serverMode()) return remoteAuto;
  return localStorage.getItem(LS_AUTO) !== 'off';
}

export function setAutoRun(on) {
  if (serverMode()) {
    remoteAuto = on;
    enqueue(() => api('alarms', 'PUT', { auto: on }));
    notifySubs();
    return;
  }
  localStorage.setItem(LS_AUTO, on ? 'on' : 'off');
  notifySubs();
}

/* ---- the plumbing that keeps the table, the canvas and other tabs in step ---- */
let remoteAuto = true;
let queue = Promise.resolve();
const stamps = new Map();

function enqueue(task) {
  queue = queue.catch(() => {}).then(task);
  queue.catch((error) => {
    const setStatus = document.getElementById('alarmStatus');
    if (setStatus) setStatus.textContent = error.message;
    console.warn(error.message);
  });
  return queue;
}

export function flushAlarmChanges() { return queue; }

export async function refreshServerAlarms({ migrate = false } = {}) {
  if (!serverMode()) return;
  const pending = queue;
  await pending.catch(() => {});
  const result = await api('alarms');
  if (pending !== queue) return;
  const migrateKey = "aiui.alarmServerMigration";
  if (migrate && !localStorage.getItem(migrateKey)) {
    const existing = new Set(result.rows.map((row) => row.id));
    for (const row of listAlarms()) {
      if (row.id && !existing.has(row.id)) result.rows.push(await api('alarms/' + encodeURIComponent(row.id), 'PUT', { alarm: row, migrate: true }));
    }
    if (localStorage.getItem(LS_AUTO) === 'off' && !result.configured) {
      await api('alarms', 'PUT', { auto: false });
      result.auto = false;
    }
    localStorage.setItem(migrateKey, '1');
  }
  remoteAuto = result.auto;
  stamps.clear();
  for (const row of result.rows) stamps.set(row.id, row.stamp);
  rows = result.rows;
  notifySubs();
}

function persist(row, deleted = false, resetFires = false) {
  if (serverMode()) {
    const saved = JSON.parse(JSON.stringify(row));
    enqueue(async () => {
      const result = await api('alarms/' + encodeURIComponent(saved.id), 'PUT', { alarm: saved, deleted, resetFires, stamp: stamps.get(saved.id) });
      if (result) stamps.set(saved.id, result.stamp);
      else stamps.delete(saved.id);
    });
    notifySubs();
    return;
  }
  try {
    localStorage.setItem(LS_ALARMS, JSON.stringify(rows));
  } catch {
    notify('Alarms could not be saved (storage is full)', 'err', { id: 'alarms-store', title: 'Alarms' });
  }
  notifySubs();
}

function notifySubs() {
  for (const fn of subs) {
    try { fn(listAlarms()); } catch { /* one broken view must not stop the clock */ }
  }
}

export function onAlarms(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

/* Another tab wrote the store: re-read it, and let the views redraw. */
export function watchAlarmStore() {
  addEventListener('storage', (ev) => {
    if (ev.key !== LS_ALARMS && ev.key !== LS_AUTO) return;
    try { rows = JSON.parse(ev.newValue || '[]'); } catch { rows = []; }
    if (!Array.isArray(rows)) rows = [];
    notifySubs();
  });
}

export const cleanName = clean;
export const alarmId = aid;
