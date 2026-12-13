import { assistantContext, checkpointIndex, strippedMessageIds, SUMMARIZE_NUDGE } from './prompt-data.mjs';

export const SUMMARY_THRESHOLD = 5000;

export function summaryText(choice) {
  if (choice?.finish_reason && !['stop', 'end_turn'].includes(choice.finish_reason)) {
    throw new Error(`Incomplete summary (${choice.finish_reason}). The original context was kept.`);
  }
  const raw = choice?.message?.content ?? choice?.text;
  const text = typeof raw === 'string' && raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
  if (!text) throw new Error('The model returned an empty summary.');
  return text;
}

// Only consider notes that are actually going into replay, never discarded caches.
export function replayNotes(chat, mode) {
  const notes = [];
  const end = checkpointIndex(chat);
  const covered = strippedMessageIds(chat);
  if (chat.summary && chat.summaryTo) notes.push({ field: 'summary', text: chat.summary, ids: [chat.summaryTo] });
  if (chat.strippedSummary?.text) notes.push({ field: 'strippedSummary', text: chat.strippedSummary.text, ids: [...covered] });
  for (const message of chat.messages.slice(end + 1)) {
    if (message.role !== 'assistant' || covered.has(message.id) || message.contextStripped) continue;
    const context = assistantContext(message, mode);
    if (context?.field) notes.push({ field: context.field, text: context.text, ids: [message.id], assistantId: message.id });
  }
  return notes;
}

export function replaceNote(chat, note, text) {
  if (note.assistantId) {
    const message = chat.messages.find(m => m.id === note.assistantId);
    if (message?.[note.field] !== note.text) throw new Error('The turn summary changed during compaction.');
    message[note.field] = text;
  } else if (note.field === 'strippedSummary') {
    if (chat.strippedSummary?.text !== note.text) throw new Error('The conversation summary changed during compaction.');
    chat.strippedSummary = { ...chat.strippedSummary, text };
  } else {
    if (chat.summary !== note.text) throw new Error('The checkpoint changed during compaction.');
    chat.summary = text;
  }
}

export function summaryPart(text, { start, end, carry = '' }, shorten = false) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length
    || typeof carry !== 'string' || carry.length > 64000) throw new Error('Invalid summary segment.');
  const instruction = shorten
    ? 'Condense this old conversation summary to at most 1500 tokens. Preserve concrete requirements, decisions, identifiers, results and unfinished work. Merge any previous handoff. Return only the condensed summary.'
    : SUMMARIZE_NUDGE;
  const previous = carry ? 'Previous handoff:\n' + carry + '\n\n' : '';
  return [{ role: 'user', content: previous + text.slice(start, end) + '\n\n' + instruction }];
}

// Every segment is included before the caller commits the new coverage boundary.
export async function summarizeParts(text, limit, build, measure, complete) {
  let start = 0, carry = '';
  if (!text.trim()) throw new Error('No transcript available for compaction.');
  while (start < text.length) {
    let end = Math.min(text.length, start + limit * 4);
    for (;;) {
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      if (end <= start) throw new Error('The context window is too small for a summary.');
      const prompt = await build({ start, end, carry });
      const used = await measure(prompt);
      if (used <= limit) {
        carry = await complete(prompt);
        start = end;
        break;
      }
      end = start + Math.floor((end - start) * limit / used * 0.9);
    }
  }
  return carry;
}
