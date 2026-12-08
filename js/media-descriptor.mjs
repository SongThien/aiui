export const MEDIA_SCHEME = 'aiui-media://';
export const kindOf = (mime, name = '') => /^image\//i.test(mime) ? 'image'
  : /^audio\//i.test(mime) ? 'audio'
    : /^video\//i.test(mime) ? 'video'
      : /^application\/pdf$/i.test(mime) || /\.pdf$/i.test(name) ? 'pdf'
        : 'file';

export const fmtBytes = (n) => !n ? '0 B' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;

export function mediaLine(rec) {
  const kind = kindOf(rec.mime, rec.name);
  const label = String(rec.name || kind).replace(/[[\]()]/g, '');
  const uri = MEDIA_SCHEME + rec.id;
  /* Every showable kind goes out as the same markdown image — md() paints audio
     and video inline from it, like a picture. pdf/file stay a link: there is
     nothing in the answer to play, so the viewer (download for a file) is the
     useful thing. */
  const md = kind === 'pdf' || kind === 'file' ? `[${label}](${uri})` : `![${label}](${uri})`;
  const how = kind === 'pdf' || kind === 'file'
    ? `to show the user this ${kind}, put this exact link in your reply`
    : `to show the user this ${kind}, put this exact markdown image in your reply — it displays right in the answer`;
  return `[${kind} ${rec.name} ${rec.mime} ${fmtBytes(rec.bytes)}] ${md} — stored as a media reference; ${how}. To pass it to another tool that wants the bytes, put b64(${uri}) in that tool's arguments.`;
}

