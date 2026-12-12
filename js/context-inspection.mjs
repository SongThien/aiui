import { assistantContext, checkpointIndex, strippedMessageIds } from './prompt-data.mjs';
import { startsChatTurn } from './chat-window.mjs';

export const contextLabels = {
  summary: 'Summarized',
  omitted: 'Omitted from context',
  names: 'Tool names only',
  answer: 'Answer only',
  cached: 'Not in context yet',
  raw: 'Kept in context',
};

export function toolRounds(message) {
  let number = 0;
  return (message.rounds || []).flatMap((round, index) => round.calls?.length
    ? [{ index, number: ++number, tools: round.calls.map((call) => call.name || 'tool') }]
    : []);
}

export const contextRoundKind = (fold, index) =>
  !fold || index >= fold.rawFrom ? 'raw' : index < fold.upto ? fold.kind : 'answer';

export function inspectContext(chat, mode) {
  const entries = new Map();
  const messages = new Map();
  const end = checkpointIndex(chat);
  const stripped = strippedMessageIds(chat);
  const add = (key, entry) => {
    const value = { key, refs: [], ...entry };
    entries.set(key, value);
    return value;
  };
  if (chat.summary && end >= 0) {
    add('checkpoint', { kind: 'summary', title: 'Checkpoint summary', text: chat.summary,
      ids: chat.messages.slice(0, end + 1).map((message) => message.id) });
  }
  if (chat.strippedSummary?.text) {
    add('stripped', { kind: 'summary', title: 'Older turns summary', text: chat.strippedSummary.text,
      ids: [...stripped] });
  }
  let turn = 0;
  let turnTitle = '';
  let turnId;
  for (const [index, message] of chat.messages.entries()) {
    if (startsChatTurn(message) || !turnId) {
      turn++;
      turnId = message.id;
      const title = typeof message.content === 'string' ? message.content.trim() : '';
      turnTitle = (title || message.alarm?.name || 'Attachments').replace(/\s+/g, ' ').slice(0, 100);
    }
    const ref = { id: message.id, turn, turnId, title: turnTitle };
    let entry = index <= end && entries.get('checkpoint');
    const strippedEntry = stripped.has(message.id) && entries.get('stripped');
    if (strippedEntry && entry && strippedEntry !== entry) strippedEntry.refs.push(ref);
    entry ||= strippedEntry;
    if (!entry && (index <= end || stripped.has(message.id) || message.contextStripped)) {
      entry = entries.get('omitted') || add('omitted', { kind: 'omitted', title: 'Omitted turns' });
    }
    if (entry) {
      entry.refs.push(ref);
      messages.set(message.id, { entry, ref, rounds: toolRounds(message) });
      continue;
    }
    if (message.role !== 'assistant') continue;

    const fold = assistantContext(message, mode);
    const rounds = toolRounds(message);
    const coveredRounds = rounds.filter(({ index }) => contextRoundKind(fold, index) !== 'raw');
    const rawRounds = rounds.filter(({ index }) => !fold || index >= fold.rawFrom);
    let cached;
    if (fold) {
      entry = add('rounds:' + message.id, { ...fold, title: (rounds.length ? 'Tool rounds · Turn ' : 'Summary · Turn ') + turn,
        assistantId: message.id, coveredRounds, rawRounds, refs: [ref] });
    }
    if (message.turnSummary?.trim() && fold?.field !== 'turnSummary') {
      cached = add('submitted:' + message.id, { kind: 'cached', title: 'Submitted summary · Turn ' + turn,
        text: message.turnSummary, refs: [ref] });
    }
    for (const [key, text] of Object.entries(message.prefetched || {})) {
      const upto = Number(key);
      if (typeof text !== 'string' || !text.trim() || upto <= 0 || upto > (message.rounds?.length || 0)
        || (fold?.upto === upto && fold.text === text)) continue;
      const prefetched = add('cached:' + message.id + ':' + key, { kind: 'cached', title: 'Background summary · Turn ' + turn,
        text, refs: [ref], coveredRounds: rounds.filter(({ index }) => index < upto) });
      cached ||= prefetched;
    }
    if (entry || cached) messages.set(message.id, { entry: entry || cached, fold: entry, ref, rounds });
  }
  return { entries, messages };
}

export function summaryTarget(chat, entry) {
  if (entry?.kind !== 'summary' || typeof entry.text !== 'string') return null;
  if (entry.key === 'checkpoint') return { owner: chat, field: 'summary', scope: entry.ids };
  if (entry.key === 'stripped') return { owner: chat, field: 'strippedSummary', scope: entry.ids };
  const owner = chat.messages.find(({ id }) => id === entry.assistantId);
  if (!owner?.rounds?.length || !entry.field || !Number.isInteger(entry.upto) || entry.upto < 0 || entry.upto > owner.rounds.length) return null;
  return { owner, field: entry.field, scope: [entry.upto] };
}

const sameScope = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function previousSummary(chat, entry) {
  const target = summaryTarget(chat, entry);
  const undo = target?.owner.contextSummaryUndo?.[target.field];
  return undo?.applied === entry?.text && sameScope(undo.scope, target.scope) ? undo.text : null;
}

export function changeContextSummary(chat, mode, key, text, undo = false) {
  const entry = inspectContext(chat, mode).entries.get(key);
  const target = summaryTarget(chat, entry);
  if (!target) throw new Error('This summary can no longer be updated.');
  const next = undo ? previousSummary(chat, entry) : text;
  if (typeof next !== 'string' || !next.trim()) throw new Error('There is no summary to restore or apply.');
  const value = target.field === 'strippedSummary' ? { ...target.owner.strippedSummary, text: next } : next;
  const previous = undo ? null : { scope: target.scope, applied: next, text: entry.text };
  return { assistantId: entry.assistantId, field: target.field, value, previous };
}

export function installContextSummary(chat, { assistantId, field, value, previous }) {
  const owner = assistantId ? chat.messages.find(({ id }) => id === assistantId) : chat;
  if (!owner) return; // the affected turn can be outside the loaded history window
  owner[field] = value;
  const history = { ...owner.contextSummaryUndo };
  if (previous) history[field] = previous;
  else delete history[field];
  if (Object.keys(history).length) owner.contextSummaryUndo = history;
  else delete owner.contextSummaryUndo;
}
