import { regenerateContextSummary, compactionInFlight } from './context-compact.js';
import { changeContextSummary, contextLabels, contextRoundKind, contextSummaryNumbers, inspectContext, installContextSummary, previousSummary, summaryTarget } from './context-inspection.mjs';
import { chat, chatHistoryOffset, flushServerChats, isRemoteRunning, requestPrefs, running, saveChats, updateSavedContextSummary } from './state.js';
import { api, serverMode } from './server-api.js';

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(label, action, className = 'ghost sm') {
  const element = node('button', label, className);
  element.type = 'button';
  element.onclick = action;
  return element;
}

function icon(name) {
  const element = node('i', '', name);
  element.setAttribute('aria-hidden', 'true');
  return element;
}

const busy = (c) => running(c.id) || isRemoteRunning(c.id) || compactionInFlight(c);
const messageRef = (ref) => 'Turn ' + ref.turn + ' · ' + ref.title;
const roundRef = (round) => 'Round ' + round.number + ' · ' + round.detail;

function sources(ids, history) {
  if (!ids?.length) return false;
  const present = new Set(history.messages.map(({ id }) => id));
  return ids.every((id) => present.has(id));
}

async function savedRecord(c, signal) {
  if (!serverMode()) {
    const revision = JSON.stringify(c);
    return { value: JSON.parse(revision), revision };
  }
  if (!await flushServerChats()) throw new Error('Could not save the chat before reading its context.');
  const record = await api('chats/' + encodeURIComponent(c.id) + '?all=1', 'GET', undefined, { signal });
  if (!record.value) throw new Error('The chat is unavailable.');
  return record;
}

export function openContextPanel(c, selected, { findSource, onChange }) {
  if (!c) return;
  const mode = () => requestPrefs(c).compactMode;
  let history = c;
  let report = inspectContext(history, mode());
  let summaryNumbers = contextSummaryNumbers(history, mode());
  const labelFor = (entry, kind = entry.kind) => {
    const number = summaryNumbers.get(entry.key);
    return kind === 'summary' && number ? 'Summary #' + number : contextLabels[kind];
  };
  let draft;
  let task;
  let message = '';
  let initialized = false;
  let selection = selected;
  const lifetime = new AbortController();
  const dialog = node('dialog', '', 'context-summary-dialog context-panel');
  dialog.setAttribute('aria-labelledby', 'context-panel-title');
  const heading = node('h2', 'Context');
  heading.id = 'context-panel-title';
  const status = node('div', '', 'context-panel-status');
  status.setAttribute('role', 'status');
  const layout = node('div', '', 'context-panel-layout');
  const picker = node('div', '', 'context-panel-picker');
  const list = node('nav', '', 'context-panel-list');
  list.setAttribute('aria-label', 'Context entries');
  const select = node('select');
  select.setAttribute('aria-label', 'Context entries');
  picker.append(list, select);
  const main = node('div', '', 'context-panel-main');
  const detail = node('section', '', 'context-panel-detail');
  const actions = node('footer', '', 'context-summary-actions');
  const close = button('×', () => dialog.close(), 'icon-btn context-panel-close');
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close';
  close.autofocus = true;
  main.append(detail, actions);
  layout.append(picker, main);
  const head = node('div', '', 'context-panel-head');
  head.append(heading, close);
  dialog.append(head, status, layout);
  document.body.appendChild(dialog);
  dialog.addEventListener('close', () => {
    lifetime.abort();
    dialog.remove();
  }, { once: true });
  dialog.showModal();

  const refresh = (value) => {
    history = value;
    report = inspectContext(value, mode());
    summaryNumbers = contextSummaryNumbers(value, mode());
  };
  const focusEntry = () => {
    const selectedMessage = report.messages.get(selection?.id);
    return report.entries.get(selection?.key) || selectedMessage?.entry || report.entries.values().next().value;
  };
  const action = async (label, work) => {
    if (task) return;
    task = label;
    message = '';
    render();
    try { await work(); }
    catch (error) { if (!lifetime.signal.aborted) message = error.message; }
    finally {
      task = undefined;
      if (!lifetime.signal.aborted) render();
    }
  };
  const jump = (id, index) => action('Opening source…', async () => {
    const target = await findSource(c, id, index);
    if (lifetime.signal.aborted) return;
    if (!target) throw new Error('This turn is unavailable.');
    dialog.close();
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    target.focus({ preventScroll: true });
  });
  const regenerate = (entry) => action('Regenerating summary…', async () => {
    if (busy(c)) throw new Error('Wait for the current run or compaction to finish.');
    const record = await savedRecord(c, lifetime.signal);
    const currentMode = mode();
    refresh(record.value);
    const current = report.entries.get(entry.key);
    const target = summaryTarget(history, current);
    if (!target || (current.ids && !sources(current.ids, history))) throw new Error('The original messages for this summary are unavailable.');
    const text = await regenerateContextSummary(c, record, current, lifetime.signal);
    draft = { key: current.key, field: target.field, record, mode: currentMode, text };
    detail.scrollTop = 0;
  });
  const update = (entry, undo) => action(undo ? 'Restoring summary…' : 'Applying summary…', async () => {
    if (busy(c)) throw new Error('Wait for the current run or compaction to finish.');
    const version = undo ? { record: await savedRecord(c, lifetime.signal), mode: mode() } : draft;
    if (mode() !== version.mode) throw new Error('The compaction mode changed. Reopen the panel and try again.');
    const current = inspectContext(version.record.value, version.mode).entries.get(entry.key);
    const target = summaryTarget(version.record.value, current);
    if (!target || (!undo && target.field !== version.field)
      || (undo && (current.text !== entry.text || previousSummary(history, entry) !== previousSummary(version.record.value, current)))) {
      throw new Error('The summary changed. Reopen the panel and try again.');
    }
    if (!undo && version.text === current.text) return;
    const edit = { key: entry.key, field: target.field, text: undo ? undefined : version.text, undo };
    const change = changeContextSummary(version.record.value, version.mode, edit.key, edit.text, edit.undo);
    if (serverMode()) await updateSavedContextSummary(c, version.record.head, edit);
    else {
      if (JSON.stringify(c) !== version.record.revision) throw new Error('Context changed. Reopen the panel and try again.');
      installContextSummary(c, change);
      saveChats();
    }
    installContextSummary(version.record.value, change);
    refresh(version.record.value);
    draft = undefined;
    message = undo ? 'Previous summary restored.' : 'Summary applied to future requests.';
    onChange(c);
  });
  const showText = (label, text) => {
    const section = node('section', '', 'context-panel-text');
    const content = node('pre', text, 'context-summary-content');
    content.tabIndex = 0;
    section.append(node('h3', label), content);
    return section;
  };

  const selectEntry = (key) => {
    selection = { key };
    draft = undefined;
    message = '';
    detail.scrollTop = 0;
    render();
  };
  let shownOptions;
  let entryButtons = new Map();
  select.onchange = () => selectEntry(select.value);

  function render() {
    status.textContent = task || message;
    status.hidden = !status.textContent;
    const entry = focusEntry();
    const selectedMessage = report.messages.get(selection?.id);
    const selectedRound = selectedMessage?.rounds?.find(({ index }) => index === selection?.round);
    const raw = selectedRound && entry?.rawRounds?.some(({ index }) => index === selectedRound.index);
    if (shownOptions !== report.entries) {
      shownOptions = report.entries;
      entryButtons = new Map();
      list.replaceChildren();
      select.replaceChildren();
      for (const item of shownOptions.values()) {
        const label = labelFor(item);
        const itemButton = button('', () => selectEntry(item.key), 'context-panel-entry');
        itemButton.append(node('span', item.title), node('small', label));
        entryButtons.set(item.key, itemButton);
        list.append(itemButton);
        select.add(new Option(item.title + ' · ' + label, item.key));
      }
      entryButtons.get(entry?.key)?.scrollIntoView({ block: 'nearest' });
    }
    for (const [key, itemButton] of entryButtons) {
      itemButton.disabled = !!task;
      if (key === entry?.key) itemButton.setAttribute('aria-current', 'true');
      else itemButton.removeAttribute('aria-current');
    }
    layout.classList.toggle('has-entries', !!entry);
    picker.hidden = !entry;
    select.value = entry?.key || '';
    select.disabled = !!task;
    actions.replaceChildren();
    detail.replaceChildren();
    if (!entry) {
      const empty = node('div', '', 'context-panel-empty');
      empty.append(icon('ri-stack-line'), node('p', initialized ? 'No compacted turns or saved summaries in this chat.' : 'Reading context…'));
      detail.append(empty);
      return;
    }

    const title = node('div', '', 'context-panel-title');
    const numbered = summaryNumbers.has(entry.key);
    title.append(node('h3', numbered ? labelFor(entry) : entry.title));
    if (!numbered) {
      const badge = node('span', labelFor(entry), 'context-panel-kind');
      badge.dataset.kind = entry.kind;
      title.append(badge);
    }
    detail.append(title);
    if (raw) detail.append(node('p', 'This round is kept in context. The summary below covers earlier rounds.'));
    if (entry.text) {
      const comparison = draft?.key === entry.key && node('div', '', 'context-panel-comparison');
      if (comparison) {
        comparison.append(showText('Current summary', entry.text), showText('New summary', draft.text));
        detail.append(comparison);
        if (entry.text === draft.text) detail.append(node('p', 'Both summaries are identical.'));
      } else {
        const label = entry.kind === 'summary' ? 'Current summary' : entry.kind === 'cached' ? 'Saved summary' : 'What the model receives';
        detail.append(showText(label, entry.text));
      }
    }

    const refs = node('details', '', 'context-panel-sources');
    const rounds = [...(entry.coveredRounds || []), ...(entry.rawRounds || [])];
    if (rounds.length && entry.assistantId) {
      const links = node('div', '', 'context-panel-links');
      for (const round of rounds) {
        const status = labelFor(entry, contextRoundKind(entry, round.index));
        const link = button(roundRef(round) + ' · ' + status, () => jump(entry.assistantId, round.index), 'context-panel-source');
        link.disabled = !!task;
        link.classList.toggle('on', round.index === selection?.round);
        links.append(link);
      }
      refs.append(node('summary', 'Rounds (' + rounds.length + ')'), links);
    } else {
      const turns = new Map();
      for (const ref of entry.refs) if (!turns.has(ref.turnId) || ref.id === selection?.id) turns.set(ref.turnId, ref);
      if (turns.size) {
        const links = node('div', '', 'context-panel-links');
        for (const ref of turns.values()) {
          const link = button(messageRef(ref), () => jump(ref.id, ref.id === selection?.id ? selection?.round : undefined), 'context-panel-source');
          link.disabled = !!task;
          link.classList.toggle('on', ref.turnId === selectedMessage?.ref.turnId);
          links.append(link);
        }
        refs.append(node('summary', 'Source turns (' + turns.size + ')'), links);
      }
    }
    if (refs.childNodes.length) {
      refs.open = !!selection?.id;
      detail.append(refs);
    }

    const target = summaryTarget(history, entry);
    if (!target) return;
    if (draft?.key === entry.key) {
      const cancel = button('Discard draft', () => { draft = undefined; message = ''; render(); });
      const apply = button('Apply summary', () => update(entry, false), 'primary');
      cancel.disabled = !!task;
      apply.disabled = !!task || entry.text === draft.text;
      actions.append(cancel, apply);
    } else {
      const previous = previousSummary(history, entry);
      if (previous != null) {
        const restore = button('Undo last apply', () => update(entry, true));
        restore.disabled = !!task;
        actions.append(restore);
      }
      const regen = button('Regenerate summary', () => regenerate(entry), 'primary');
      regen.disabled = !!task;
      actions.append(regen);
    }
  }

  if (serverMode() && chatHistoryOffset(c)) {
    void action('Reading earlier turns…', async () => {
      try {
        const { value } = await savedRecord(c, lifetime.signal);
        if (busy(c)) {
          const current = new Map(c.messages.map((item) => [item.id, item]));
          value.messages = value.messages.map((item) => {
            const replacement = current.get(item.id);
            current.delete(item.id);
            return replacement || item;
          }).concat([...current.values()]);
        }
        refresh(value);
      }
      finally { initialized = true; }
    });
  } else {
    initialized = true;
    render();
  }
}
