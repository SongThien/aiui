export const SUBMIT_ANSWER = 'submit_answer';
export const SYSTEM_REQUEST = 'system_request';

export const handoffDetails = [
  'Capture the outcome, key tool findings, and decisions or user requirements that affect follow-up.',
  'Copy exact IDs, paths, links, or version names needed later and say what each identifies.',
  'Keep the exact aiui-media:// link for each image the next model needs to see. Omit links to images that are no longer relevant.',
  'Record what was archived and where to retrieve it. If archiving is still needed, name the items and mark it as pending.',
  'Keep notes that would change the next action, including verification status, errors, blockers, and what remains to do.',
  'Use short bullets when helpful. Keep relevant items only and exclude credentials and raw tool logs.',
].join(' ');

export const submissionTool = {
  type: 'function',
  function: {
    name: SUBMIT_ANSWER,
    description: 'Finish this turn with the user-facing answer and a handoff for future turns. Call this on its own after any other tools finish.',
    parameters: {
      type: 'object',
      properties: {
        turn_summary: { type: 'string', default: '', description: handoffDetails },
        answer: { type: 'string', default: '', description: 'The final answer to display to the user. Markdown is supported.' },
        speech: { type: 'string', description: 'Optional plain-text words to read aloud using the agent’s configured voice. Omit for a silent reply.' },
      },
      required: ['answer'],
    },
  },
};

export function submissionToolFor(requireSpeech) {
  if (!requireSpeech) return submissionTool;
  const spec = submissionTool.function;
  const { properties, required } = spec.parameters;
  return { ...submissionTool, function: { ...spec, parameters: {
    ...spec.parameters, required: [...required, 'speech'],
    properties: { ...properties, speech: { type: 'string', minLength: 1, description: 'Plain-text words to read aloud using the agent’s configured voice.' } },
  } } };
}

export const submissionInstruction = [
  'Finish every turn by calling submit_answer once, on its own. Put the final user-facing response in answer and a self-contained handoff in turn_summary. Normal text does not submit the turn.',
  'Future turns may receive this handoff in place of tool results. Carry forward relevant facts from any earlier handoff for this turn and update them with the latest results.',
  handoffDetails,
].join('\n');

export function compactMode(value) {
  return value === 'submit' || value === 'strip' ? value : 'background';
}

export const internalCall = (name) => name === SUBMIT_ANSWER || name === SYSTEM_REQUEST;
export const internalPrefix = (name) => name && (SUBMIT_ANSWER.startsWith(name) || SYSTEM_REQUEST.startsWith(name));

export function allowSubmission(options) {
  const choice = options.tool_choice;
  if (choice === 'none' || (choice?.type === 'function' && (choice.function?.name ?? choice.name) !== SUBMIT_ANSWER)) {
    delete options.tool_choice;
  }
}

export function readSubmission(calls, requireSpeech = false) {
  const call = calls.find(({ name }) => name === SUBMIT_ANSWER);
  if (!call) return null;
  try {
    const { answer, turn_summary: summary = '', speech } = JSON.parse(call.args);
    const spokenText = typeof speech === 'string' ? speech.trim() : '';
    if (typeof answer === 'string' && answer.trim() && typeof summary === 'string' && (!requireSpeech || spokenText)) {
      return { answer, summary: summary.trim(), ...(spokenText ? { speech: spokenText } : {}) };
    }
  } catch { /* the model can correct malformed arguments on the next round */ }
  return null;
}

export function submissionReminder(id, draft, thinking, field, requireSpeech = false) {
  return [
    {
      role: 'assistant', content: draft ? draft.slice(0, 6000) : null,
      tool_calls: [{ id, type: 'function', function: { name: SYSTEM_REQUEST, arguments: '{}' } }],
      ...(thinking ? { [field || 'reasoning_content']: thinking.slice(0, 4000) } : {}),
    },
    {
      role: 'tool', tool_call_id: id,
      content: `The turn ended without a valid submit_answer. Submit now using that tool only with a non-empty answer and a self-contained turn_summary. ${requireSpeech ? 'Include non-empty plain text in speech. ' : ''}${handoffDetails}`,
    },
  ];
}
