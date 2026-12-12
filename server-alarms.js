const { Worker } = require('node:worker_threads');
const { fail, token, validId } = require('./server-workspace');
const { providerForChat } = require('./server-prompt');
const alarmSchedule = import('./js/alarm-schedule.mjs');

function matchRegex(pattern, output) {
  return new Promise((resolve) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      try { parentPort.postMessage({ matched: new RegExp(workerData.pattern, 'i').test(workerData.output) }); }
      catch (error) { parentPort.postMessage({ bad: 'Invalid regex: ' + error.message }); }
    `, { eval: true, workerData: { pattern, output } });
    const finish = (result) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ bad: 'Alarm regex took too long' }), 1000);
    worker.once('message', finish);
    worker.once('error', (error) => finish({ bad: error.message }));
  });
}

function createAlarms(workspace, invoke, providerStore, restricted = false) {
  const { store, record, changed } = workspace;
  const live = new Set();
  const detached = new Set();
  const settings = () => store.get('config', 'alarms') || { auto: true };
  const rows = () => store.ids('alarms').map((id) => store.get('alarms', id)).filter(Boolean);
  const list = () => ({ ...settings(), configured: !!store.get('config', 'alarms'), rows: rows() });

  function save(id, body) {
    const old = store.get('alarms', id);
    if (old && body.stamp !== old.stamp) throw fail(409, 'Alarm changed on the server');
    if (body.deleted) { store.delete('alarms', id); return null; }
    const row = body.alarm;
    const reminder = row?.type === 'reminder';
    if (!row || typeof row.name !== 'string' || (row.type !== 'reminder' && (typeof row.tool !== 'string' || !row.tool))
      || !Number.isFinite(row.everyMs) || ((row.everyMs !== 0 || !reminder) && row.everyMs < 1000) || row.everyMs > 30 * 86400000
      || (reminder && (typeof row.message !== 'string' || !row.message.trim() || !Number.isFinite(row.startAt)))
      || String(row.value ?? "").length > 4000 || String(row.message ?? "").length > 8000
      || row.args == null || typeof row.args !== 'object' || Array.isArray(row.args)) throw fail(400, 'Invalid alarm definition');
    const { lastRun, lastCheckAt, fireCount, lastOutput, lastError, lastStatus, lastFiredAt, lastMs, lastDelivered, note, ...definition } = row;
    const next = { createdAt: Date.now(), ...(!old && body.migrate === true ? row : old), ...definition, id, stamp: token() };
    if (reminder && !next.everyMs) next.repeat = 1;
    if (body.resetFires === true) Object.assign(next, { fireCount: 0, lastStatus: '', lastError: '', note: '' });
    return store.put('alarms', id, next);
  }

  function target(row) {
    if (!row.target || row.target === 'new') return null;
    const id = ['current', 'this', 'this_chat'].includes(row.target) ? row.originChatId : row.target;
    if (!validId(id)) return null;
    return record('chats', id).value;
  }

  function alarmMessage(row, output, now) {
    const [server, ...tool] = String(row.tool).split(/__|\//);
    const fields = {
      output: output || '(no output)', name: row.name, server, tool: tool.join('/'),
      condition: row.condition, value: row.value, time: new Date(now).toISOString(),
    };
    return String(row.message || 'Alarm {name} fired at {time}. Review the tool output and act on it.')
      .replace(/\{(output|name|server|tool|condition|value|time)\}/g, (_, field) => fields[field] || '');
  }

  function newAlarmChat(title, provider, now, id = token().slice(0, 20)) {
    const agentId = store.get('config', 'settings')?.defaultAgentId;
    return { id, title, messages: [], created: now,
      providerId: provider?.id || '', modelId: provider?.model || '', ...(agentId ? { agentId } : {}) };
  }

  function deliver(row, check, chat, now) {
    const provider = providerForChat(providerStore(), chat);
    const id = token().slice(0, 20);
    const current = chat ? record('chats', chat.id).value : newAlarmChat(row.name, provider, now, id);
    if (!current) return null;
    const message = alarmMessage(row, check.output, now);
    const calls = [
      { id: 'call_' + id, name: row.tool.replace('/', '__'), args: JSON.stringify(row.args), result: check.output || '(no output)', isError: false },
      { id: 'alarm_' + id, name: 'alarm__fired', args: JSON.stringify({ alarm: row.name, check: { status: check.status, matched: true, ms: check.ms } }), result: message, isError: false },
    ];
    const entry = {
      id, role: 'assistant', content: row.askAi === false ? message : '', thinking: '', files: [], toolCalls: calls,
      rounds: [{ text: '', think: '', calls, usage: null, ms: 0 }], ts: now, alarm: row.name,
    };
    changed('chats', current.id, { ...current, messages: [...current.messages, entry] });
    if (row.askAi !== false && provider?.baseUrl) {
      const job = respond(current, provider, entry, message, check.output).catch((error) => {
        console.warn('Alarm model reply failed:', error.message);
      }).finally(() => detached.delete(job));
      detached.add(job);
    }
    return current.title;
  }

  async function respond(chat, provider, alarm, message, output) {
    const endpoint = new URL(String(provider.baseUrl).replace(/\/+$/, '') + '/chat/completions');
    if (!['http:', 'https:'].includes(endpoint.protocol)) return;
    const settings = store.get('config', 'settings') || {};
    const { agentPrefs, normalizeAgentSettings } = await import('./js/agents.mjs');
    const prefs = agentPrefs(normalizeAgentSettings(settings), chat);
    const messages = [];
    const { submissionTool, submissionInstruction, readSubmission, submissionReminder } = await import('./js/submission.mjs');
    const model = provider.model || undefined;
    const caps = provider.models?.find((item) => item.id === model);
    const canSubmit = prefs.compactMode === 'submit'
      && (caps?.manual ? caps.tools : provider.defCaps?.tools ?? provider.supportsTools ?? true);
    const systemPrompt = prefs.systemPrompt;
    const instructions = [systemPrompt, canSubmit && submissionInstruction].filter(Boolean).join('\n\n');
    if (instructions) messages.push({ role: 'system', content: instructions });
    if (chat.summary) messages.push({ role: 'system', content: String(chat.summary).slice(0, 12000) });
    for (const entry of chat.messages.slice(-20)) {
      if (['user', 'assistant'].includes(entry.role) && entry.content) {
        messages.push({ role: entry.role, content: String(entry.content).slice(0, 8000) });
      }
    }
    messages.push({ role: 'user', content: message + '\n\nTool output:\n' + output });
    const headers = { 'content-type': 'application/json' };
    if (provider.apiKey) headers.authorization = /^bearer /i.test(provider.apiKey) ? provider.apiKey : 'Bearer ' + provider.apiKey;
    const signal = AbortSignal.timeout(120000);
    const complete = async (context) => {
      const response = await fetch(endpoint, {
        method: 'POST', headers, signal, redirect: restricted ? 'error' : 'follow',
        body: JSON.stringify({ model, messages: context, stream: false, ...(canSubmit ? { tools: [submissionTool] } : {}) }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return (await response.json()).choices?.[0]?.message;
    };
    let reply = await complete(messages);
    let summary;
    let content = reply?.content;
    if (canSubmit) {
      const read = () => readSubmission((reply?.tool_calls || []).map(({ function: spec }) => ({ name: spec.name, args: spec.arguments })));
      let answer = read();
      for (let retries = 0; !answer && retries < 2; retries++) {
        reply = await complete(messages.concat(submissionReminder('system_' + token().slice(0, 20), reply?.content || '')));
        answer = read();
      }
      if (!answer) throw new Error('The model did not submit an alarm reply');
      ({ answer: content, summary } = answer);
    }
    if (typeof content !== 'string' || !content.trim()) return;
    const current = record('chats', chat.id).value;
    if (!current?.messages.some((entry) => entry.id === alarm.id)) return;
    const entry = { id: token().slice(0, 20), role: 'assistant', content, ts: Date.now(), files: [], ...(summary === undefined ? {} : { turnSummary: summary }) };
    changed('chats', chat.id, { ...current, messages: [...current.messages, { ...entry, alarmReplyTo: alarm.id }] });
  }

  async function run(id, dry = false, scheduled = false) {
    const alarm = store.get('alarms', id);
    if (!alarm) throw fail(404, 'Alarm unavailable');
    if (live.has(id)) throw fail(409, 'This alarm is already running');
    const chat = target(alarm);
    if (!chat && alarm.target && alarm.target !== 'new') throw fail(409, 'Alarm target chat is unavailable');
    live.add(id);
    const started = Date.now();
    try {
      if (alarm.type === 'reminder') {
        if (dry) return { status: 'ok', matched: true, output: alarm.message, fired: false, finished: false };
        const current = store.get('alarms', id);
        if (current?.stamp !== alarm.stamp) return { status: 'gone', matched: false, fired: false, finished: false };
        const now = Date.now();
        let reminderChat = chat;
        if (!reminderChat) {
          const provider = providerForChat(providerStore());
          reminderChat = newAlarmChat(alarm.name, provider, now);
        }
        const title = reminderChat.title;
        changed('chats', reminderChat.id, { ...reminderChat,
          messages: [...reminderChat.messages, { id: token().slice(0, 20), role: 'assistant', content: alarm.message, ts: now, files: [], alarm: alarm.name }] });
        const fireCount = (alarm.fireCount || 0) + 1;
        const finished = !!alarm.repeat && fireCount >= alarm.repeat;
        store.put('alarms', id, { ...alarm, ...(scheduled ? { lastRun: started } : {}), lastCheckAt: now, lastStatus: 'ok', fireCount,
          lastFiredAt: now, lastDelivered: now,
          enabled: finished ? false : alarm.enabled, note: finished ? 'Alarm too many times.' : '' });
        return { status: 'ok', matched: true, output: alarm.message, fired: true, target: title || 'a new chat', finished };
      }
      const { evalCondition } = await import('./js/alarm-condition.mjs');
      let check;
      try {
        const result = await invoke(alarm, chat?.id || '');
        const output = String(result.content || '').slice(0, 20000);
        if (result.isError) throw new Error(output || 'Tool returned an error');
        const condition = alarm.condition === 'regex'
          ? await matchRegex(String(alarm.value ?? ''), output)
          : evalCondition(alarm.condition, alarm.value, output, alarm.lastOutput || '');
        check = { status: condition.bad ? 'badcond' : 'ok', matched: !!condition.matched, error: condition.bad || null, output };
      } catch (error) {
        check = { status: 'error', matched: false, error: error.message, output: '' };
      }
      check.ms = Date.now() - started;
      if (dry) return { ...check, fired: false, finished: false };
      const current = store.get('alarms', id);
      if (current?.stamp !== alarm.stamp) return { ...check, fired: false, finished: false };
      const now = Date.now();
      const title = check.matched ? deliver(alarm, check, chat, now) : null;
      const fireCount = (alarm.fireCount || 0) + (title ? 1 : 0);
      const finished = !!alarm.repeat && fireCount >= alarm.repeat;
      const fatal = check.status === 'badcond' || /unknown tool|no such tool|unknown mcp server|is disabled/i.test(check.error || '');
      store.put('alarms', id, {
        ...alarm, ...(scheduled ? { lastRun: started } : {}), lastCheckAt: now, lastStatus: check.status, lastError: check.error || '', lastMs: check.ms,
        lastOutput: check.status === 'ok' ? check.output : alarm.lastOutput, fireCount,
        ...(title ? { lastFiredAt: now, lastDelivered: now } : {}),
        enabled: finished || fatal ? false : alarm.enabled,
        note: finished ? 'Alarm too many times.' : fatal ? check.error : '',
      });
      return { ...check, fired: !!title, target: title || chat?.title || 'a new chat', finished };
    } finally { live.delete(id); }
  }

  function start() {
    if (workspace.local) return;
    let ticking = false;
    setInterval(async () => {
      if (ticking || !settings().auto) return;
      ticking = true;
      try {
        const { nextAlarmRunAt } = await alarmSchedule;
        const now = Date.now();
        const due = rows().filter((a) => a.enabled !== false && (!a.repeat || (a.fireCount || 0) < a.repeat)
          && now >= nextAlarmRunAt(a)
          && (!a.target || a.target === 'new' || target(a)) && !live.has(a.id));
        for (const alarm of due) {
          if (live.size >= 4 || detached.size >= 12) break;
          void run(alarm.id, false, true).catch((error) => console.warn('Alarm check failed:', error.message));
        }
      } finally { ticking = false; }
    }, 1000).unref();
  }

  return { list, save, run, start, auto: (auto) => store.put('config', 'alarms', { auto: auto !== false }) };
}

module.exports = { createAlarms };
