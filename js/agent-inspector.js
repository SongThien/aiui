import { api } from './server-api.js';
import { activeId } from './state.js';
import { partialJsonString } from './canvas.js';
import { toolInput, toolOutput } from './tool-input.js';

let current;
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

export function inspectButton(chatId, id, call) {
  const button = node('button', 'Inspect', 'canvas-call-preview inspect-agent');
  button.type = 'button';
  button.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    openInspector(chatId, id, button, call);
  };
  return button;
}

function savedSummary(call) {
  let args, result;
  try { args = JSON.parse(call.args); } catch {}
  try { result = JSON.parse(call.result); } catch {}
  const media = (Array.isArray(args?.media) ? args.media : []).flatMap(uri => {
    const id = /^aiui-media:\/\/([\w-]+)$/.exec(uri)?.[1];
    return id ? [{ id, name: 'Attachment', mime: id }] : [];
  });
  return { name: call.agentName, done: true, partial: true, status: 'Saved summary',
    task: args?.task || call.args, media, elapsedMs: call.agentMs, usage: [],
    rounds: [{ text: result?.answer || call.result, calls: [] }] };
}

function activity(data, chatId, fields) {
  const body = document.createDocumentFragment();
  if (data.partial) body.append(node('small', 'Only the task, result and recorded metadata are available for this call.'));
  data.rounds.forEach(({ text, calls }, index) => {
    const round = Math.max(1, data.round - data.rounds.length + index + 1);
    body.append(node('h4', data.partial ? 'Result' : 'Round ' + round));
    if (text) body.append(node('pre', text));
    for (const [position, call] of calls.entries()) {
      if (call.name === 'submit_answer') {
        body.append(node('pre', partialJsonString(call.args, 'answer') || 'Preparing answer…'));
        continue;
      }
      const box = node('section');
      const state = call.isError ? 'Failed' : call.result != null ? 'Done' : call.phase || 'Streaming';
      box.append(node('strong', (call.name || 'Tool') + ' · ' + state));
      if (call.inspectionId) box.append(inspectButton(chatId, call.inspectionId));
      for (const [name, render] of [['args', toolInput], ['result', toolOutput]]) {
        if (call[name] == null || (name === 'args' && !call.args)) continue;
        const key = round + '/' + position + '/' + name;
        const field = render(call[name], fields.get(key));
        fields.set(key, field);
        box.append(field);
      }
      body.append(box);
    }
  });
  if (data.error) body.append(node('pre', data.error));
  if (!body.childNodes.length) body.append(node('p', data.done ? data.status : 'Waiting for output…'));
  return body;
}

function context(data) {
  const body = document.createDocumentFragment();
  body.append(node('h4', 'Task'), node('pre', data.task));
  if (data.media?.length) body.append(node('h4', 'Attachments'));
  for (const file of data.media || []) {
    const link = node('a', file.name + ' · ' + file.mime);
    link.href = '/api/media/' + encodeURIComponent(file.id) + '/original';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (file.kind === 'image') {
      const image = node('img');
      image.alt = file.name;
      image.src = link.href;
      link.prepend(image);
    }
    body.append(link, node('small', 'aiui-media://' + file.id));
  }
  body.append(node('h4', 'System prompt'), node('pre', data.partial ? 'Not recorded' : data.system || 'None'));
  return body;
}

function stats(data) {
  const body = node('dl');
  const sum = key => data.usage.some(u => Number.isFinite(u[key]))
    ? data.usage.reduce((total, u) => total + (u[key] || 0), 0) : null;
  const output = sum('completion_tokens');
  const rate = data.usage.at(-1)?.decode_rate;
  const speed = Number.isFinite(rate) ? rate.toFixed(1) + ' tok/s'
    : output && data.generationMs ? '≈ ' + (output * 1000 / data.generationMs).toFixed(1) + ' tok/s' : null;
  for (const [label, value] of [
    ['Model', data.modelId], ['Round', data.round], ['Elapsed', data.elapsedMs == null ? null : (data.elapsedMs / 1000).toFixed(1) + ' s'],
    ['Context tokens', data.contextTokens], ['Input tokens', sum('prompt_tokens')], ['Output tokens', output], ['Speed', speed],
  ]) body.append(node('dt', label), node('dd', value ?? '—'));
  body.append(node('small', 'Token counts and speed depend on provider usage reports.'));
  return body;
}

function openInspector(chatId, id, trigger, call) {
  current?.close();
  const panel = node('aside', null, 'agent-inspector');
  panel.setAttribute('aria-label', 'Agent inspector');
  const header = node('header'), title = node('strong', 'Agent inspector'), status = node('small', 'Connecting…');
  const close = node('button', '×'), stop = node('button', 'Stop agent', 'agent-stop');
  close.setAttribute('aria-label', 'Close inspector');
  stop.disabled = true;
  header.append(title, close);
  const tabs = node('nav'), body = node('div', null, 'agent-inspector-body');
  const footer = node('footer');
  footer.append(status, stop);
  panel.append(header, tabs, body, footer);
  document.body.append(panel);
  let selected = 'Activity', last, timer, pending, previous, stopping = false;
  const views = { Activity: activity, Context: context, Stats: stats };
  const fields = new Map();
  function paint(reset = false) {
    if (!last) return;
    const key = selected === 'Context' ? last.system : selected === 'Activity'
      ? JSON.stringify([last.rounds, last.error, last.done]) : last.elapsedMs;
    if (!reset && previous === key) return;
    previous = key;
    const follow = selected === 'Activity' && body.scrollHeight - body.scrollTop - body.clientHeight < 45;
    const top = body.scrollTop;
    body.replaceChildren(views[selected](last, chatId, fields));
    body.scrollTop = reset ? 0 : follow ? body.scrollHeight : top;
  }
  for (const name of Object.keys(views)) {
    const button = node('button', name);
    button.setAttribute('aria-pressed', String(selected === name));
    button.onclick = () => {
      selected = name;
      for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab === button));
      paint(true);
    };
    tabs.append(button);
  }
  const escape = e => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    dispose();
  };
  function dispose() {
    clearTimeout(timer);
    clearInterval(watchChat);
    pending?.abort();
    document.removeEventListener('keydown', escape, true);
    panel.remove();
    current = null;
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }
  const watchChat = setInterval(() => { if (activeId !== chatId) dispose(); }, 500);
  current = { close: dispose };
  close.onclick = dispose;
  document.addEventListener('keydown', escape, true);
  close.focus();
  const path = 'live-chats/' + encodeURIComponent(chatId) + '/agent?key=' + encodeURIComponent(id);
  async function refresh(cancel = false) {
    if (activeId !== chatId) return dispose();
    clearTimeout(timer);
    pending?.abort();
    const controller = pending = new AbortController();
    const { signal } = controller;
    try {
      let data;
      try {
        data = id ? await api(path, cancel ? 'POST' : 'GET', cancel ? { stop: true } : undefined, { signal }) : savedSummary(call);
      } catch (error) {
        if (error.status !== 404 || call?.result == null) throw error;
        data = savedSummary(call);
      }
      if (signal.aborted) return;
      last = data;
      title.textContent = data.name;
      status.textContent = data.status;
      stopping = data.status === 'Stopping';
      stop.disabled = data.done || stopping;
      stop.hidden = data.done;
      paint();
      if (data.done) return;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error.message;
      stop.disabled = true;
      if ([401, 403, 404].includes(error.status)) return;
    }
    timer = setTimeout(refresh, document.hidden ? 2000 : 500);
  }
  stop.onclick = () => {
    if (stopping || last?.done) return;
    stop.disabled = true;
    status.textContent = 'Stopping…';
    void refresh(true);
  };
  void refresh();
}
