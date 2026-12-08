/* PERSISTED MEDIA — the store: what the browser keeps, and how it is read back.

   A tool result or upload carries bytes; the chat keeps only a metadata
   reference ({id, kind, mime, name, bytes}) plus one line of text pointing at
   an `aiui-media://<id>` link (the wording lives in media-view.js). Paint time
   pulls the bytes back out of here (render.js), and the model can quote the
   link — it keeps working after a reload, because the bytes are stored outside
   the chat.

   "Save it in localStorage" is the fallback below, not the primary store, and
   the reason is size. The chats themselves had to move to IndexedDB because
   localStorage gives about 5 MB per origin (see the comment in state.js), and
   base64 is a third bigger than the file, so two or three screenshots exceed
   that budget on their own. IndexedDB therefore holds the bytes, in its *own*
   database: a blocked or version-mismatched open must never take the chat
   history down with it.

   The store stays small by itself: a part is fingerprinted by content, so a
   canvas that gets rendered thirty times is stored once, and once a chat's
   caps are reached, its oldest parts go first. A pruned part leaves its
   reference in the chat and its card says so, rather than failing.

   WHAT IS *NOT* STORED — the whole list, because "it's in the browser" is only
   true when one of these did not happen:
     · the part is empty (a data URL under 32 characters — nothing there);
     · the part is bigger than MEDIA_LIMITS.maxPart (48 MB), or bigger than
       maxFile (2 MB) for an unknown file type, which was only ever going to be
       a download;
     · the browser refuses the write. No IndexedDB (some private windows) means
       the localStorage fallback, which shares about 5 MB with the chats and is
       itself capped at MEDIA_LIMITS.local (3 MB); a full quota there, and the
       part is not stored at all;
     · the caps force an eviction later: per chat, MAX_KEEP records and
       MAX_TOTAL bytes — one chat filling its share never costs another chat
       its media. The newest KEEP_NEW of that chat are exempt, and in dynamic
       mode images shrink before anything is evicted (makeRoom) — but a part
       that cannot shrink and no longer fits is deleted, and its reference
       stays in the chat.
   A refused part is still described to the model as text, so the call never
   fails over it. */

import { uid } from './util.js';
import { fitImage, shrinkTo, toDataUrl, dataBytes, mimeOfUrl, VISION_MAX_EDGE } from './media-image.js';

/* -------------------------------- policy -------------------------------- */
import { api, serverMode } from './server-api.js';

const MAX_PART = 48 * 1024 * 1024;   // one part as stored; larger is described, not kept…
const MAX_FILE = 2 * 1024 * 1024;    // …unless it was only ever going to be a download anyway
const MAX_KEEP = 600;               // stored parts per chat, that chat's oldest first out…
const MAX_TOTAL = 2000 * 1024 * 1024;// …and no more than this much of them, per chat
const MAX_LOCAL = 3 * 1024 * 1024;   // the localStorage fallback shares its quota with the chats
const HOT = 24;                      // records held in memory: answers repaint as they stream
const HOT_BYTES = 96 * 1024 * 1024;  // …and no more than this much of them (a few big screenshots fit)
const VISION_INLINE = 20 * 1024 * 1024; // images at most this big still ride along as image parts
const KEEP_NEW = 10;                  // never prune what the model has most recently been shown

const DB_NAME = 'aiui-media';
/* Metadata and bytes are stored apart so housekeeping, which walks every record,
   never has to read megabytes of base64 to learn how big a record is. */
const META = 'mediaMeta';
const BLOB = 'mediaBlob';
/* The fallback keeps its index (metadata only, cheap to read) apart from the
   records, which are one key each because quota can only be discovered by
   writing. */
const LS_PREFIX = 'aiui-media-';
const LS_INDEX = 'aiui-media-index';

/* The link is a scheme of its own rather than an http URL: nothing outside the
   app can serve it, so a quoted link can only ever resolve to media this
   browser was itself given. */
import { MEDIA_SCHEME, kindOf, fmtBytes } from './media-descriptor.mjs';
export { MEDIA_SCHEME, kindOf, fmtBytes };

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm', 'audio/flac': 'flac',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'application/pdf': 'pdf', 'application/json': 'json', 'text/csv': 'csv', 'text/plain': 'txt', 'text/html': 'html', 'application/zip': 'zip',
};

const extOf = (mime, kind) => (EXT_BY_MIME[String(mime).toLowerCase()] || (String(mime).split('/')[1] || kind || 'bin').replace(/[^a-z0-9].*$/i, '') || 'bin').slice(0, 4);
const firstName = (u) => String(u || '').split(/[?#]/)[0].split(/[\\/]/).pop() || '';

/* Which chats own a record — space-separated ids on `chatId`, since the content
   dedupe lets one copy serve several chats. A record with no owner counts as
   its own (empty) chat, so the caps hold for whatever put it there too. */
const ownersOf = (r) => String(r.chatId || '').split(' ').filter(Boolean);
const ownedBy = (r, chatId) => (chatId ? ownersOf(r).includes(chatId) : !ownersOf(r).length);

/* A content fingerprint, not a hash meant to be trusted: the length, plus a
   32-bit roll over a bounded sample of the payload. Its one job is noticing
   that the same picture came back again — a miss just costs a second copy. */
function fingerprint(s) {
  let h = 2166136261;
  const step = Math.max(1, Math.floor(s.length / 20000));
  for (let i = 0; i < s.length; i += step) h = ((h ^ s.charCodeAt(i)) * 16777619) >>> 0;
  return `${s.length.toString(36)}:${h.toString(36)}`;
}

/* --------------------------- normalising a part ---------------------------
   Accepts what a tool result carries — a typed part with base64 `data`
   ({type:'image'|'audio'|'video', data, mimeType}), an embedded resource
   ({type:'resource', resource:{uri, mimeType, blob}}) — and what the app hands
   itself, which already has the bytes as a data URL (the canvas screenshot).
   Anything else gives null, and the caller keeps the descriptive text instead:
   that is still a description of what was dropped, where failing the call would
   tell the model nothing at all. */
function normalize(item) {
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || item.kind || '').toLowerCase();
  const mimeOf = (fallback) => String(item.mimeType || item.mime || fallback);
  const dataOf = () => item.data ?? item.dataUrl ?? item.blob ?? '';
  if (type === 'image' || type === 'audio' || type === 'video') {
    const mime = mimeOf(type + '/*');
    // The declared type is only the fallback: some servers hand video/audio
    // bytes over as `type: 'image'`, and trusting it stores a movie as a
    // picture — the card then paints an <img> of undecodable bytes instead of
    // a player. What the mime says wins.
    const kind = /^(image|audio|video)\//i.test(mime) ? kindOf(mime, item.name || '') : type;
    return { kind, mime, name: item.name || `tool-${kind}.${extOf(mime, kind)}`, data: dataOf() };
  }
  const res = type === 'resource' ? item.resource : null;
  if (res && res.blob) {
    const mime = String(res.mimeType || 'application/octet-stream');
    const name = firstName(res.uri || res.name) || `resource.${extOf(mime, 'file')}`;
    return { kind: kindOf(mime, name), mime, name, data: res.blob };
  }
  // an internal caller that already knows what it has
  if (item.kind && dataOf()) {
    const mime = mimeOf('application/octet-stream');
    const kind = kindOf(mime, item.name || '');
    return { kind, mime, name: item.name || `tool-${kind}.${extOf(mime, kind)}`, data: dataOf() };
  }
  return null;
}

/* HOW A PART IS SIZED BEFORE IT IS STORED — settings.imageStore, handed in by
   the caller through ctx (this module never reads the settings, so state.js can
   import it without a cycle):

     original  keep the bytes exactly as they arrived
     fit       shrink every image to imageMaxEdge on the way in
     dynamic   store the original, and only once the store reaches its byte cap
               shrink the older images — the newest MEDIA_LIMITS.keepNew stay
               sharp — each to the smallest size that covers the overage; if
               that is still not enough, the arriving image shrinks as well

   All three end the same way: either the part is stored, or it is one of the
   two size caps in MEDIA_LIMITS, which is the only reason a part that decoded
   is ever refused outright. */
const STORE_MODES = ['original', 'fit', 'dynamic'];
const storeMode = (ctx) => (STORE_MODES.includes(ctx?.store) ? ctx.store : 'dynamic');
const storeEdge = (ctx) => (Number(ctx?.maxEdge) > 0 ? Number(ctx.maxEdge) : MEDIA_LIMITS.edge);

/* The caps above in one object the UI can read and a test can lower — watching
   the store fill would otherwise mean writing two gigabytes through it. Every
   check below goes through this object, so an override holds everywhere. */
export const MEDIA_LIMITS = {
  maxPart: MAX_PART, maxFile: MAX_FILE, keep: MAX_KEEP, total: MAX_TOTAL,
  local: MAX_LOCAL, keepNew: KEEP_NEW, edge: VISION_MAX_EDGE,
};

/* Store the media parts of one tool result. The returned array matches the
   input position-for-position, with null where nothing could be stored, so the
   caller can put each reference where its part was in the result. */
export function mediaPutAll(items, ctx = {}) {
  return Promise.all((items || []).map((item) => mediaPut(item, ctx).catch(() => null)));
}

/* Stores one part, resolves to its record, or null if it was not media, was
   empty, was too big for the caps in MEDIA_LIMITS, or the browser will not hold
   it. Never throws: a tool result that cannot be persisted must still reach the
   model as text. */
export async function mediaPut(item, ctx = {}) {
  const p = normalize(item);
  if (!p) return null;
  /* A chat import restores bytes under the exact id the chat already quotes
     (aiui-media://…): no fresh uid, and the content fingerprint dedupe is
     skipped — an identical part stored under another id must not hijack the
     reference. Re-importing the same file then simply overwrites in place. */
  const forcedId = ctx.keepId && item?.id ? String(item.id) : '';
  const mode = storeMode(ctx);
  const maxEdge = storeEdge(ctx);
  let dataUrl = toDataUrl(p);
  let mime = p.mime;
  if (dataUrl.length < 32) return null;
  if (serverMode()) {
    try {
      return await api('media', 'POST', { id: forcedId || undefined, name: p.name, dataUrl, chatId: ctx.chatId, src: ctx.src });
    }
    catch (error) { if (error.status === 413) return null; throw error; }
  }               // nothing there, or a placeholder
  if (p.kind === 'image' && mode === 'fit') {
    const fit = await fitImage(dataUrl, maxEdge);
    if (fit !== dataUrl) { dataUrl = fit; mime = mimeOfUrl(fit); }
  }
  if (dataBytes(dataUrl) > (p.kind === 'file' ? MEDIA_LIMITS.maxFile : MEDIA_LIMITS.maxPart)) return null;
  const row = { kind: p.kind, mime, name: p.name, bytes: dataBytes(dataUrl), fp: fingerprint(dataUrl), chatId: ctx.chatId || '', src: ctx.src || '', ts: Date.now() };
  if (forcedId) row.id = forcedId;

  const d = await getDb();
  if (d) {
    try {
      const same = forcedId ? null : await findRow(d, (r) => r.fp === row.fp);
      if (same) {
        const rec = await renew(d, same, row.chatId);   // a fresh owner can tip that chat over its count cap
        prune(d).catch(() => {});      // housekeeping is never urgent
        return rec;
      }
      if (p.kind === 'image' && mode === 'dynamic') {
        const fit = await makeRoom(d, row.chatId, dataUrl, row.bytes, maxEdge);
        if (fit) { dataUrl = fit.dataUrl; row.bytes = fit.bytes; row.mime = mimeOfUrl(fit.dataUrl); }
      }
      const id = forcedId || uid();
      const tx = d.transaction([META, BLOB], 'readwrite');
      tx.objectStore(META).put({ ...row, id });
      tx.objectStore(BLOB).put({ id, data: dataUrl });
      await settled(tx);
      prune(d).catch(() => {});      // housekeeping is never urgent
      return hot({ ...row, id, dataUrl });
    } catch { /* IndexedDB failed at write time: fall through to the fallback */ }
  }
  return localPut(row, dataUrl);
}

/* Dynamic mode, at the moment the chat is about to pass its byte cap: shrink
   that chat's oldest images — its newest keepNew are exempt, the model may
   still be quoting them — just enough to cover the overage, and resolve to how
   much of the overage is left over for the arriving image (null when the older
   ones already covered it, or other chats have room to spare). Nothing here
   deletes: an image that can shrink does not have to go. */
async function makeRoom(d, chatId, dataUrl, bytes, maxEdge) {
  const mine = (await allRows(d)).filter((r) => ownedBy(r, chatId)).sort((a, b) => a.ts - b.ts);
  let total = mine.reduce((n, r) => n + (r.bytes || 0), 0) + bytes;
  if (total <= MEDIA_LIMITS.total) return null;
  const recent = new Set(mine.slice(-MEDIA_LIMITS.keepNew).map((r) => r.id));
  for (const r of mine.filter((x) => !recent.has(x.id))) {
    if (total <= MEDIA_LIMITS.total) return null;   // the older ones were enough
    total -= await shrinkStored(d, r, maxEdge, total - MEDIA_LIMITS.total);
  }
  const over = total - MEDIA_LIMITS.total;
  if (over <= 0) return null;
  const fit = await shrinkTo(dataUrl, Math.max(1, bytes - over), maxEdge);
  return fit && fit.bytes < bytes ? fit : null;
}

/* Shrink one stored image so it gives back `need` bytes, and resolve to what it
   actually saved (0 when it cannot be re-encoded, or is already too small to be
   worth a pass). Metadata and bytes are rewritten in one transaction; the hot
   copy and its object URL are dropped, so the next read sees the small bytes. */
async function shrinkStored(d, row, maxEdge, need) {
  const before = row.bytes || 0;
  if (row.kind !== 'image' || before <= 48 * 1024 || need <= 0) return 0;
  try {
    const blob = await getReq(d.transaction(BLOB, 'readonly').objectStore(BLOB).get(row.id));
    if (!blob?.data) return 0;
    const fit = await shrinkTo(blob.data, Math.max(1, before - need), maxEdge);
    if (!fit || fit.bytes >= before) return 0;
    const tx = d.transaction([META, BLOB], 'readwrite');
    tx.objectStore(META).put({ ...row, bytes: fit.bytes, mime: mimeOfUrl(fit.dataUrl) });
    tx.objectStore(BLOB).put({ id: row.id, data: fit.dataUrl });
    await settled(tx);
    forget(row.id);
    row.bytes = fit.bytes;
    return before - fit.bytes;
  } catch { return 0; }
}

/* The same bytes came back — a canvas rendered twice, a file fetched again.
   Keep the single copy, mark it fresh so the pruner passes it by, and add the
   new chat as an owner so deleting one chat cannot orphan the other's media. */
async function renew(d, existing, chatId) {
  const owners = [...new Set([...String(existing.chatId || '').split(' '), ...String(chatId || '').split(' ')])].filter(Boolean);
  const next = { ...existing, ts: Date.now(), chatId: owners.join(' ') };
  // the transaction itself is awaited, not the put request — a request never
  // fires `complete`, and arming on one hung this path forever while the write
  // went through underneath
  const tx = d.transaction(META, 'readwrite');
  tx.objectStore(META).put(next);
  try { await settled(tx); } catch { /* serve the older row */ }
  return hot(await withData(d, next));
}

async function withData(d, row) {
  try {
    const blob = await getReq(d.transaction(BLOB, 'readonly').objectStore(BLOB).get(row.id));
    return blob?.data != null ? { ...row, dataUrl: blob.data } : row;
  } catch { return row; }
}

/* -------------------------------- IndexedDB --------------------------------
   Opened lazily and forgivingly, the way the chats' database is. */
let dbPromise = null;
function getDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = () => {
          const d = rq.result;
          if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
          if (!d.objectStoreNames.contains(BLOB)) d.createObjectStore(BLOB, { keyPath: 'id' });
        };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => resolve(null);
        rq.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbPromise;
}

const getReq = (rq) => new Promise((resolve, reject) => { rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error); });
const settled = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve(true);
  tx.onerror = () => reject(tx.error || new Error('the media write failed'));
  tx.onabort = () => reject(tx.error || new Error('the media write was aborted'));
});

const allRows = (d) => getReq(d.transaction(META, 'readonly').objectStore(META).getAll());
const findRow = (d, test) => allRows(d).then((rows) => rows.find(test) || null);

async function dropRows(d, rows) {
  if (!rows.length) return;
  const tx = d.transaction([META, BLOB], 'readwrite');
  for (const r of rows) { tx.objectStore(META).delete(r.id); tx.objectStore(BLOB).delete(r.id); }
  await settled(tx);
  for (const r of rows) forget(r.id);
}

/* Per chat, oldest first, until both caps hold again for that chat: the
   newest few of each chat are exempt — the model has just been told about them
   and may still be quoting the link — and one chat filling its share never
   costs another chat its media. The only cross-chat eviction is a shared part
   the overflowing chat is done with (the dedupe gave it two owners, so the
   other chat keeps it only while it still fits its own share). Dynamic sizing
   (makeRoom) shrinks before this ever has to delete, so this is the last
   resort — a count cap no shrink can fix, or images that refuse to re-encode. */
async function prune(d) {
  const rows = (await allRows(d)).sort((a, b) => a.ts - b.ts);
  const perChat = new Map();     // chatId -> that chat's own rows, oldest first
  for (const r of rows) {
    const cs = ownersOf(r);
    for (const c of cs.length ? cs : ['']) {
      if (!perChat.has(c)) perChat.set(c, []);
      perChat.get(c).push(r);
    }
  }
  const doomed = new Set();
  for (const mine of perChat.values()) {
    const recent = new Set(mine.slice(-MEDIA_LIMITS.keepNew).map((r) => r.id));
    let total = mine.reduce((n, r) => n + (r.bytes || 0), 0);
    let count = mine.length;
    for (const r of mine) {
      if (count <= MEDIA_LIMITS.keep && total <= MEDIA_LIMITS.total) break;
      if (recent.has(r.id)) continue;
      if (doomed.has(r.id)) { count--; total -= r.bytes || 0; continue; }   // another chat already evicted it
      doomed.add(r.id);
      count--;
      total -= r.bytes || 0;
    }
  }
  await dropRows(d, rows.filter((r) => doomed.has(r.id)));
}

/* Every stored part, newest first, metadata only: enough to draw the gallery's
   grid without parsing a megabyte of base64 — the bytes come one record at a
   time through mediaUrl, when a tile is actually painted. */
export async function mediaList() {
  return serverMode() ? api('media') : localMediaList();
}

async function localMediaList() {
  const d = await getDb();
  if (d) {
    try { return [...await allRows(d)].sort((a, b) => b.ts - a.ts); }
    catch { /* try the fallback */ }
  }
  return localIndex().sort((a, b) => b.ts - a.ts);
}
export const mediaKind = (rec) => kindOf(rec?.mime, rec?.name);

/* ------------------------------ reading back ------------------------------ */
const mediaPath = (id) => 'media/' + encodeURIComponent(id);

export async function mediaInfo(id) {
  if (!id) return null;
  return serverMode() ? api(mediaPath(id) + '/meta') : localMediaGet(id);
}

export async function mediaGet(id, { preview = false } = {}) {
  if (!id) return null;
  return serverMode() ? api(mediaPath(id) + '/data' + (preview ? '?preview=1' : '')) : localMediaGet(id);
}

async function localMediaGet(id) {
  if (!id) return null;
  const hit = hotGet(id);
  if (hit?.dataUrl) return hit;
  const d = await getDb();
  if (d) {
    try {
      const tx = d.transaction([META, BLOB], 'readonly');
      const [row, blob] = await Promise.all([getReq(tx.objectStore(META).get(id)), getReq(tx.objectStore(BLOB).get(id))]);
      if (row && blob?.data != null) return hot({ ...row, dataUrl: blob.data });
    } catch { /* try the fallback */ }
  }
  return localGet(id);
}

export async function mediaDelete(id) {
  if (serverMode()) return api(mediaPath(id), 'DELETE');
  if (!id) return;
  const d = await getDb();
  if (d) {
    try { return await dropRows(d, (await allRows(d)).filter((r) => r.id === id)); }
    catch { /* fall through to the fallback */ }
  }
  const rows = localIndex();
  if (rows.some((r) => r.id === id)) {
    localStorage.removeItem(LS_PREFIX + id);
    localWriteIndex(rows.filter((r) => r.id !== id));
    forget(id);
  }
}

/* A chat was deleted: the model cannot reference its media and the thread that
   showed it is gone, so those copies go — but a part shared with another chat
   stays, with the dead chat dropped from its owners. */
export async function mediaDeleteChat(chatId) {
  if (serverMode()) return;
  if (!chatId) return;
  const owners = (r) => String(r.chatId || '').split(' ').filter(Boolean);
  const mine = (r) => owners(r).includes(chatId);
  const others = (r) => owners(r).filter((c) => c !== chatId);
  const d = await getDb();
  if (d) {
    try {
      const rows = await allRows(d);
      const losers = rows.filter((r) => mine(r) && !others(r).length);
      const kept = rows.filter((r) => mine(r) && others(r).length).map((r) => ({ ...r, chatId: others(r).join(' ') }));
      if (kept.length) {
        const tx = d.transaction(META, 'readwrite');
        for (const r of kept) tx.objectStore(META).put(r);
        await settled(tx);
      }
      return await dropRows(d, losers);
    } catch { /* fall through to the fallback */ }
  }
  const rows = localIndex();
  const losers = rows.filter((r) => mine(r) && !others(r).length);
  for (const r of losers) localStorage.removeItem(LS_PREFIX + r.id);
  localWriteIndex(rows.filter((r) => !losers.includes(r)).map((r) => (mine(r) ? { ...r, chatId: others(r).join(' ') } : r)));
  for (const r of losers) forget(r.id);
}

/* The settings clean-up button: every chat is going, so every stored part goes —
   including the ones no chat references anymore, which rewinds leave behind on
   purpose. The hot cache is dropped with them: a lingering object URL would keep
   serving bytes nothing points at. */
export async function mediaDeleteAll() {
  if (serverMode()) return api('media', 'DELETE');
  const d = await getDb();
  if (d) {
    try {
      const tx = d.transaction([META, BLOB], 'readwrite');
      tx.objectStore(META).clear();
      tx.objectStore(BLOB).clear();
      await settled(tx);
    } catch { /* fall through to the fallback */ }
  }
  for (const r of localIndex()) localStorage.removeItem(LS_PREFIX + r.id);
  try { localStorage.removeItem(LS_INDEX); } catch { /* nothing to drop */ }
  for (const id of [...cache.keys()]) forget(id);
}

/* --------------------------- in-memory hot cache ---------------------------
   Streaming answers and collapsed tool groups repaint the same cards several
   times a second; a picture must not be re-read out of storage every time. */
const cache = new Map();
const urls = new Map();   // object URLs, one per id, for whatever needs a real URL (see mediaUrl)

function hot(rec) {
  cache.delete(rec.id);
  cache.set(rec.id, rec);
  /* A few huge screenshots fit by count; drop by bytes too, so a run of them
     cannot pin a hundred megabytes of base64 in memory. The smallest survivors
     go first: big records are exactly the ones a repaint re-reads anyway. */
  while (cache.size > Math.max(1, HOT) || hotBytes() > HOT_BYTES) {
    let smallest = null;
    for (const id of cache.keys()) {
      if (id === rec.id) continue;
      if (!smallest || (cache.get(id).bytes || 0) < (cache.get(smallest).bytes || 0)) smallest = id;
    }
    if (!smallest) break;
    cache.delete(smallest);   // an object URL is kept: an element may still be playing it
  }
  return rec;
}
const hotBytes = () => [...cache.values()].reduce((n, r) => n + (r.bytes || 0), 0);
function hotGet(id) {
  const rec = cache.get(id);
  if (rec) { cache.delete(id); cache.set(id, rec); }   // touch, so the recents survive a burst of repaints
  return rec || null;
}
function forget(id) {
  cache.delete(id);
  const url = urls.get(id);
  if (url) { URL.revokeObjectURL(url); urls.delete(id); }
}

/* --------------------------- localStorage fallback ---------------------------
   For browsers without IndexedDB. The index holds metadata only — so trimming
   it never parses a megabyte of base64 — and each record sits under its own
   key, because over quota only shows up when you try to write. */
const localIndex = () => { try { return JSON.parse(localStorage.getItem(LS_INDEX) || '[]'); } catch { return []; } };
const localMeta = (r) => ({ id: r.id, kind: r.kind, mime: r.mime, name: r.name, bytes: r.bytes, fp: r.fp, chatId: r.chatId, src: r.src, ts: r.ts });

function localWriteIndex(rows) {
  try { localStorage.setItem(LS_INDEX, JSON.stringify(rows)); return true; }
  catch { return false; }        // an unreadable index only costs the housekeeping
}

function localTrim(rows) {       // newest first; the store-wide byte cap stands here
  /* The caps are per chat, but this fallback shares one ~5 MB localStorage
     quota with the chats, and its own 3 MB share binds long before any chat's
     per-chat byte cap could — so the trim stays whole-store, oldest out. */
  const out = [];
  let total = 0;
  for (const r of [...rows].sort((a, b) => b.ts - a.ts)) {
    if (out.length >= MEDIA_LIMITS.keep || total + (r.bytes || 0) > Math.min(MEDIA_LIMITS.total, MEDIA_LIMITS.local)) break;
    out.push(r);
    total += r.bytes || 0;
  }
  return out.sort((a, b) => a.ts - b.ts);
}

function localPut(row, dataUrl) {
  const index = localIndex();
  const same = row.id ? null : index.find((r) => r.fp === row.fp); // keepId restore: land on the given id, never an unrelated twin
  if (same) {
    const owners = [...new Set([...String(same.chatId || '').split(' '), ...String(row.chatId || '').split(' ')])].filter(Boolean);
    localWriteIndex(index.map((r) => (r.id === same.id ? { ...r, ts: Date.now(), chatId: owners.join(' ') } : r)));
    return localGet(same.id).then((rec) => rec && { ...rec, ts: Date.now() });
  }
  const rec = { ...row, id: row.id || uid(), dataUrl };
  /* If the index cannot be written afterwards, the record goes back out again:
     the two must never end up disagreeing about what is here. */
  const live = localWrite(rec);
  if (!live) return null;
  if (!localWriteIndex(localTrim([...live, localMeta(rec)]))) {
    localStorage.removeItem(LS_PREFIX + rec.id);
    return null;
  }
  return hot(rec);
}

/* Writes a record, evicting the oldest ones oldest-first until it fits, and
   resolves to the index left standing (null if the browser simply will not hold
   this much). */
function localWrite(rec) {
  let live = localTrim(localIndex());
  for (;;) {
    try { localStorage.setItem(LS_PREFIX + rec.id, JSON.stringify(rec)); return live; }
    catch {
      const [oldest, ...rest] = [...live].sort((a, b) => a.ts - b.ts);
      if (!oldest) return null;
      live = rest;
      localStorage.removeItem(LS_PREFIX + oldest.id);
    }
  }
}

function localGet(id) {
  try {
    const rec = JSON.parse(localStorage.getItem(LS_PREFIX + id) || 'null');
    return rec && rec.dataUrl != null ? hot(rec) : null;
  } catch { return null; }
}

/* ------------------------ references and usable URLs ------------------------ */

/* What the chat stores: metadata only, so a tool call carrying media costs a
   dozen bytes, survives a reload, and stays small enough to keep travelling. */
export const mediaRef = (rec) => ({ id: rec.id, kind: rec.kind, mime: rec.mime, name: rec.name, bytes: rec.bytes });
export const mediaUri = (id) => MEDIA_SCHEME + id;
export const mediaId = (uri) => String(uri || '').startsWith(MEDIA_SCHEME) ? String(uri).slice(MEDIA_SCHEME.length) : '';
/* Images at most this big still ride along in replayed requests as image parts
   (context.js); bigger ones stay reference-only, or the request itself can be
   what the provider refuses. */
export const visionInlineBytes = () => VISION_INLINE;

/* A data URL this size cannot be navigated to at all — the browser refuses a
   top-level data: URL — so anything opened as a page goes through a blob. The
   URL is cached per id and revoked when the record is dropped. */
export function blobFromDataUrl(dataUrl) {
  const [head = '', body = ''] = String(dataUrl).split(',');
  const mime = head.slice(5).split(';')[0] || 'application/octet-stream';
  if (!/;base64$/i.test(head)) return new Blob([decodeURIComponent(body)], { type: mime });
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function mediaUrl(id, { preview = false, info } = {}) {
  if (serverMode()) {
    const rec = info || await mediaInfo(id);
    if (!rec || (preview && !rec.preview)) return null;
    return '/api/' + mediaPath(id) + (preview ? '/preview' : '/original');
  }
  if (!urls.has(id)) {
    const rec = await mediaGet(id);
    if (!rec?.dataUrl) return null;
    urls.set(id, URL.createObjectURL(blobFromDataUrl(rec.dataUrl)));
  }
  return urls.get(id);
}

export async function migrateLocalMedia(knownChats) {
  for (const meta of await localMediaList()) {
    const owners = ownersOf(meta);
    const available = owners.length ? owners.filter((id) => knownChats.has(id)) : [''];
    if (!available.length) continue;
    const data = await localMediaGet(meta.id);
    if (!data?.dataUrl) continue;
    for (const id of available) {
      await api('media', 'POST', { id: meta.id, name: meta.name, dataUrl: data.dataUrl, chatId: id, src: meta.src });
    }
  }
}
