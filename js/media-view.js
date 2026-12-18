/* MEDIA AND THE MODEL / MEDIA AND THE SCREEN — the two sides that touch bytes
   only through the store (media-store.js).

   To the model, a stored part is one line of text: an `aiui-media://` link it
   can quote back, hand to a tool via `b64(…)`, or render inline for the user.
   To the user, the same part is a clickable link or a filled-in image, and a
   canvas document gets the bytes inlined as data URLs because a sandboxed
   frame can read nothing else. */

import { openLightbox, toast, esc } from './util.js';
import { MEDIA_SCHEME, kindOf, fmtBytes, mediaGet, mediaInfo, blobFromDataUrl, mediaUrl } from './media-store.js';
import { serverMode } from './server-api.js';

export { MEDIA_SCHEME, kindOf, fmtBytes, mediaGet, mediaUrl, blobFromDataUrl };

/* ------------------------ the reference the model reads ------------------------ */

/* One line per part, in the text the model reads. A bare URL is noise the model
   restates as plain text, so the line carries the exact markdown to copy: a
   picture, a sound or a film is displayed right in the answer (the
   markdown-image spelling; md()/media.js turn it into the matching player),
   pdf/file — nothing to play — open in the viewer when the user clicks. */
export { mediaLine } from './media-descriptor.mjs';

/* The counterpart of that guidance: `b64(aiui-media://id)` written anywhere in a
   string tool argument stands for the stored bytes. A screenshot is hundreds of
   kilobytes, far past what the model can retype into a parameter, so it quotes
   the link it was given and this expands it before the call goes out — the whole
   value or inside a larger one, at any depth of the arguments. A reference whose
   bytes are gone is left as written: the tool's own error is what tells the
   model those bytes cannot be had. */
const B64_CALL = /\bb64\(\s*(aiui-media:\/\/[\w-]+)\s*\)/gi;

export async function resolveB64(value) {
  const src = String(value || '');
  if (!/b64\(/i.test(src) || !src.includes(MEDIA_SCHEME)) return src;
  const b64 = new Map();
  for (const m of src.matchAll(B64_CALL)) {
    if (!b64.has(m[1])) {
      const rec = await mediaGet(m[1].slice(MEDIA_SCHEME.length)).catch(() => null);
      const data = String(rec?.dataUrl || '');
      b64.set(m[1], data.includes(',') ? data.slice(data.indexOf(',') + 1) : data || null);
    }
  }
  return src.replace(B64_CALL, (all, uri) => b64.get(uri) || all);
}

/* Every string in the arguments — the shorthand is legal wherever a string
   parameter is, including inside arrays and nested objects. */
export async function resolveB64Args(value) {
  if (typeof value === 'string') return resolveB64(value);
  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveB64Args(v)));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await resolveB64Args(v);
    return out;
  }
  return value;
}

/* --------------------- handing a link to the user --------------------- */

export const KIND_ICON = { image: 'ri-image-line', audio: 'ri-volume-up-line', video: 'ri-vidicon-line', pdf: 'ri-file-pdf-2-line', file: 'ri-file-3-line' };
export const mediaIcon = (kind) => KIND_ICON[kind] || KIND_ICON.file;

/* Links and images come out of the model's own answer, so resolution cannot
   belong to the view that painted it — it is wired once, on load, like the copy
   buttons. */
let wired = false;
export function mediaLinks() {
  if (wired) return;
  wired = true;
  /* The ‹ › buttons walk the turn that owns the clicked reference: every
     data-media of the same message or tool card, in document order. */
  const siblings = (el) => {
    const ids = [...(el.closest('.msg, .tool-item')?.querySelectorAll('[data-media]') || [])]
      .map((n) => n.dataset.media).filter((v, i, arr) => v && arr.indexOf(v) === i);
    return ids.length > 1 ? ids : null;
  };
  document.addEventListener('click', (ev) => {
    const img = ev.target?.closest?.('img[data-media]');
    if (img) { mediaOpen(img.dataset.media, siblings(img)); return; }
    const a = ev.target?.closest?.('a[data-media]');
    if (!a) return;
    ev.preventDefault();
    mediaOpen(a.dataset.media, siblings(a));
  });
  /* Media the model quoted back as the markdown-image spelling lands as an
     empty .md-media placeholder (md() cannot know the kind from the text alone):
     the record decides what appears — a picture, an <audio>/<video> player, or
     a chip saying the bytes are gone. A bare <img data-media> (older chats, a
     document's own markup) keeps its old behavior: filled in place, or the same
     chip. Watched as a whole, because an answer repaints as it streams. */
  const fill = (root) => {
    const els = root.querySelectorAll ? [...root.querySelectorAll('span.md-media:not([data-filled]), img[data-media]:not([data-filled])')] : [];
    if (root.matches?.('span.md-media:not([data-filled]), img[data-media]:not([data-filled])')) els.push(root);
    for (const el of els) {
      el.dataset.filled = '1';
      const gone = (label) => {
        const pill = document.createElement('span');
        pill.className = 'file-chip gone';
        pill.title = 'Re-run the tool to get it back.';
        const icon = document.createElement('i');
        icon.className = 'ri-cloud-off-line';
        const unavailable = serverMode() ? 'no longer stored on the server' : 'no longer stored in this browser';
        pill.append(icon, ` ${label || 'image'} — ${unavailable}`);
        el.replaceWith(pill);
      };
      const tag = el.tagName.toLowerCase();
      if (tag !== 'span' || !el.classList.contains('md-media')) {
        mediaUrl(el.dataset.media, { preview: serverMode() }).then((url) => {
          if (url) { el.src = url; return; }
          gone(el.alt || 'image');
        }).catch(() => gone(el.alt || 'image'));
        continue;
      }
      const alt = el.dataset.alt || '';
      mediaInfo(el.dataset.media).catch(() => null).then((rec) => {
        if (!rec) return gone(alt);
        const kind = kindOf(rec.mime, rec.name);
        if (kind === 'audio' || kind === 'video') {
          // a blob, not the stored data URL: browsers refuse a data: URL this
          // big as a media source (mediaUrl caches one object URL per id)
          mediaUrl(el.dataset.media, { info: rec }).then((url) => {
            if (!url) return gone(alt);
            const player = document.createElement(kind);
            player.className = 'md-media-player ' + kind;
            player.dataset.media = el.dataset.media;
            player.controls = true;
            player.preload = 'metadata';
            if (kind === 'video') player.playsInline = true;
            player.src = url;
            el.replaceWith(player);
          });
          return;
        }
        if (kind !== 'image' || (serverMode() && !rec.preview)) {
          const link = document.createElement('a');
          link.className = 'file-chip';
          link.href = '#';
          link.dataset.media = rec.id;
          link.textContent = alt || rec.name;
          el.replaceWith(link);
          return;
        }
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.className = 'md-img';
        img.alt = alt || rec.name || 'stored image';
        img.title = 'Click to enlarge';
        img.dataset.media = el.dataset.media;
        img.dataset.filled = '1';
        el.replaceWith(img);
        mediaUrl(el.dataset.media, { preview: serverMode(), info: rec }).then((url) => { if (url) img.src = url; else img.remove(); });
      });
    }
  };
  fill(document);
  const watch = () => new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) fill(n);
  }).observe(document.body, { childList: true, subtree: true });
  if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });
}

/* Opens one stored record full size. `ids` are the sibling records of the same
   turn (the whole .pics row a clicked chip belongs to, every record of a tool
   card, one message's markdown images), so the lightbox's ‹ › buttons can walk
   the turn: each id becomes a lazy resolver, and one the store has dropped —
   or a file we can only save — resolves to null and is stepped past. */
const saveFile = (rec) => {
  // nothing in the app can show a mystery file; saving it is the useful thing
  const a = document.createElement('a');
  a.href = rec.dataUrl;
  a.download = rec.name || `media-${rec.id}`;
  a.click();
};
const mediaItem = async (id) => {
  if (serverMode()) {
    const rec = await mediaInfo(id).catch(() => null);
    if (!rec || rec.kind === 'file') return null;
    return { src: await mediaUrl(id, { info: rec }), name: rec.name, kind: rec.kind };
  }
  const rec = await mediaGet(id).catch(() => null);
  if (!rec?.dataUrl || rec.kind === 'file') return null;
  return rec.kind === 'image'
    ? { src: rec.dataUrl, name: rec.name, kind: 'image' }
    : { src: (await mediaUrl(id).catch(() => null)) || rec.dataUrl, name: rec.name, kind: rec.kind };
};
export async function mediaOpen(id, ids = null) {
  const rec = await mediaInfo(id).catch(() => null);
  if (!rec) { toast('That media is no longer stored in this browser.'); return; }
  if (rec.kind === 'file') {
    const src = await mediaUrl(id, { info: rec });
    if (src) saveFile({ ...rec, dataUrl: src });
    return;
  }
  if (serverMode() && rec.mime === 'image/svg+xml') {
    const full = await mediaGet(id).catch(() => null);
    if (full) openLightbox({ src: full.dataUrl, name: full.name, kind: 'image' });
    return;
  }
  const item = await mediaItem(id);
  if (!item) { toast('That media is no longer stored in this browser.'); return; }
  const list = (ids?.length ?? 0) > 1 ? ids.map((mid) => () => mediaItem(mid)) : null;
  openLightbox(item, list, list ? Math.max(0, ids.indexOf(id)) : 0);
}

/* --------------------- media inside a rendered document ---------------------
   The thread resolves a reference into a blob: URL from this page (mediaUrl),
   but a canvas document runs in a sandboxed, opaque-origin frame: it cannot see
   those URLs, cannot read this page's storage, and its CSP refuses
   aiui-media:// — so a document that pointed at a stored picture showed a broken
   image. The one form an opaque frame can always load is a data: URL, so the
   stored bytes are inlined at paint time (see canvas.js / mcp.js).

   A reference is not always a plain src: a document may keep its stored copy in
   data-fallback, or reach for it from an inline handler or script when the
   network source fails (`onerror="this.src='aiui-media://…'"`). Every string
   context is a separate spelling and the CSP refuses all of them, so all of
   them are inlined. Prose that merely mentions a reference is left alone — it is
   not inside an attribute or a script. */
const MEDIA_ATTR = /(\s[\w:-]+\s*=\s*)(["'])(aiui-media:\/\/([\w-]+))\2/gi;
const MEDIA_CSS_URL = /url\(\s*(["']?)(aiui-media:\/\/([\w-]+))\1\s*\)/gi;
const MEDIA_HANDLER = /(\son\w+\s*=\s*)(["'])([\s\S]*?)\2/gi;
const MEDIA_SCRIPT = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi;
const MEDIA_VALUE = /aiui-media:\/\/([\w-]+)/g;
const MEDIA_IMG_TAG = /<img\b[^>]*>/gi;
const MEDIA_MD_SPAN = /<span\b[^>]*\bclass="md-media"[^>]*>/gi;
const MEDIA_DATA_ATTR = /\sdata-media="([\w-]+)"/i;

/* A reference whose bytes are still stored becomes the bytes; one that is gone
   is left as it was, so the tag pass below can explain it. */
const inlineRefs = (text, found) => text.replace(MEDIA_VALUE, (all, id) => found.get(id)?.dataUrl || all);

/* A record the pruner has taken: the frame would only show a broken player, so
   say what happened, the way the thread's card does. */
const mediaGoneChip = (tag, altOverride) => {
  const alt = (altOverride ?? /\s(?:data-alt|alt)="([^"]*)"/i.exec(tag)?.[1] ?? 'image').replace(/</g, '&lt;');
  return `<span class="aiui-media-gone" style="display:inline-block;padding:2px 10px;border:1px solid #ccc;border-radius:999px;font-size:12px;color:#666">${alt} — no longer stored in this browser</span>`;
};

export async function resolveMediaRefs(markup) {
  const src = String(markup || '');
  if (!src.includes(MEDIA_SCHEME) && !src.includes('data-media=')) return src;
  const ids = new Set();
  for (const m of src.matchAll(/aiui-media:\/\/([\w-]+)/g)) ids.add(m[1]);
  for (const m of src.matchAll(/\sdata-media="([\w-]+)"/g)) ids.add(m[1]);
  const found = new Map();
  await Promise.all([...ids].map(async (id) => {
    const meta = await mediaInfo(id).catch(() => null);
    if (!meta) return;
    const rec = serverMode() ? await mediaGet(id, { preview: meta.kind === 'image' }).catch(() => null) : meta;
    if (rec?.dataUrl) found.set(id, rec);
  }));
  const bytes = (id) => found.get(id)?.dataUrl;
  const out = src
    .replace(MEDIA_ATTR, (all, lead, quote, uri, id) => found.has(id) ? lead + quote + bytes(id) + quote : all)
    .replace(MEDIA_CSS_URL, (all, quote, uri, id) => found.has(id) ? `url(${bytes(id)})` : all)
    .replace(MEDIA_HANDLER, (all, lead, quote, body) => lead + quote + inlineRefs(body, found) + quote)
    .replace(MEDIA_SCRIPT, (all, open, body, close) => open + inlineRefs(body, found) + close);
  /* The markdown-image spelling the model quotes (`![alt](aiui-media://id)`)
     comes out of md() as an empty span: the kind lives in the store, which only
     this page can read — the thread fills the span from there, but nothing in a
     frame can. So a document gets it materialized here, bytes inline, one tag
     per kind (md() runs before this pass, so the span exists by now). */
  return out.replace(MEDIA_MD_SPAN, (tag) => {
    const m = MEDIA_DATA_ATTR.exec(tag);
    if (!m) return tag;
    const rec = found.get(m[1]);
    const alt = /\sdata-alt="([^"]*)"/i.exec(tag)?.[1] || '';
    if (!rec) return mediaGoneChip(tag, alt);
    const kind = kindOf(rec.mime, rec.name);
    if (kind === 'image') return `<img class="md-img" src="${rec.dataUrl}" data-media="${m[1]}" alt="${alt || esc(rec.name || 'stored image')}" title="Click to enlarge">`;
    if (kind === 'audio' || kind === 'video') return `<${kind} controls playsinline class="md-media-player ${kind}" src="${rec.dataUrl}" data-media="${m[1]}"${alt ? ` title="${alt}"` : ''}></${kind}>`;
    return `<a class="file-chip" href="${rec.dataUrl}" download="${esc(rec.name || 'media')}"><i class="${mediaIcon(kind)}"></i> ${esc(rec.name || kind)}</a>`;
  }).replace(MEDIA_IMG_TAG, (tag) => {
    const srcAttr = /\ssrc\s*=\s*["']([^"']*)["']/i.exec(tag);
    if (srcAttr) {
      const gone = /^aiui-media:\/\/([\w-]+)$/i.exec(srcAttr[1]);
      return gone && !found.has(gone[1]) ? mediaGoneChip(tag) : tag;
    }
    const m = MEDIA_DATA_ATTR.exec(tag);
    if (!m) return tag;
    if (found.has(m[1])) return tag.replace(/^<img\b/i, `<img src="${bytes(m[1])}"`);
    return mediaGoneChip(tag);
  });
}
