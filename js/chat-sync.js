import { installContextSummary } from './context-inspection.mjs';
import { api } from './server-api.js';
import { CHAT_PAGE_TURNS, chatWindowStart, startsChatTurn } from './chat-window.mjs';

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const copy = (value) => JSON.parse(JSON.stringify(value));
const replace = (target, value) => {
  for (const key of Object.keys(target)) if (!Object.hasOwn(value, key)) delete target[key];
  Object.assign(target, value);
};

function changes(base, chat) {
  const { messages, ...meta } = chat;
  const delta = {};
  const { messages: previous = [], ...before } = base || {};
  if (!same(meta, before)) delta.meta = meta;
  let keep = 0;
  while (keep < previous.length && keep < messages.length && same(previous[keep], messages[keep])) keep++;
  if (keep !== previous.length || keep !== messages.length) {
    delta.keep = keep;
    delta.messages = messages.slice(keep);
  }
  return Object.keys(delta).length ? delta : null;
}

function merge(base, local, remote) {
  if (!base || !remote) return false;
  const { messages: baseMessages, ...before } = base;
  const { messages: localMessages, ...localMeta } = local;
  const { messages: remoteMessages, ...remoteMeta } = remote;
  const meta = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(localMeta), ...Object.keys(remoteMeta)])) {
    const ours = !same(localMeta[key], before[key]);
    const theirs = !same(remoteMeta[key], before[key]);
    if (ours && theirs && !same(localMeta[key], remoteMeta[key])) return false;
    meta[key] = ours ? localMeta[key] : remoteMeta[key];
  }
  let messages;
  if (same(localMessages, remoteMessages) || same(baseMessages, remoteMessages)) messages = localMessages;
  else if (same(baseMessages, localMessages)) {
    const localById = new Map(localMessages.map((message) => [message.id, message]));
    messages = remoteMessages.map((message) => {
      const item = localById.get(message.id);
      return same(item, message) ? item : message;
    });
  }
  else if (remoteMessages.length > baseMessages.length
    && baseMessages.every((message, index) => same(message, remoteMessages[index]))) {
    const ids = new Set(localMessages.map((message) => message.id));
    messages = localMessages.concat(remoteMessages.slice(baseMessages.length).filter((message) => !ids.has(message.id)));
  } else return false;
  replace(local, { ...meta, messages });
  return true;
}

export function createChatSync(onDrop) {
  const snapshots = new Map();
  const pending = new Set();
  const expanded = new Set();
  const replacements = new Set();
  const drop = (id) => {
    snapshots.delete(id);
    pending.delete(id);
    expanded.delete(id);
    replacements.delete(id);
    onDrop(id);
  };
  let queue = Promise.resolve();
  const serial = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  const read = (id, offset) => api('chats/' + encodeURIComponent(id) + (offset == null ? '' : '?from=' + offset));
  const absoluteDelta = (delta, offset) => delta.keep == null ? delta : { ...delta, keep: delta.keep + offset };
  const patch = (id, head, delta, keepalive) => api('chats/' + encodeURIComponent(id), 'PATCH', { head, delta }, { keepalive });

  function pull(chats, busy, deleted) {
    return serial(async () => {
      const index = new Map((await api('chats')).chats.map(({ id, head }) => [id, head]));
      const updated = new Set();
      for (const [id, head] of index) {
        const previous = snapshots.get(id);
        if (previous?.head === head || deleted.has(id) || busy(id)) continue;
        const current = chats.find((chat) => chat.id === id);
        if (current && changes(previous?.value, current)) continue;
        const record = await read(id, expanded.has(id) ? previous?.offset : undefined);
        if (!record.value || busy(id) || (current && changes(previous?.value, current))) continue;
        snapshots.set(id, record);
        if (current) replace(current, copy(record.value));
        else chats.push(copy(record.value));
        updated.add(id);
      }
      for (const id of new Set([...snapshots.keys(), ...chats.map((chat) => chat.id)])) {
        if (index.has(id) || pending.has(id) || deleted.has(id)) continue;
        drop(id);
        updated.add(id);
      }
      if (updated.size) chats.sort((a, b) => (b.created || 0) - (a.created || 0));
      return updated;
    });
  }

  function push(chats, deleted, { keepalive = false, trim = () => false, onTrim = () => {} } = {}) {
    const fitWindow = async (chat, saved) => {
      if (expanded.has(chat.id) || !trim(chat) || !same(chat.messages, saved.value.messages)) return;
      const start = chatWindowStart(saved.value.messages);
      if (start) {
        chat.messages = chat.messages.slice(start);
        const value = { ...saved.value, messages: saved.value.messages.slice(start) };
        snapshots.set(chat.id, { ...saved, value, offset: saved.offset + start });
      } else {
        if (!saved.offset || saved.value.messages.filter(startsChatTurn).length >= CHAT_PAGE_TURNS) return;
        const latest = await read(chat.id).catch(() => null);
        if (!latest?.value || latest.head !== saved.head || latest.offset >= saved.offset
          || !trim(chat) || !same(chat.messages, saved.value.messages)) return;
        const preceding = latest.value.messages.slice(0, saved.offset - latest.offset);
        chat.messages = copy(preceding).concat(chat.messages);
        snapshots.set(chat.id, latest);
      }
      onTrim(chat);
    };
    return serial(async () => {
      for (const id of [...deleted]) {
        const previous = snapshots.get(id);
        if (previous) {
          try { await patch(id, previous.head, { deleted: true }, keepalive); }
          catch (error) { if (error.status !== 409 || (await read(id)).value) throw error; }
        }
        snapshots.delete(id);
        pending.delete(id);
        expanded.delete(id);
        replacements.delete(id);
        deleted.delete(id);
      }
      for (const chat of chats) {
        if (deleted.has(chat.id)) continue;
        let previous = snapshots.get(chat.id);
        if (!previous && !pending.has(chat.id)) continue;
        const replacing = replacements.has(chat.id);
        let offset = replacing ? 0 : previous?.offset || 0;
        let value = copy(chat);
        let delta = replacing ? { ...changes(null, value), keep: 0, messages: value.messages } : changes(previous?.value, value);
        if (!delta) { if (previous) await fitWindow(chat, previous); continue; }
        const send = () => {
          const patchBody = absoluteDelta(delta, offset);
          return patch(chat.id, previous?.head ?? null, patchBody, keepalive && JSON.stringify(patchBody).length < 10000);
        };
        let result;
        try { result = await send(); }
        catch (error) {
          if (error.status !== 409 || keepalive || replacing) throw error;
          const fresh = await read(chat.id, previous?.offset);
          if (!fresh.value) { drop(chat.id); continue; }
          if ((previous && previous.offset !== fresh.offset) || (!same(chat, fresh.value) && !merge(previous?.value, chat, fresh.value))) throw error;
          previous = fresh;
          offset = fresh.offset || 0;
          value = copy(chat);
          delta = changes(previous.value, value);
          result = delta ? await send() : fresh;
        }
        const saved = { head: result.head, value, offset };
        snapshots.set(chat.id, saved);
        await fitWindow(chat, saved);
        pending.delete(chat.id);
        replacements.delete(chat.id);
      }
      return true;
    });
  }

  const rebase = (chat) => serial(async () => {
    const previous = snapshots.get(chat.id);
    const fresh = await read(chat.id, previous?.offset);
    if (!fresh.value) {
      drop(chat.id);
      throw new Error('The chat was deleted on the server.');
    }
    if (fresh.head === previous?.head) return;
    // A continued reply mutates the working message without changing its id.
    // Keep the saved base independent so the next push detects that edit.
    if (previous?.offset !== fresh.offset || !merge(previous?.value, chat, copy(fresh.value))) throw new Error("Chat changed in another session. The prompt could not be rebuilt.");
    snapshots.set(chat.id, fresh);
  });

  const loadOlder = (chat) => serial(async () => {
    const previous = snapshots.get(chat.id);
    if (!previous?.offset) return false;
    const page = await api('chats/' + encodeURIComponent(chat.id) + '?before=' + previous.offset + '&head=' + encodeURIComponent(previous.head));
    if (!page.value || page.head !== previous.head) return false;
    const older = page.value.messages;
    snapshots.set(chat.id, { ...previous, offset: page.offset,
      value: { ...previous.value, messages: older.concat(previous.value.messages) } });
    chat.messages = copy(older).concat(chat.messages);
    expanded.add(chat.id);
    return older.length > 0;
  });

  const compactEarlier = (chat) => serial(async () => {
    const previous = snapshots.get(chat.id);
    if (!previous?.offset) return false;
    const result = await api('chats/' + encodeURIComponent(chat.id) + '/compact-earlier', 'POST', {
      head: previous.head, before: previous.offset,
    });
    snapshots.set(chat.id, { ...previous, head: result.head });
    return result.changed;
  });

  const updateSummary = (chat, head, edit) => serial(async () => {
    const previous = snapshots.get(chat.id);
    if (!previous || previous.head !== head || changes(previous.value, chat)) {
      throw new Error('Context changed. Reopen the panel and try again.');
    }
    const result = await api('chats/' + encodeURIComponent(chat.id) + '/context-summary', 'POST', { head, ...edit });
    installContextSummary(previous.value, result.change);
    installContextSummary(chat, result.change);
    snapshots.set(chat.id, { ...previous, head: result.head });
    return result.head;
  });

  return { pull, push, rebase, loadOlder, compactEarlier, updateSummary,
    trackNew: (id) => pending.add(id), trackReplacement: (id) => replacements.add(id),
    head: (id) => snapshots.get(id)?.head, offset: (id) => snapshots.get(id)?.offset || 0,
  };
}
