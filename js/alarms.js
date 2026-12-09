/* Alarm editor and display. The browser clock is used only in local mode. */

import {
  CONDITIONS, DEFAULT_MESSAGE, MAX_REPEAT, NUMBER_CONDITIONS,
  TICK_MS, ALARM_TOO, autoRun, claimSlot, cleanName, fmtDuration, getAlarm, listAlarms, onAlarms, parkedBecause,
  patchAlarm, removeAlarm as dropAlarm, resolveTarget, saveAlarm as storeAlarm, saveReminder as storeReminder, parseDuration, setAutoRun, watchAlarmStore,
} from './alarm-store.js';
import { ALARM_SERVER_ID, alarmToolDefs, fillAlarmMessage, isAlarmTool, toolRefFor } from './alarm-tools.js';
import { checkAlarm } from './alarm-check.js';
import { nextAlarmRunAt } from './alarm-schedule.mjs';
import { api, serverMode } from './server-api.js';
import { flushAlarmChanges, refreshServerAlarms } from './alarm-store.js';
import { flushServerChats } from './state.js';
import { runInjected, turnInFlight } from './chat.js';
import { contextFor } from './context.js';
import { busy, chat, chats, prov, saveChats, settings, startChat } from './state.js';
import { renderChatList, renderThread } from './render.js';
import { $, esc, notify, toast, uid } from './util.js';
import { loadMcpList, mcpServers } from './mcp.js';

const CONDITION_LABELS = {};
for (const c of CONDITIONS) CONDITION_LABELS[c] = c.replace(/_/g, ' ');
const CONDITION_HINT = {
  always: 'fires on every check',
  never: 'never fires on its own - use it to hold an alarm open while you test the tool',
  changed: 'fires when the output differs from the previous check',
  contains: 'fires when the output contains the value',
  not_contains: 'fires when the output does not contain the value',
  regex: 'fires when the value, read as a JavaScript regular expression, matches the output',
  eq: 'fires when the output and the value are identical',
  ne: 'fires when the output and the value differ',
  gt: 'the first number in the output must be greater than this',
  lt: 'the first number in the output must be less than this',
  gte: 'the first number in the output must be at least this',
  lte: 'the first number in the output must be at most this',
};

let alarms = [];             // this tab's view of the store
let editingId = null;        // alarm being edited in the popup ('' = adding)
let editingType = 'monitor';
let toolCache = new Map();   // server id -> tool definitions
let toolLoad = 0;

const refresh = () => { alarms = listAlarms(); renderAlarms(); };
const alarmById = (id) => alarms.find((a) => a.id === id) || getAlarm(id) || null;
const serverLabel = (id) => mcpServers.find((s) => s.id === id)?.name || id;

/* --------------------------------- labels --------------------------------- */
function everyLabel(ms) {
  return fmtDuration(ms);
}

function nextRunLabel(a) {
  if (a.note === ALARM_TOO || a.enabled === false) return '';
  return `next ${new Date(nextAlarmRunAt(a)).toLocaleString()}`;
}

function dateTimeInput(at) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function agoLabel(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function targetLabel(id) {
  if (!id || id === 'new') return 'a new chat';
  const c = chats.find((x) => x.id === id);
  return c ? `"${c.title || 'Untitled'}"` : 'a chat this browser no longer has';
}

function repeatLabel(a) {
  if (!a.repeat) return `${a.fireCount || 0} fired`;
  return `${a.fireCount || 0}/${a.repeat} fired`;
}

function statusLabel(a) {
  if (a.note === ALARM_TOO) return 'finished';
  if (a.enabled === false) return 'paused';
  if (a.startAt && Date.now() < a.startAt) return 'waiting';
  if (a.lastFiredAt && a.lastFiredAt >= (a.lastCheckAt || 0) && a.lastStatus === 'ok') return a.type === 'reminder' ? 'delivered' : 'matched';
  if (a.lastStatus === 'ok') return 'checked';
  if (a.lastStatus === 'error') return 'tool failed';
  if (a.lastStatus === 'badcond') return 'broken condition';
  return 'not checked yet';
}

/* -------------------------------- the list -------------------------------- */
function renderAlarms() {
  const box = $('alarmList');
  if (!box) return;
  if (!alarms.length) {
    box.innerHTML = `<div class="note alarm-empty">No alarms yet. Add one below, or ask the model to set one up - it has an <b>${ALARM_SERVER_ID}</b> tool server: `
      + `<code>${alarmToolDefs().map((t) => t.name).join('</code>, <code>')}</code>.</div>`;
    return;
  }
  box.innerHTML = alarms.map((a) => {
    const on = a.enabled !== false;
    const done = a.note === ALARM_TOO;
    const bad = !done && (a.lastStatus === 'error' || a.lastStatus === 'badcond');
    const parked = parkedBecause(a, chats.some((c) => c.id === a.target));
    const cond = CONDITION_LABELS[a.condition] || a.condition;
    const value = a.value ? ` "${esc(a.value)}"` : '';
    return `<div class="alarm-item${on ? '' : ' off'}${bad ? ' bad' : ''}" data-id="${esc(a.id)}"${a.lastError ? ` title="${esc(a.lastError)}"` : ''}>
      <div class="ai-main">
        <div class="ai-top"><span class="nm">${esc(a.name)}</span><span class="ai-tool">${esc(a.tool)}</span>
          <span class="badge${bad ? ' err' : ''}">${statusLabel(a)}</span>${done ? '<span class="badge hint">repeat limit reached</span>' : ''}
          ${parked ? '<span class="badge err">parked</span>' : ''}</div>
        <div class="ai-sub">${esc(nextRunLabel(a))}${a.type === 'reminder' ? ` - direct reminder: ${esc(a.message)} - delivers in ${esc(targetLabel(a.target))}` : ` - every ${everyLabel(a.everyMs)} - ${esc(cond)}${value} - ${a.askAi === false ? 'direct alert' : 'asks AI'} in ${esc(targetLabel(a.target))}`}${a.repeat ? ` - ${repeatLabel(a)}` : ''}</div>
        <div class="ai-meta">${esc(repeatLabel(a))} - last check ${agoLabel(a.lastCheckAt || a.lastRun)}${a.lastMs ? ` (${a.lastMs} ms)` : ''}${a.note ? ` - ${esc(a.note)}` : ''}</div>
      </div>
      ${a.type === 'reminder' ? '' : '<button class="ghost" data-act="preview" title="Check the condition without delivery or schedule changes">preview</button>'}
      <button class="ghost" data-act="run" title="Run one check now and deliver if it matches">run now</button>
      <button class="ghost" data-act="edit" title="Edit this alarm">edit</button>
      <button class="ghost" data-act="del" title="Delete this alarm">delete</button>
      <label class="switch" title="${on ? 'Enabled - click to pause' : 'Paused - click to enable'}">
        <input type="checkbox" data-act="on"${on ? ' checked' : ''}><i></i>
      </label>
    </div>`;
  }).join('');
}

/* -------------------------------- the editor -------------------------------- */
function openEditor() { $('alarmEdit').classList.remove('hidden'); paintNextRun(); }

function paintNextRun() {
  const output = $('alarmNextRun');
  if (!$('alarmEnabled').checked) { output.textContent = 'Paused'; return; }
  const existing = editingId ? getAlarm(editingId) : null;
  const reminder = editingType === 'reminder';
  const delayText = $(reminder ? 'reminderStart' : 'alarmStart').value.trim();
  const dateText = reminder ? $('reminderAt').value : '';
  const delay = delayText ? parseDuration(delayText) : { ms: 0 };
  const unchanged = existing && (reminder ? !delayText && dateText === dateTimeInput(nextAlarmRunAt(existing))
    : delayText === (existing.startAfterMs ? fmtDuration(existing.startAfterMs) : ''));
  const at = unchanged ? nextAlarmRunAt(existing) : dateText ? new Date(dateText).getTime() : Date.now() + delay.ms;
  output.textContent = Number.isFinite(at) && !(delayText && dateText)
    ? `Next run ${new Date(at).toLocaleString()}` : '';
}

function closeEditor() {
  addMode();
  $('alarmEdit').classList.add('hidden');
}

/* also called when the popup is dismissed by Escape/backdrop/X, so it never
   reopens on a stale alarm */
const closeAlarmEditor = closeEditor;

function addMode() {
  editingId = null;
  editingType = 'monitor';
  $('alarmReminderFields').hidden = true; $('alarmMonitorFields').hidden = false;
  $('alarmEditTitle').textContent = 'New alarm';
  $('alarmSave').textContent = 'Create alarm';
  $('alarmName').value = '';
  $('alarmStart').value = '';
  $('alarmEvery').value = '1m';
  $('alarmRepeat').value = '0';
  $('alarmTool').value = '';
  $('alarmArgs').value = '';
  $('alarmArgs').closest('details').open = false;
  $('alarmCond').value = 'always';
  $('alarmValue').value = '';
  $('alarmMessage').value = '';
  $('alarmAskAi').checked = false;
  $('alarmEnabled').checked = true;
  alarmStatus('', '');
  paintConditionHelp();
  renderServers('');
  renderTargets(chat()?.id || 'new');
}

function editAlarm(a) {
  editingId = a.id;
  if (a.type === 'reminder') {
    editingType = 'reminder'; $('alarmReminderFields').hidden = false; $('alarmMonitorFields').hidden = true;
    openEditor(); $('alarmEditTitle').textContent = `Editing "${a.name}"`; $('alarmSave').textContent = 'Save changes';
    $('alarmName').value = a.name; $('reminderMessage').value = a.message || '';
    $('reminderStart').value = ''; $('reminderAt').value = dateTimeInput(nextAlarmRunAt(a));
    $('reminderEvery').value = a.everyMs ? fmtDuration(a.everyMs) : '';
    $('reminderRepeat').value = String(a.everyMs ? a.repeat || 0 : 1);
    $('alarmEnabled').checked = a.enabled !== false; alarmStatus('', ''); renderTargets(a.target || 'new', 'reminderTarget'); paintNextRun(); return;
  }
  editingType = 'monitor'; $('alarmReminderFields').hidden = true; $('alarmMonitorFields').hidden = false;
  openEditor();
  $('alarmEditTitle').textContent = `Editing "${a.name}"`;
  $('alarmSave').textContent = 'Save changes';
  $('alarmName').value = a.name;
  $('alarmStart').value = a.startAfterMs ? fmtDuration(a.startAfterMs) : '';
  $('alarmEvery').value = fmtDuration(a.everyMs);
  $('alarmRepeat').value = String(a.repeat || 0);
  $('alarmArgs').value = Object.keys(a.args || {}).length ? JSON.stringify(a.args, null, 2) : '';
  $('alarmArgs').closest('details').open = !!$('alarmArgs').value;
  $('alarmCond').value = a.condition;
  $('alarmValue').value = a.value || '';
  $('alarmMessage').value = a.message && a.message !== DEFAULT_MESSAGE ? a.message : '';
  $('alarmAskAi').checked = a.askAi !== false;
  $('alarmEnabled').checked = a.enabled !== false;
  alarmStatus('', '');
  paintConditionHelp();
  renderTargets(a.target || 'new');
  const usable = usableServers();
  const srv = usable.find((s) => s.id === a.serverId) || usable.find((s) => {
    const prefix = cleanName(s.name || s.id);
    return a.tool?.startsWith(`${prefix}__`) || a.tool?.startsWith(`${prefix}/`);
  });
  renderServers(srv?.id || '', a.tool);
  paintNextRun();
}

function alarmStatus(text, cls) {
  const el = $('alarmStatus');
  el.className = `status${cls ? ` ${cls}` : ''}`;
  el.textContent = text;
}

function usableServers() {
  return mcpServers.filter((s) => s.enabled !== false && !s.builtin && s.transport !== 'builtin');
}

function renderServers(selected, savedTool = '') {
  const sel = $('alarmServer');
  if (!sel) return;
  const usable = usableServers();
  const missing = savedTool && !selected;
  sel.replaceChildren(...usable.map((s) => new Option(s.name, s.id)));
  if (missing || !usable.length) sel.prepend(new Option(missing ? 'Saved server unavailable' : 'No MCP server enabled', ''));
  if (selected || missing) sel.value = selected;
  void loadTools(sel.value, savedTool);
}

/* The chat an alarm fires into. Besides "always a fresh chat" and the chat the
   alarm was created in, an existing conversation with a provider can be picked,
   so the alarm keeps talking to a model that already has the context. */
function renderTargets(selected, id = 'alarmTarget') {
  const sel = $(id);
  if (!sel) return;
  const here = chat();
  let opts = '<option value="new">a new conversation</option>';
  if (here) opts += `<option value="current">this chat (${here.title || 'Untitled'})</option>`;
  opts += chats.filter((c) => c.messages?.length).slice(0, 40)
    .map((c) => `<option value="${c.id}">${c.title || 'Untitled'}</option>`).join('');
  sel.innerHTML = opts;
  sel.value = ['new', 'current'].includes(selected) || chats.some((c) => c.id === selected) ? selected : 'new';
}

function paintConditionHelp() {
  const c = $('alarmCond').value;
  $('alarmValueHint').textContent = CONDITION_HINT[c] || '';
  const needsValue = !['always', 'never', 'changed'].includes(c);
  $('alarmValue').disabled = !needsValue;
  if (!needsValue) $('alarmValue').value = '';
}

async function loadTools(serverId, savedTool = '') {
  const request = ++toolLoad;
  const select = $('alarmTool');
  select.disabled = true;
  select.replaceChildren(new Option(serverId ? 'Loading tools…' : 'Choose an MCP server', ''));
  renderArgsSchema();

  let tools = toolCache.get(serverId);
  let failed = false;
  if (serverId && !tools) {
    try {
      const response = await fetch(`/api/mcp/${encodeURIComponent(serverId)}/tools`);
      if (!response.ok) throw new Error('Could not load MCP tools');
      tools = (await response.json()).tools || [];
      if (request === toolLoad) toolCache.set(serverId, tools);
    } catch { failed = true; }
  }
  if (request !== toolLoad) return;

  const server = mcpServers.find((s) => s.id === serverId);
  const prefix = server ? cleanName(server.name || server.id) : '';
  const choices = (tools || []).map((tool) => new Option(tool.name, `${prefix}__${tool.name}`));
  const savedChoice = savedTool && choices.find((option) => savedTool === option.value || savedTool === option.text
    || savedTool === `${prefix}/${option.text}`);
  if (savedTool && !savedChoice) choices.unshift(new Option(`${savedTool} (unavailable)`, savedTool));
  const empty = failed ? 'Could not load tools' : serverId ? 'No tools available' : 'Choose an MCP server';
  select.replaceChildren(...(choices.length ? choices : [new Option(empty, '')]));
  if (savedChoice) select.value = savedChoice.value;
  select.disabled = !choices.length;

  const schema = tools?.find((tool) => `${prefix}__${tool.name}` === select.value)?.inputSchema;
  const originalArgs = savedTool ? getAlarm(editingId)?.args : {};
  renderArgsSchema(schema, originalArgs);
  if (savedChoice && schema?.properties && Object.keys(originalArgs || {}).every((key) => Object.hasOwn(schema.properties, key))) {
    $('alarmArgs').value = '';
    $('alarmArgs').closest('details').open = false;
  }
}

function renderArgsSchema(schema, values = {}) {
  const box = $('alarmArgsFields'); if (!box) return;
  const props = schema?.properties || {};
  const required = new Set(schema?.required || []);
  box.innerHTML = Object.entries(props).map(([key, spec]) => {
    const value = values?.[key]; const title = `${esc(key)}${required.has(key) ? ' *' : ''}`;
    const choices = spec.enum || (spec.type === 'boolean' ? [true, false] : null);
    if (Array.isArray(choices)) return `<label class="field"><span>${title}</span><select data-arg-name="${esc(key)}" data-arg-type="enum" data-required="${required.has(key)}"><option value=""></option>${choices.map((v) => `<option value="${esc(JSON.stringify(v))}"${JSON.stringify(v) === JSON.stringify(value) ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select><small>${esc(spec.description || '')}</small></label>`;
    const complex = ['object', 'array'].includes(spec.type);
    const raw = complex && value != null ? JSON.stringify(value, null, 2) : value ?? '';
    return `<label class="field"><span>${title}</span><input data-arg-name="${esc(key)}" data-arg-type="${esc(spec.type || 'string')}" data-required="${required.has(key)}" value="${esc(raw)}"><small>${esc(spec.description || '')}</small></label>`;
  }).join('') || '<span class="note">Choose a tool to load its argument fields.</span>';
}

function argsFromFields() {
  const result = {};
  for (const input of $('alarmArgsFields').querySelectorAll('[data-arg-name]')) {
    const key = input.dataset.argName; const type = input.dataset.argType; let value = input.value;
    if (value === '' || value == null) { if (input.dataset.required === 'true') throw new Error(`${key} is required`); continue; }
    if (type === 'number' || type === 'integer') {
      value = Number(value);
      if (type === 'integer' ? !Number.isInteger(value) : !Number.isFinite(value)) throw new Error(`${key} must be ${type === 'integer' ? 'an integer' : 'a number'}`);
    } else if (['object', 'array', 'enum'].includes(type)) {
      try { value = JSON.parse(value); } catch { throw new Error(`${key} must contain valid JSON`); }
      if (type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(`${key} must be an object`);
      if (type === 'array' && !Array.isArray(value)) throw new Error(`${key} must be an array`);
    }
    result[key] = value;
  }
  return result;
}

/* The editor is a thin shell over the store's validation, so the model and the
   form cannot disagree about what a legal alarm is. */
async function saveFromForm() {
  const existing = editingId ? getAlarm(editingId) : null;
  if (editingType === 'reminder') {
    const delayText = $('reminderStart').value.trim();
    const parsedDelay = delayText ? parseDuration(delayText) : { ms: 0 };
    if (parsedDelay.error) { alarmStatus(parsedDelay.error, 'err'); return; }
    const intervalText = $('reminderEvery').value.trim();
    const parsedEvery = intervalText ? parseDuration(intervalText) : { ms: 0 };
    if (parsedEvery.error) { alarmStatus(parsedEvery.error, 'err'); return; }
    const atValue = $('reminderAt').value;
    if (atValue && delayText) { alarmStatus('Choose a delay or a date and time.', 'err'); return; }
    const absoluteAt = atValue ? new Date(atValue).getTime() : 0;
    if (atValue && !Number.isFinite(absoluteAt)) { alarmStatus('Choose a valid date and time.', 'err'); return; }
    const sameTime = existing && !delayText && atValue === dateTimeInput(nextAlarmRunAt(existing));
    const target = resolveTarget($('reminderTarget').value || 'new', chat()?.id || '');
    const r = storeReminder({ name: $('alarmName').value.trim() || 'reminder', message: $('reminderMessage').value,
      ...(sameTime ? {} : { startAfterMs: atValue ? Math.max(0, absoluteAt - Date.now()) : parsedDelay.ms, startAt: atValue ? absoluteAt : undefined }),
      everyMs: parsedEvery.ms, repeat: parsedEvery.ms ? Number($('reminderRepeat').value) || 0 : 1,
      target, enabled: $('alarmEnabled').checked }, existing || {});
    if (r.error) { alarmStatus(r.error, 'err'); return; }
    if (serverMode()) { try { await flushAlarmChanges(); } catch (error) { alarmStatus(error.message, 'err'); return; } }
    toast(editingId ? `Reminder "${r.alarm.name}" saved.` : `Reminder "${r.alarm.name}" created.`);
    closeEditor(); return;
  }
  const tool = $('alarmTool').value;
  if (!tool) { alarmStatus('Choose an MCP tool before saving.', 'err'); return; }
  const rawArgs = $('alarmArgs').value.trim();
  let args;
  if (rawArgs) {
    try { args = JSON.parse(rawArgs); }
    catch { alarmStatus('Arguments must be a JSON object.', 'err'); return; }
  } else {
    try { args = argsFromFields(); } catch (error) { alarmStatus(error.message, 'err'); return; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) { alarmStatus('Arguments must be a JSON object.', 'err'); return; }
  const srv = mcpServers.find((s) => s.id === $('alarmServer').value);
  const startAfter = $('alarmStart').value.trim();
  const changedStart = !existing || startAfter !== (existing.startAfterMs ? fmtDuration(existing.startAfterMs) : '');
  const input = {
    name: $('alarmName').value.trim(),
    tool,
    serverId: srv?.id || existing?.serverId || '',
    args,
    every: $('alarmEvery').value.trim() || '1m',
    ...(changedStart ? { startAfter: startAfter || 0 } : {}),
    condition: $('alarmCond').value,
    value: $('alarmValue').value,
    message: $('alarmMessage').value,
    repeat: Number($('alarmRepeat').value) || 0,
    target: $('alarmTarget').value || 'new',
    askAi: $('alarmAskAi').checked,
    enabled: $('alarmEnabled').checked,
  };
  if (input.repeat > MAX_REPEAT) input.repeat = MAX_REPEAT;
  input.target = resolveTarget(input.target, chat()?.id || '');
  const r = storeAlarm(input, existing || {});
  if (r.error) { alarmStatus(r.error, 'err'); return; }
  if (serverMode()) {
    try { await flushAlarmChanges(); }
    catch (error) { alarmStatus(error.message, 'err'); return; }
  }
  toast(editingId ? `Alarm "${r.alarm.name}" saved.` : `Alarm "${r.alarm.name}" created.`);
  closeEditor();
}
/* ------------------------------ run one check ------------------------------ */
/* One check, then whatever the answer implies: stats into the store, and when it
   matches, the tool call and its result pushed into the target chat before the
   model is asked to act. Used by the clock, by the "test" button and by the
   model's own alarm__run, so all three see the same thing. */
export async function runAlarmNow(ref, opts = {}) {
  const a = getAlarm(ref);
  if (!a) return { status: 'gone', error: 'no such alarm', matched: false, output: '', target: '' };
  if (serverMode()) {
    try {
      if (!await flushServerChats()) throw new Error('Save the target chat before running this alarm.');
      await flushAlarmChanges();
      const result = await api('alarms/' + encodeURIComponent(a.id) + '/run', 'POST', { dry: opts.dry === true });
      await refreshServerAlarms();
      return result;
    } catch (error) { return { status: "error", error: error.message, matched: false, output: "" }; }
  }
  if (a.type === 'reminder') {
    if (opts.dry) return { status: 'ok', matched: true, output: a.message, fired: false, target: targetLabel(a.target) };
    let target = chatFor(a);
    if (!target && a.target && a.target !== 'new') return { status: 'error', error: 'Alarm target chat is unavailable', matched: false, fired: false };
    if (!target) {
      target = startChat();
      target.title = a.name;
      $('chatTitle').value = target.title;
      renderChatList();
    }
    const now = Date.now();
    contextFor(target).appendMessage({ id: uid(), role: 'assistant', content: a.message, ts: now, files: [], alarm: a.name });
    saveChats();
    if (chat()?.id === target.id) renderThread();
    notify(a.message, 'hint', { id: 'reminder-' + a.id, title: a.name });
    const fireCount = (a.fireCount || 0) + 1;
    const finished = !!a.repeat && fireCount >= a.repeat;
    const row = patchAlarm(a.id, { lastCheckAt: now, lastStatus: 'ok', fireCount, lastFiredAt: now,
      enabled: finished ? false : a.enabled, note: finished ? ALARM_TOO : '' });
    return { status: 'ok', matched: true, output: a.message, fired: true, target: targetLabel(a.target), finished: !!row && finished };
  }
  const target = chatFor(a);
  let r;
  try {
    r = await checkAlarm(a, a.lastOutput, target?.id || chat()?.id || '');
  } catch (err) {
    // the host is down or unreachable: worth another tick, so it is never fatal
    const timedOut = /abort/i.test(err?.message || '');
    r = { ok: false, status: 'error', matched: false, output: '', ms: 0, fatal: false,
      error: timedOut ? 'the check took too long (120s) and was cancelled' : `could not reach the server: ${err?.message || err}` };
  }
  if (opts.dry === true) return { status: r.status, error: r.error, matched: r.matched, output: r.output,
    fired: false, target: target ? target.title || 'this chat' : 'a new chat' };
  const patch = {
    lastCheckAt: Date.now(),
    lastStatus: r.status || 'error',
    lastError: r.error || '',
    lastMs: r.ms || 0,
  };
  if (r.status === 'error' || r.status === 'badcond') {
    if (r.fatal) { patch.enabled = false; patch.note = r.error; }
  } else {
    patch.lastOutput = r.output;
  }
  let fired = false;
  if (r.matched && opts.dry !== true) {
    fired = await fireInto(a, r, target);
    if (fired) {
      patch.fireCount = (a.fireCount || 0) + 1;
      patch.lastFiredAt = Date.now();
      patch.lastDelivered = patch.lastCheckAt;
    }
  }
  const row = patchAlarm(a.id, patch);
  refresh();
  /* A condition that can never hold, or a tool that has gone away: say so once
     instead of failing quietly every tick. */
  if ((r.status === 'badcond' || r.fatal) && r.matched !== true && opts.dry !== true) {
    notify(`${a.name}: ${r.error}`, 'err', { id: 'alarm-' + a.id, title: 'Alarm stopped' });
  }
  return {
    status: r.status,
    error: r.error,
    matched: r.matched,
    output: r.output,
    fired,
    target: target ? target.title || 'this chat' : 'a new chat',
    finished: !!row && !!row.repeat && row.fireCount >= row.repeat,
  };
}

/* Which chat this alarm would use right now. "new" is a chat made for it; an id
   that has since been deleted parks the alarm rather than firing into nowhere. */
function chatFor(a) {
  const t = resolveTarget(a.target, a.originChatId || '');
  if (!t || t === 'new') return null;
  return chats.find((c) => c.id === t) || null;
}

/* ------------------------------- the injection ------------------------------- */
/* The delivery the model asked for: a real tool call with the tool's own output
   as its result, and the alarm's message as the result of a second call, so it
   arrives as a tool result and never as something the person typed. buildMessages
   replays exactly this shape, so what the thread shows and what the request
   carries are the same objects. */
function firedCalls(a, check) {
  const at = new Date().toLocaleString();
  const notifyCall = {
    id: 'alarm_' + uid(),
    name: 'alarm__fired',
    args: JSON.stringify({ alarm: a.name, check: { status: check.status, matched: true, ms: check.ms } }),
    result: fillAlarmMessage(fireRow(a, at), check.output),
    isError: false,
  };
  const toolCall = {
    id: 'call_' + notifyCall.id,
    name: toolNameOf(a),
    args: JSON.stringify(a.args || {}),
    result: check.output || '(no output)',
    isError: false,
  };
  return [toolCall, notifyCall];
}

/* The row as it will stand after this fire, so {name}/{server}/... read the truth
   even for an alarm whose stats were just written. */
const fireRow = (a, at) => ({ ...a, lastFiredAt: at, firedAt: at });

/* The name the model knows this tool by; an old row may still hold the bare tool
   name, in which case the MCP server's namespaced spelling is what fits. */
function toolNameOf(a) {
  const ref = String(a.tool || '');
  if (/(?:__|\/)/.test(ref)) return ref.replace('/', '__');
  const srv = mcpServers.find((s) => s.id === a.serverId);
  return toolRefFor(srv || { id: a.serverId, name: serverLabel(a.serverId) }, ref);
}

let injecting = false;
async function fireInto(a, check, target) {
  if (injecting) return false;
  const known = target && chats.some((c) => c.id === target.id);
  if (a.askAi !== false && turnInFlight(known ? target.id : undefined)) return false;
  const calls = firedCalls(a, check);
  injecting = true;
  try {
    const c = known ? target : startChat();
    const msg = {
      id: uid(), role: 'assistant', content: '', thinking: '', files: [],
      toolCalls: calls,
      rounds: [{ text: '', think: '', field: undefined, calls, usage: null, ms: 0 }],
      ts: Date.now(), alarm: a.name,
    };
    contextFor(c).appendMessage(msg);
    if (c.title === 'New chat') {
      c.title = `${a.name} (${a.everyMs % 60000 === 0 ? a.everyMs / 60000 + 'm' : Math.round(a.everyMs / 1000) + 's'})`;
      if (chat() === c) $('chatTitle').value = c.title;
    }
    if (!known) { $('chatTitle').value = c.title; renderChatList(); }
    if (a.askAi === false) {
      msg.content = fillAlarmMessage(fireRow(a), check.output);
      saveChats();
      if (chat()?.id === c.id) renderThread();
      toast(`"${a.name}" delivered to "${c.title}".`);
      return true;
    }
    const running = await runInjected(c);
    if (running) toast(`"${a.name}" fired into "${c.title}" — the tool result went to the model.`);
    else toast(`"${a.name}" matched, but "${c.title}" is busy — the next tick will try again.`, 'err');
    return running;
  } finally {
    injecting = false;
  }
}

/* --------------------------------- the clock --------------------------------- */
/* The schedule is kept here, in localStorage, because the chats it answers to are
   here too. That means alarms only tick while a tab is open: a closed browser
   runs nothing, and every tab shares one set of alarms, so claimAlarm (a
   synchronous localStorage write) hands each due slot to exactly one of them. */
async function tick() {
  if (running || injecting || busy) return;
  if (!autoRun()) return;
  const now = Date.now();
  for (const a of alarms) {
    if (a.enabled === false) continue;
    if (a.repeat && (a.fireCount || 0) >= a.repeat) continue;
    if (now < nextAlarmRunAt(a)) continue;
    if (a.target && a.target !== 'new' && !chatFor(a)) continue;  // parked: chat is gone
    if (!claimSlot(a.id, now)) continue;                          // another tab took it
    running = true;
    try {
      await runAlarmNow(a.id);
    } catch (err) {
      notify(`${a.name}: ${err?.message || err}`, 'err', { id: 'alarm-' + a.id, title: 'Alarm check failed' });
    } finally {
      running = false;
    }
    break;  // one check per tick: a slow tool must not stack up rounds
  }
}

/* --------------------------------- the panel --------------------------------- */
/* The store is the truth, so the list redraws whenever anything writes it: this
   tab's edits, the model's alarm__* calls, and other tabs' writes. */
let running = false;

function currentAlarms() { return listAlarms(); }

function wired() {
  $('alarmAuto').checked = autoRun();
}

$('alarmAuto').onchange = (e) => {
  setAutoRun(e.target.checked);
  toast(e.target.checked ? 'Fired alarms will be delivered.' : 'Alarms stop checking until this is on again.');
};

$('alarmList').addEventListener('click', (e) => {
  const row = e.target.closest('.alarm-item');
  const a = row && alarmById(row.dataset.id);
  if (!a) return;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'run') testAlarm(a, false);
  else if (act === 'preview') testAlarm(a, true);
  else if (act === 'edit') editAlarm(a);
  else if (act === 'del') drop(a);
});

$('alarmList').addEventListener('change', (e) => {
  if (e.target.dataset.act !== 'on') return;
  const row = e.target.closest('.alarm-item');
  const a = row && alarmById(row.dataset.id);
  if (!a) return;
  const enabled = e.target.checked;
  const reset = enabled && a.repeat && a.fireCount >= a.repeat;
  patchAlarm(a.id, { enabled, note: enabled ? '' : a.note,
    ...(reset ? { fireCount: 0, lastStatus: '', lastError: '' } : {}) });
});

$('alarmServer').onchange = () => { void loadTools($('alarmServer').value); };
$('alarmTool').onchange = () => {
  const tools = toolCache.get($('alarmServer').value) || [];
  const name = $('alarmTool').selectedOptions[0]?.text;
  renderArgsSchema(tools.find((tool) => tool.name === name)?.inputSchema);
};
$('alarmCond').innerHTML = CONDITIONS.map((c) => `<option value="${c}">${CONDITION_LABELS[c]}</option>`).join('');
$('alarmCond').onchange = paintConditionHelp;
$('alarmSave').onclick = () => saveFromForm();
$('alarmAdd').addEventListener('input', paintNextRun);
$('reminderStart').oninput = () => { if ($('reminderStart').value.trim()) $('reminderAt').value = ''; };
$('reminderAt').oninput = () => { if ($('reminderAt').value) $('reminderStart').value = ''; };
$('alarmCancel').onclick = closeEditor;
$('alarmNew').onclick = () => { addMode(); openEditor(); $('alarmName').focus(); };
$('reminderNew').onclick = () => { addMode(); editingType = 'reminder'; $('alarmReminderFields').hidden = false; $('alarmMonitorFields').hidden = true;
  $('alarmEditTitle').textContent = 'New time reminder'; $('alarmSave').textContent = 'Create reminder'; $('reminderMessage').value = '';
  $('reminderStart').value = ''; $('reminderAt').value = ''; $('reminderEvery').value = ''; $('reminderRepeat').value = '0'; renderTargets(chat()?.id || 'new', 'reminderTarget'); openEditor(); $('reminderMessage').focus(); };

async function testAlarm(a, dry = false) {
  toast(`${dry ? 'Previewing' : 'Running'} "${a.name}"…`);
  const r = await runAlarmNow(a.id, { dry });
  if (r.status === 'gone') { toast(r.error, 'err'); return; }
  if (r.error) notify(`${a.name}: ${r.error}`, 'err', { id: 'alarm-test', title: 'Alarm test' });
  else if (r.matched) notify((r.output || '(no output)').slice(0, 400), 'hint',
    { id: 'alarm-test', title: `"${a.name}" matched — ${dry ? 'preview only' : r.fired ? `delivered to ${r.target}` : 'not delivered (a turn is running)'}` });
  else notify((r.output || '(no output)').slice(0, 400), 'hint', { id: 'alarm-test', title: `"${a.name}": condition not met` });
}

async function drop(a) {
  if (!confirm(`Delete the alarm "${a.name}"?`)) return;
  dropAlarm(a.id);
  if (editingId === a.id) closeEditor();
}

/* The alarm tools the model can call. They are listed as an "alarm" tool server so
   the model meets them in the tool list, but they are run here, not by the MCP
   host: they need this browser's alarms and its chats. */
async function openAlarms() {
  $('alarms').classList.remove('hidden');
  wired();
  toolCache = new Map();
  await Promise.all([loadMcpList().catch(() => {}), serverMode() ? refreshServerAlarms().catch(() => {}) : Promise.resolve(refresh())]);
  addMode();
}

/* Started once at boot. Every tab runs a clock; the claim keeps them from
   duplicating a fire, and the store's storage event keeps their lists in step. */
async function startAlarmRuntime() {
  wired();
  if (!serverMode()) watchAlarmStore();
  onAlarms(() => { alarms = listAlarms(); if (!$('alarms').classList.contains('hidden')) renderAlarms(); });
  if (serverMode()) {
    await refreshServerAlarms({ migrate: true });
    setInterval(() => { if (!document.hidden) refreshServerAlarms().catch(() => {}); }, 4000);
    return;
  }
  refresh();
  setInterval(tick, TICK_MS);
}

export { closeAlarmEditor, currentAlarms, isAlarmTool, openAlarms, renderAlarms, startAlarmRuntime };
