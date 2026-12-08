import { mediaLine } from './media-descriptor.mjs';

export function flattenMcpResult(result, refs = []) {
  if (!result) return '(empty result)';
  const bits = [];
  (result.content || []).forEach((item, i) => {
    if (item.type === 'text') bits.push(item.text);
    else if (refs[i]) bits.push(refs[i]);
    else if (item.type === 'image') bits.push(`[image ${item.mimeType} ${item.data?.length ?? 0} bytes — not stored in this browser]`);
    else if (item.type === 'audio') bits.push(`[audio ${item.mimeType} — not stored in this browser]`);
    else if (item.type === 'video') bits.push(`[video ${item.mimeType} — not stored in this browser]`);
    else if (item.type === 'resource') bits.push(`[resource ${item.resource?.uri ?? ''}]\n${item.resource?.text ?? ''}`);
    else bits.push(JSON.stringify(item));
  });
  if (result.structuredContent) bits.push(JSON.stringify(result.structuredContent, null, 2));
  const s = bits.filter(Boolean).join('\n').trim();
  return s.length > 40000 ? s.slice(0, 40000) + '\n…(truncated)' : (s || '(empty result)');
}

export function serverToolMedia(result) {
  const records = (result?.content || []).map((part) => part?.media);
  return {
    lines: records.map((record) => record ? mediaLine(record) : null),
    images: records.filter((record) => record?.kind === 'image' && record.model).map(({ id }) => 'aiui-media://' + id),
    media: records.filter(Boolean).map(({ id, kind, mime, name, bytes }) => ({ id, kind, mime, name, bytes })),
  };
}
