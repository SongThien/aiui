export const CPT = 4;
export const MSG_OVERHEAD = 5;
export const IMAGE_TOKENS = 1000;
export const AUDIO_BYTES_PER_TOKEN = 2000;
export const TOOL_CALL_OVERHEAD = 10;

export function promptCalibration(estimate, actual, previousScale = 1) {
  const ratio = estimate > 0 ? actual / estimate : 0;
  const scale = ratio > 0 ? Math.min(3, Math.max(0.5, previousScale + 0.35 * (ratio - previousScale))) : previousScale;
  return { estimate, actual, scale };
}

export function estimateFromCalibration(raw, baseline) {
  const scale = baseline?.scale ?? 1;
  if (baseline?.estimate > 0 && raw >= baseline.estimate * 0.5) {
    return Math.max(0, baseline.actual + Math.ceil((raw - baseline.estimate) * scale));
  }
  return Math.ceil(raw * scale);
}

function contentTokens(content, textTokens, imageTokens) {
  if (content == null) return 0;
  if (typeof content === 'string') return textTokens(content);
  let n = 0;
  for (const part of content) {
    if (part.type === 'text') n += textTokens(part.text || '');
    else if (part.type === 'image_url') n += imageTokens(part.image_url?.url);
    else if (part.type === 'input_audio') n += Math.ceil(((part.input_audio?.data || '').length * 0.75) / AUDIO_BYTES_PER_TOKEN);
    else if (part.type === 'video_url') n += Math.max(IMAGE_TOKENS, Math.ceil(((part.video_url?.url || '').length * 0.75) / AUDIO_BYTES_PER_TOKEN));
    else if (part.type === 'file') n += Math.ceil(((part.file?.file_data || '').length * 0.75) / AUDIO_BYTES_PER_TOKEN);
    else n += 1;
  }
  return n;
}

/* Raw (unscaled) estimate. Callers use scaledEstimate() or anchoredEstimate()
   for the final number, or requestTokens() for the exact one. */
export function estimatePrompt(messages, tools, textTokens = (text) => Math.ceil(text.length / CPT), imageTokens = () => IMAGE_TOKENS) {
  let n = 0;
  for (const m of messages) {
    n += MSG_OVERHEAD + contentTokens(m.content, textTokens, imageTokens) + contentTokens(m.reasoning_content ?? m.reasoning, textTokens, imageTokens);
    for (const tc of m.tool_calls || []) n += TOOL_CALL_OVERHEAD + textTokens((tc.function?.arguments || '') + (tc.function?.name || ''));
  }
  if (tools?.length) n += textTokens(JSON.stringify(tools));
  return n;
}

