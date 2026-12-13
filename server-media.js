const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { fail, validId } = require('./server-workspace');

const MAX_BYTES = 48 * 1024 * 1024;
const PREVIEW_EDGE = 640;
const MODEL_EDGE = 1568;
const dataUrl = (mime, bytes) => 'data:' + mime + ';base64,' + bytes.toString('base64');
const kindOf = (mime) => mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio'
  : mime.startsWith('video/') ? 'video' : mime === 'application/pdf' ? 'pdf' : 'file';

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['png', 'image/png'];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['jpeg', 'image/jpeg'];
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return ['gif', 'image/gif'];
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['webp', 'image/webp'];
  if (bytes.toString('ascii', 0, 2) === 'BM') return ['bmp', 'image/bmp'];
  return null;
}

let pending = Promise.resolve();
function resize(bytes, format, edge) {
  const work = pending.then(() => new Promise((resolve) => {
    const input = format === 'gif' ? 'gif' : format + '_pipe';
    const child = spawn(process.env.AIUI_FFMPEG || 'ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-max_alloc', '268435456', '-max_pixels', '64000000', '-protocol_whitelist', 'pipe', '-threads', '1',
      '-f', input, '-i', 'pipe:0', '-frames:v', '1', '-filter_threads', '1', '-vf',
      "scale=w='min(" + edge + ",iw)':h='min(" + edge + ",ih)':force_original_aspect_ratio=decrease",
      '-c:v', 'libwebp', '-quality', '78', '-f', 'webp', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => child.kill(), 12000);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && size ? Buffer.concat(chunks) : null);
    });
    child.stdin.end(bytes);
  }));
  pending = work.catch(() => {});
  return work;
}

function createMedia(dataDir, store) {
  const root = path.join(dataDir, 'workspace', 'blobs');
  const blob = (id, suffix) => {
    if (!validId(id)) throw fail(400, 'Invalid media id');
    return path.join(root, id + '.' + suffix);
  };

  async function put(item) {
    if (!item || typeof item !== 'object') return null;
    const match = /^data:([^;,]+);base64,([a-z\d+/=\r\n]+)$/i.exec(item.dataUrl || '');
    if (!match) return null;
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > MAX_BYTES) return null;
    const format = imageFormat(bytes);
    const mime = format?.[1] || match[1].toLowerCase();
    if (!/^[a-z\d.+-]+\/[a-z\d.+-]+$/.test(mime)) return null;
    const id = validId(item.id) ? item.id : createHash('sha256').update(mime).update(bytes).digest('hex').slice(0, 40);
    const chatId = validId(item.chatId) ? item.chatId : '';
    const old = store.get('media', id);
    if (old) {
      if (!old.owners.includes(chatId)) {
        old.owners.push(chatId);
        store.put('media', id, old);
      }
      return old;
    }
    const preview = format ? await resize(bytes, format[0], PREVIEW_EDGE) : null;
    const configuredEdge = Number(store.get('config', 'settings')?.imageMaxEdge) || MODEL_EDGE;
    const modelEdge = Math.max(256, Math.min(Math.round(configuredEdge), 4096));
    const model = preview && modelEdge !== PREVIEW_EDGE ? await resize(bytes, format[0], modelEdge) || preview : preview;
    const createdWhileResizing = store.get('media', id);
    if (createdWhileResizing) {
      if (!createdWhileResizing.owners.includes(chatId)) {
        createdWhileResizing.owners.push(chatId);
        store.put('media', id, createdWhileResizing);
      }
      return createdWhileResizing;
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(blob(id, 'original'), bytes, { mode: 0o600 });
    if (preview) fs.writeFileSync(blob(id, 'preview'), preview, { mode: 0o600 });
    if (model) fs.writeFileSync(blob(id, 'model'), model, { mode: 0o600 });
    return store.put('media', id, {
      id, mime, kind: kindOf(mime), name: String(item.name || kindOf(mime)).slice(0, 200),
      bytes: bytes.length, preview: !!preview, model: !!model, owners: [chatId],
      chatId, src: String(item.src || '').slice(0, 200), ts: Date.now(),
    });
  }

  function asData(id, variant = 'original') {
    const meta = store.get('media', id);
    if (!meta || (variant !== 'original' && !meta[variant])) return null;
    return dataUrl(variant === 'original' ? meta.mime : 'image/webp', fs.readFileSync(blob(id, variant)));
  }

  function serve(req, res, id, variant) {
    const meta = store.get('media', id);
    if (!meta || (variant !== 'original' && !meta[variant])) throw fail(404, 'Media unavailable');
    const mime = variant === 'original' ? meta.mime : 'image/webp';
    const safe = /^(?:image\/(?:png|jpeg|gif|webp|bmp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/.test(mime);
    const file = blob(id, variant);
    const length = fs.statSync(file).size;
    const headers = {
      'content-type': safe ? mime : 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': variant === 'original' ? 'private, no-store' : 'private, max-age=300',
      'accept-ranges': 'bytes',
    };
    if (!safe) headers['content-disposition'] = 'attachment';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0;
    let end = length - 1;
    if (range) {
      start = range[1] ? Number(range[1]) : Math.max(0, length - Number(range[2]));
      if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
      if (start > end || start >= length) {
        res.writeHead(416, { 'content-range': 'bytes */' + length });
        return res.end();
      }
      headers['content-range'] = 'bytes ' + start + '-' + end + '/' + length;
    }
    headers['content-length'] = end - start + 1;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file, { start, end });
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function drop(id) {
    store.delete('media', id);
    for (const variant of ['original', 'preview', 'model']) fs.rmSync(blob(id, variant), { force: true });
  }

  function dropChat(chatId) {
    for (const id of store.ids('media')) {
      const meta = store.get('media', id);
      if (!meta.owners.includes(chatId)) continue;
      meta.owners = meta.owners.filter((owner) => owner !== chatId);
      if (meta.owners.length) store.put('media', id, meta);
      else drop(id);
    }
  }

  async function toolResult(result, session, name) {
    if (!Array.isArray(result?.content)) return result;
    const content = [];
    for (const part of result.content) {
      const resource = part?.resource;
      const raw = resource?.blob ?? part?.data;
      const mime = resource?.mimeType || part?.mimeType || ({ image: 'image/png', audio: 'audio/wav', video: 'video/mp4' })[part?.type];
      if (!raw || !mime || !/^(image|audio|video|resource)$/.test(part.type)) {
        content.push(part);
        continue;
      }
      const record = await put({
        dataUrl: String(raw).startsWith('data:') ? raw : 'data:' + mime + ';base64,' + raw,
        name: (part.name || resource?.uri || part.type).split('/').pop(),
        chatId: session, src: name,
      });
      content.push(record ? { type: part.type, mimeType: record.mime, media: record }
        : { type: 'text', text: '[' + part.type + ' could not be stored]' });
    }
    return { ...result, content };
  }

  function expandArgs(value, allowed) {
    if (typeof value === 'string') return value.replace(/\bb64\(\s*aiui-media:\/\/([\w-]+)\s*\)/gi, (all, id) => {
      if (allowed && !allowed.has(id)) throw fail(403, 'Media unavailable to this agent');
      return asData(id)?.split(',')[1] || all;
    });
    if (Array.isArray(value)) return value.map(v => expandArgs(v, allowed));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandArgs(v, allowed)]));
    return value;
  }

  return { put, asData, serve, drop, dropChat, toolResult, expandArgs };
}

module.exports = { createMedia };
