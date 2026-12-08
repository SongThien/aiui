import { capsOf, prov, requestPrefs } from './state.js';
import { replayChat } from './prompt-data.mjs';
export { KEEP_ATTACHMENTS, TOOL_CAPS, ANSWER_CAPS, MAX_FILE_CHARS, cut, videoParts, dropOldAttachments,
  capToolOutput, capAnswers, renderTranscript, turnStarts, compactedCalls, compactedCallList, foldTarget } from './prompt-data.mjs';

export function buildMessages(c, p = prov(c)) {
  return replayChat(c, requestPrefs(c), capsOf(p));
}
