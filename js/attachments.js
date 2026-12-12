import { serverMode } from './server-api.js';
/* File attachments and microphone recording. */
import { capsOf, composerDraft, getPending, prov, refreshComposerSendState, setPending, settings } from './state.js';
import { fitImage } from './media.js';
import { nativeVideoEnabled } from './prompt-data.mjs';
import { $, dismiss, ext, notify, toast, uid } from './util.js';

let recorder = null;

/* pdf.js is lazy-loaded from the CDN like mermaid (canvas.js) — no build step, no npm. */
const PDFJS_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
let pdfjs = null;
async function getPdfjs() {
  if (!pdfjs) {
    pdfjs = await import(PDFJS_CDN);
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  }
  return pdfjs;
}

const MAX_FILE = 20 * 1024 * 1024;
const MAX_PDF_PAGES = 20;    // rasterize at most this many pages (token + quota sanity)
const PDF_PAGE_W = 1240;     // ~150 dpi at A4 width — plenty for a vision model
const MAX_TEXT_CHARS = 200_000;  // ~50k tokens of extracted text, hard cap

const TEXT_EXT = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'html', 'htm', 'js', 'mjs', 'cjs', 'ts', 'css', 'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'sh', 'bat', 'ps1', 'toml', 'ini', 'cfg', 'conf', 'log', 'sql', 'r', 'php', 'svg'];

/* Text-ish files are sent as plain text parts; PDFs are converted per settings.pdfRender. */
function classify(f) {
  const mime = f.type || '';
  const name = (f.name || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript'
    || mime === 'application/yaml' || TEXT_EXT.includes(ext(name))) return 'text';
  return 'file';
}

function readFile(f, as = 'dataUrl') {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error || new Error('read failed'));
    if (as === 'text') r.readAsText(f); else r.readAsDataURL(f);
  });
}

function pastedFileName(mime) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const sub = (mime || '').split('/')[1]?.split(/[;+]/)[0]?.toLowerCase();
  const extMap = { jpeg: 'jpg', svg: 'svg', quicktime: 'mov', 'x-msvideo': 'avi', mpeg: 'mp3', 'x-wav': 'wav', webm: 'webm' };
  const suffix = extMap[sub] || sub?.replace(/[^a-z0-9]/g, '') || 'bin';
  return `pasted-${stamp}.${suffix}`;
}

/* Clipboard images from screenshots and copied media often arrive as
   DataTransferItems rather than clipboardData.files. Convert both forms and
   embedded image data URLs into real File objects for the normal attachment
   pipeline. */
function clipboardFiles(data) {
  if (!data) return [];
  const out = [];
  const seen = new Set();
  const add = (file) => {
    if (!file) return;
    if (!file.name) {
      try { file = new File([file], pastedFileName(file.type), { type: file.type }); } catch { return; }
    }
    const key = `${file.name}:${file.size}:${file.type}`;
    if (!seen.has(key)) { seen.add(key); out.push(file); }
  };

  for (const file of data.files || []) add(file);
  for (const item of data.items || []) {
    if (item.kind !== 'file') continue;
    add(item.getAsFile?.());
  }

  const html = data.getData?.('text/html') || '';
  if (html && !out.length) {
    const match = html.match(/<img[^>]+src=["'](data:[^"' ]+)["']/i);
    if (match) {
      try {
        const dataUrl = match[1];
        const comma = dataUrl.indexOf(',');
        const meta = dataUrl.slice(0, comma);
        const base64 = dataUrl.slice(comma + 1);
        const mime = meta.match(/^data:([^;,]+)/)?.[1] || 'application/octet-stream';
        const bytes = atob(base64);
        const buffer = new Uint8Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
        add(new File([buffer], pastedFileName(mime), { type: mime }));
      } catch { /* malformed or unsupported clipboard HTML: keep normal text paste */ }
    }
  }
  return out;
}

/* Render one PDF page to a JPEG dataURL, width-capped. */
async function renderPage(page) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2, Math.max(0.5, PDF_PAGE_W / base.width));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.85);
}

/* ------------------------- video frames for the model -------------------------
   The original goes to the media store (the user plays it, tools get it via
   b64(…)). The frame-based fallback samples per settings.videoFps at
   attach time, the way PDF pages are rasterized here. Frames live on the
   pending attachment (f.frames / f.frameTimes) and ride the same message the
   video does. A video longer than settings.videoAskSeconds asks first — a
   few hundred image parts is a real bill for every replayed turn. */
const VIDEO_FRAME_EDGE = 768;    // per-frame longest edge; a strip of frames must stay cheap
const VIDEO_MAX_SECONDS = 600;   // the sampled timeline never exceeds the first 10 minutes

/* One seek → JPEG dataURL, downscaled for the vision encoder by fitImage. */
function grabFrame(video, t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v || null); } };
    video.onseeked = () => {
      try {
        const w = video.videoWidth, h = video.videoHeight;
        if (!w || !h) return finish(null);
        const canvas = document.createElement('canvas');
        const s = Math.min(1, VIDEO_FRAME_EDGE / Math.max(w, h));
        canvas.width = Math.max(1, Math.round(w * s));
        canvas.height = Math.max(1, Math.round(h * s));
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL('image/jpeg', 0.8));
      } catch { finish(null); }
    };
    video.onerror = () => finish(null);
    try { video.currentTime = t; } catch { finish(null); }
    setTimeout(() => finish(null), 8000); // a stuck seek must not hang the attach
  });
}

/* Grab `settings.videoFps` frames per second of video, up to the first 10
   minutes. The frame budget is shown and confirmed before the seek loop
   starts; anything that fails to load or seek comes back empty — the video
   still attaches, the model just gets no frames of it (and the description
   line still names it). */
async function videoFrames(f, fps, signal) {
  const url = URL.createObjectURL(f);
  const video = document.createElement('video');
  video.muted = true; video.preload = 'auto'; video.playsInline = true; video.src = url;
  try {
    await new Promise((res, rej) => {
      video.onloadedmetadata = () => res();
      video.onerror = () => rej(new Error('video metadata failed'));
      setTimeout(() => rej(new Error('video metadata timeout')), 8000);
    });
    const full = Number(video.duration) || 0;
    const dur = Math.min(full, VIDEO_MAX_SECONDS);
    if (!dur) return { frames: [], duration: 0 };
    const n = Math.floor(dur * fps);
    if (full > dur) {
      const extra = `Only the first ${dur}s are sampled.`;
      if (!confirm(`${f.name} runs ${Math.round(full)}s — at ${fps} frames/s that is ${n} frames, capped by the 10-minute sampling limit. ${extra} Sample?`)) return { frames: [], duration: Math.round(full) };
    } else if (!confirm(`${f.name} is ${Math.round(dur)}s long — ${n} frames at ${fps} frames/s will be sampled and sent as images (every replayed turn pays for them). Continue?`)) {
      return { frames: [], duration: Math.round(full) };
    }
    const times = Array.from({ length: n }, (_, i) => i / fps);
    const frames = [];
    for (const t of times) {
      signal?.throwIfAborted();
      const shot = await grabFrame(video, t);
      if (shot) frames.push({ t: Math.round(t * 10) / 10, dataUrl: await fitImage(shot, VIDEO_FRAME_EDGE, 0.8, true) });
    }
    return { frames, duration: Math.round(full) };
  } catch {
    signal?.throwIfAborted();
    return { frames: [], duration: 0 };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function sampledVideo(f, fps, signal) {
  const { frames, duration } = await videoFrames(f, fps, signal);
  return { ...(duration ? { duration } : {}), frames: frames.map((x) => x.dataUrl), frameTimes: frames.map((x) => x.t) };
}

export async function sampleDeferredVideoFrames(c, prefs, caps, signal, pendingSteering) {
  const fps = Math.max(0, Number(prefs.videoFps) || 0);
  if (nativeVideoEnabled(prefs, caps) || !caps.vision || !fps) return;
  const covered = c.summaryTo ? c.messages.findIndex((m) => m.id === c.summaryTo) : -1;
  const stripped = new Set(c.strippedSummary?.ids || []);
  const messages = c.messages.slice(covered + 1);
  if (pendingSteering) messages.push(pendingSteering);
  for (const message of messages) {
    if (message.contextStripped || stripped.has(message.id)) continue;
    const steeringFiles = (message.rounds || []).flatMap((round) => round.calls?.[0]?.steering?.files || []);
    for (const file of [...(message.files || []), ...steeringFiles]) {
      if (!file.framesDeferred || file.kind !== 'video' || !file.dataUrl?.startsWith('data:')) continue;
      signal.throwIfAborted();
      const blob = await (await fetch(file.dataUrl, { signal })).blob();
      Object.assign(file, await sampledVideo(new File([blob], file.name, { type: blob.type }), fps, signal));
      delete file.framesDeferred;
    }
  }
}

/* Convert a PDF File into attachments per settings.pdfRender.
   image → up to MAX_PDF_PAGES rasterized pages as image attachments
   text  → one attachment with the extracted text
   file  → the raw PDF as a single attachment (sent as an OpenAI-style file part) */
async function pdfToAttachments(f) {
  try {
    const lib = await getPdfjs();
    const bytes = new Uint8Array(await f.arrayBuffer());
    const doc = await lib.getDocument({ data: bytes }).promise;
    const mode = settings.pdfRender || 'image';

    if (mode === 'text') {
      let text = '';
      for (let n = 1; n <= doc.numPages && text.length < MAX_TEXT_CHARS; n++) {
        const tc = await (await doc.getPage(n)).getTextContent();
        text += tc.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join('') + '\n';
      }
      if (!text.trim()) return null; // a scanned/vectorless PDF has no text — fall back to raw file
      return [{ id: uid(), name: f.name, mime: 'text/plain', kind: 'text', format: 'txt', dataUrl: '', text: text.slice(0, MAX_TEXT_CHARS) }];
    }

    if (mode === 'image') {
      if (!capsOf(prov()).vision) toast("This model doesn't appear to support vision. The PDF pages may be rejected.", 'err');
      const pages = Math.min(doc.numPages, MAX_PDF_PAGES);
      const out = [];
      for (let n = 1; n <= pages; n++) {
        const dataUrl = await renderPage(await doc.getPage(n));
        out.push({ id: uid(), name: `${f.name} — page ${n}/${doc.numPages}`, mime: 'image/jpeg', kind: 'image', format: 'jpg', dataUrl });
      }
      if (doc.numPages > MAX_PDF_PAGES) notify(`${f.name}: only the first ${MAX_PDF_PAGES} of ${doc.numPages} pages were rendered.`, 'warn', { id: 'attach', title: 'PDF truncated' });
      return out;
    }
  } catch (err) {
    notify(`${f.name}: ${err.message || err} — attached as a raw file instead.`, 'err', { id: 'attach', title: 'Could not convert file' });
  }
  return null; // 'file' mode or conversion failure → raw attachment
}

async function addFiles(fileList) {
  const draft = composerDraft();
  const provider = prov();
  for (const f of fileList) {
    if (f.size > MAX_FILE) { notify(`${f.name} is over 20 MB — not attached.`, 'err', { id: 'attach', title: 'File too large' }); continue; }
    const kind = classify(f);
    if (kind === 'image' && !capsOf(provider).vision) toast("This model doesn't appear to support vision. The image may be rejected.", 'err');

    if (kind === 'pdf') {
      const conv = await pdfToAttachments(f).catch(() => null);
      if (conv) { draft.files.push(...conv); renderAttachments(); continue; }
      // 'file' mode (or conversion failed): raw PDF, sent as an OpenAI-style file part
      const dataUrl = await readFile(f);
      draft.files.push({ id: uid(), name: f.name, mime: 'application/pdf', kind: 'pdf', format: 'pdf', dataUrl });
      renderAttachments();
      continue;
    }

    if (kind === 'text') {
      const text = String(await readFile(f, 'text')).slice(0, MAX_TEXT_CHARS);
      draft.files.push({ id: uid(), name: f.name, mime: f.type || 'text/plain', kind: 'text', format: ext(f.name), dataUrl: '', text });
      renderAttachments();
      continue;
    }

    // images are downscaled for the model here (see fitImage in media.js): every
    // send, replay and saved copy of the chat then rides on the small bytes.
    // "Keep original size" turns that off — those bytes reach the store intact.
    if (kind === 'image') {
      let dataUrl = await readFile(f);
      let mime = f.type || 'application/octet-stream';
      let format = ext(f.name);
      if (!serverMode() && settings.imageStore !== 'original') {
        const fitted = await fitImage(dataUrl, Number(settings.imageMaxEdge) || undefined);
        if (fitted !== dataUrl) { dataUrl = fitted; mime = 'image/jpeg'; format = 'jpg'; }
      }
      draft.files.push({ id: uid(), name: f.name, mime, kind, format, dataUrl });
      renderAttachments();
      continue;
    }

    // Keep the original for playback and native input.
    if (kind === 'video') {
      const fps = Math.max(0, Number(settings.videoFps) || 0);
      const caps = capsOf(provider);
      const native = nativeVideoEnabled(settings, caps);
      if (!native && !caps.vision) toast('This model needs Vision to see the video frames.', 'err');
      else if (!native && !fps) toast('Enable video frame sampling in Settings to let the model see the video.', 'err');
      const sampled = native ? { framesDeferred: true } : fps ? await sampledVideo(f, fps) : {};
      const dataUrl = await readFile(f);
      draft.files.push({ id: uid(), name: f.name, mime: f.type || 'application/octet-stream', kind, format: ext(f.name), dataUrl, ...sampled });
      renderAttachments();
      continue;
    }

    const dataUrl = await readFile(f);
    draft.files.push({ id: uid(), name: f.name, mime: f.type || 'application/octet-stream', kind, format: ext(f.name), dataUrl });
    renderAttachments();
  }
}

const CHIP_ICON = { audio: 'ri-mic-line', video: 'ri-video-line', pdf: 'ri-file-pdf-2-line', text: 'ri-file-text-line', file: 'ri-attachment-2' };

function renderAttachments() {
  const box = $('attachments');
  box.innerHTML = '';
  for (const f of getPending()) {
    const el = document.createElement('div');
    el.className = 'att';
    if (f.kind === 'image') {
      el.innerHTML = `<img alt="">`;
      el.querySelector('img').src = f.dataUrl;
    } else {
      const i = document.createElement('i');
      i.className = CHIP_ICON[f.kind] || CHIP_ICON.file;
      const s = document.createElement('span');
      s.textContent = f.name;
      el.append(i, s);
    }
    const x = document.createElement('button');
    x.className = 'x'; x.textContent = '✕';
    x.onclick = () => { setPending(getPending().filter((p) => p.id !== f.id)); renderAttachments(); };
    el.appendChild(x);
    box.appendChild(el);
  }
  refreshComposerSendState();
}

/* -------------------------------- recorder -------------------------------- */
async function toggleRecord() {
  if (recorder) { recorder.stop(); return; }
  if (!navigator.mediaDevices?.getUserMedia) { notify('Microphone capture is unavailable here — use a secure (https/localhost) origin.', 'err', { id: 'mic', title: 'Microphone unavailable' }); return; }
  const btn = $('btnAudio');
  const draft = composerDraft();
  // the browser's permission prompt can sit unanswered indefinitely — say so
  const asking = notify('Waiting for the browser to allow microphone access.', 'wait', { id: 'mic', title: 'Permission needed' });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    dismiss('mic');
    const mr = new MediaRecorder(stream);
    const chunks = [];
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      btn.classList.remove('rec'); btn.title = 'Record audio';
      btn.innerHTML = '<i class="ri-mic-line"></i>';
      recorder = null;
      const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
      const name = `voice-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.${(mr.mimeType || '').split('/')[1]?.split(';')[0] || 'webm'}`;
      const dataUrl = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
      draft.files.push({ id: uid(), name, mime: blob.type, kind: 'audio', format: name.split('.').pop(), dataUrl });
      renderAttachments();
      toast('Recording attached.');
    };
    mr.start();
    recorder = mr;
    btn.classList.add('rec'); btn.title = 'Stop recording';
    btn.innerHTML = '<i class="ri-stop-circle-line"></i>';
    toast('Recording… press the button again to stop.');
  } catch (err) {
    notify('Microphone error: ' + err.message, 'err', { id: 'mic', title: 'Microphone failed' });
  }
}

export { addFiles, clipboardFiles, recorder, renderAttachments, toggleRecord };
