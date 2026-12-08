/* Canvas API adapter with a browser-store fallback for local mode and migration. */

import { api, serverMode } from './server-api.js';

const DB_NAME = 'aiui-canvas';   // its own database: a bad open must not take the chats down with it
const DOCS = 'docs';
const LS_PREFIX = 'aiui-canvas-';

export const CANVAS_DOC_MAX = 512 * 1024;        // the cap one document is allowed to reach
export const CANVAS_SNAPS = 40;                  // turns of history kept per canvas
export const CANVAS_SNAP_BYTES = 6 * 1024 * 1024; // total budget for one canvas's history
export const CANVAS_VERS = 50;                   // pinned copies kept per canvas
export const CANVAS_VER_BYTES = 4 * 1024 * 1024;  // total budget for one canvas's pins
const MAX_DOCS = 80;                             // canvases kept; the least recently written go first

const types = new Set(['html', 'svg', 'xml', 'markdown', 'mermaid', 'code', 'plaintext']);
const cleanType = (t) => (types.has(t) ? t : 'html');

/* A pinned version, shaped. `key` is the turn that pinned it — the parent commit,
   and what a rewind of that turn uses to drop it again. */
let verSeq = 0;
const canvasVerId = () => Date.now().toString(36).slice(-5) + (verSeq++).toString(36) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
const canvasVerShape = (v) => (v && typeof v.vid === 'string' && v.vid && typeof v.content === 'string'
  ? {
      vid: v.vid,
      key: typeof v.key === 'string' ? v.key : '',
      label: typeof v.label === 'string' ? v.label.slice(0, 120) : '',
      content: v.content.slice(0, CANVAS_DOC_MAX),
      type: cleanType(v.type),
      ts: Number(v.ts) || Date.now(),
    }
  : null);

/* ------------------------------- storage -------------------------------- */
let dbPromise = null;
function getDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        if (!globalThis.indexedDB) return resolve(null);
        const rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = () => {
          const d = rq.result;
          if (!d.objectStoreNames.contains(DOCS)) d.createObjectStore(DOCS, { keyPath: 'id' });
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
  tx.onerror = () => reject(tx.error || new Error('the canvas write failed'));
  tx.onabort = () => reject(tx.error || new Error('the canvas write was aborted'));
});

/* Records the page has already read or written. The pane reloads its document
   after every canvas tool call and on every chat switch; none of that needs to
   wait on a database round-trip. */
const mem = new Map();

/* One write at a time per document: a chat switch (which pushes) and a tool
   call (which pulls) must not land out of order and drop a document. */
const queues = new Map();
function serial(id, fn) {
  const prev = queues.get(id) || Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(id, next.then(() => {}, () => {}));
  return next;
}

const shape = (id, rec) => ({
  id,
  content: typeof rec?.content === 'string' ? rec.content : '',
  type: cleanType(rec?.type),
  hist: Array.isArray(rec?.hist) ? rec.hist.filter((e) => e && e.key) : [],
  vers: Array.isArray(rec?.vers) ? rec.vers.map(canvasVerShape).filter(Boolean) : [],
  revisions: Array.isArray(rec?.revisions) ? rec.revisions.map(v => ({ ...canvasVerShape(v), callId: typeof v?.callId === 'string' ? v.callId : '', action: v?.action === 'edit' ? 'edit' : 'create' })).filter(v => v.vid) : [],
  ts: Number(rec?.ts) || Date.now(),
});

async function dropOldest(d, keep) {
  try {
    const rows = await getReq(d.transaction(DOCS, 'readonly').objectStore(DOCS).getAll());
    if (rows.length <= MAX_DOCS) return;
    const doomed = rows.filter((r) => r.id !== keep).sort((a, b) => a.ts - b.ts).slice(0, rows.length - MAX_DOCS);
    const tx = d.transaction(DOCS, 'readwrite');
    for (const r of doomed) tx.objectStore(DOCS).delete(r.id);
    await settled(tx);
    for (const r of doomed) mem.delete(r.id);
  } catch { /* pruning is housekeeping, never a reason to fail a write */ }
}

/* --------------------------- localStorage fallback --------------------------- */
function lsGet(id) {
  try {
    const raw = localStorage.getItem(LS_PREFIX + id);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function lsPut(rec) {
  if (!rec) return false;
  const write = (r) => { localStorage.setItem(LS_PREFIX + rec.id, JSON.stringify(r)); return true; };
  try { return write(rec); }
  catch { /* over quota — the document itself matters more than either history */ }
  try { return write({ ...rec, hist: [] }); }
  catch { /* the falls can't both be big: drop the pins next */ }
  try { return write({ ...rec, hist: [], vers: [] }); }
  catch { return false; }
}

/* ------------------------------- the document ------------------------------- */
const remoteDocs = new Map();
export const forgetServerCanvas = (id) => remoteDocs.delete(id);
const resource = (id) => 'canvas/' + encodeURIComponent(id);
const paneResource = (id) => resource(id) + '?view=pane';
const canvasAction = (id, action, data) => api(resource(id) + '/' + action, 'POST', data);

async function remoteDoc(id, migrate = false) {
  const cached = remoteDocs.get(id);
  let row = await api(paneResource(id) + (cached?.head ? '&head=' + encodeURIComponent(cached.head) : ''));
  if (!Object.hasOwn(row, "value")) return cached;
  if (!row.value && migrate) {
    const previous = await localDoc(id);
    if (previous) {
      try { row = await api(paneResource(id), 'PUT', { head: row.head, patch: previous }); }
      catch (error) { if (error.status !== 409) throw error; row = await api(paneResource(id)); }
    }
  }
  remoteDocs.set(id, row);
  return row;
}

export async function canvasDocGet(id, { migrate = false } = {}) {
  if (!id) return null;
  return serverMode() ? (await remoteDoc(id, migrate)).value : localDoc(id);
}

export async function canvasRevisionGet(id, callId) {
  if (!id || !callId) return null;
  if (serverMode()) {
    const row = await api(resource(id) + '/revision?callId=' + encodeURIComponent(callId));
    // Older servers return the document record for this route.
    return row.revision ?? row.value?.revisions?.find(v => v.callId === callId) ?? null;
  }
  return (await localDoc(id))?.revisions?.find(v => v.callId === callId) || null;
}

async function localDoc(id) {
  if (!id) return null;
  if (mem.has(id)) return mem.get(id);
  const d = await getDb();
  if (d) {
    try {
      const rec = await getReq(d.transaction(DOCS, 'readonly').objectStore(DOCS).get(id));
      if (rec) { const s = shape(id, rec); mem.set(id, s); return s; }
    } catch { /* try the fallback */ }
  }
  const rec = lsGet(id);
  if (!rec) return null;
  const s = shape(id, rec);
  mem.set(id, s);
  return s;
}

/* The write itself, never queued: the callers that need ordering own the queue,
   so a snapshot can save without deadlocking behind its own lock. Patch
   semantics — leave a field out and it keeps its value (`type` included, so a
   save that only carries content never resets the interpretation). */
async function writeDoc(id, patch = {}) {
  const base = await canvasDocGet(id) || shape(id, {});
  const next = {
    id,
    content: typeof patch.content === 'string' ? patch.content.slice(0, CANVAS_DOC_MAX) : base.content,
    type: patch.type == null ? base.type : cleanType(patch.type),
    hist: Array.isArray(patch.hist) ? patch.hist : base.hist,
    vers: Array.isArray(patch.vers) ? patch.vers : base.vers,
    revisions: Array.isArray(patch.revisions) ? patch.revisions : base.revisions,
    ts: Date.now(),
  };
  mem.set(id, next);
  const d = await getDb();
  if (d) {
    try {
      const tx = d.transaction(DOCS, 'readwrite');
      tx.objectStore(DOCS).put(next);
      await settled(tx);
      await dropOldest(d, id);
      return next;
    } catch { /* fall through to the fallback */ }
  }
  lsPut(next);
  return next;
}

export async function canvasDocPut(id, patch = {}) {
  if (!id) return null;
  if (serverMode()) return serial(id, async () => {
    const base = remoteDocs.get(id) || await remoteDoc(id);
    const row = await api(paneResource(id), 'PUT', { head: base.head, patch });
    remoteDocs.set(id, row);
    return row.value;
  });
  return serial(id, () => writeDoc(id, patch));
}

export async function canvasDocDelete(id) {
  if (!id) return;
  if (serverMode()) {
    remoteDocs.delete(id);
    return api(resource(id), 'DELETE');
  }
  mem.delete(id);
  try { localStorage.removeItem(LS_PREFIX + id); } catch { /* nothing to drop */ }
  const d = await getDb();
  if (!d) return;
  try {
    const tx = d.transaction(DOCS, 'readwrite');
    tx.objectStore(DOCS).delete(id);
    await settled(tx);
  } catch { /* a doc we cannot drop is still overwritten by the next write */ }
}

/* ------------------------------- the history -------------------------------
   Snapshot = "the document as it stands right now", filed under the id of the
   assistant turn that is about to work on it. Re-snapshotting the same key (the
   same turn replayed after a rewind) overwrites its entry: the document is back
   at that point, so the snapshot is the same one. */
export async function canvasSnap(id, key) {
  if (!id || !key) return { ok: false, entries: 0 };
  if (serverMode()) return canvasAction(id, 'snapshot', { key });
  return serial(id, async () => {
    const doc = await canvasDocGet(id);
    if (!doc) return { ok: false, entries: 0 };
    const list = doc.hist.filter((e) => e.key !== key);
    list.push({ key, content: doc.content, type: doc.type, ts: Date.now() });
    let bytes = list.reduce((n, e) => n + (e.content?.length || 0), 0);
    while (list.length > CANVAS_SNAPS) bytes -= list.shift().content?.length || 0;
    while (list.length > 1 && bytes > CANVAS_SNAP_BYTES) bytes -= list.shift().content?.length || 0;
    await writeDoc(id, { hist: list });
    return { ok: true, entries: list.length };
  });
}

/* Put the document back to the snapshot filed under `key` and forget every
   snapshot after it — those turns are gone from the transcript. The entry
   itself stays: rewinding to the same turn again has to find it again.
   The pins go by the same rule: a version pinned by a turn that is being
   unwound was never made, so it goes too — the document's history stays a
   straight line behind the transcript. Pins from turns that survive stay put,
   even ones pinned later (a pin is a copy, not a step). */
export async function canvasRevertTo(id, key) {
  if (!id || !key) return null;
  if (serverMode()) return canvasAction(id, 'revert', { key });
  return serial(id, async () => {
    const doc = await canvasDocGet(id);
    const i = doc ? doc.hist.findIndex((e) => e.key === key) : -1;
    if (i < 0) return null;
    const e = doc.hist[i];
    // A pin goes back with the rewind when the turn that pinned it is being
    // unwound: that turn is filed in the history after the snapshot being
    // restored. A pin whose turn has no snapshot (a turn that never touched the
    // canvas, so there is nothing to rewind it to) stays — it is not being
    // unwound, and a pin is a copy, not a step.
    const drop = new Set(doc.hist.slice(i + 1).map((h) => h.key));
    await writeDoc(id, {
      content: e.content || '',
      type: e.type || 'html',
      hist: doc.hist.slice(0, i + 1),
      vers: doc.vers.filter((v) => !drop.has(v.key)),
      revisions: (doc.revisions || []).filter((v) => v.key !== key && !drop.has(v.key)),
    });
    return { content: e.content || '', type: cleanType(e.type), droppedVers: doc.vers.length - doc.vers.filter((v) => !drop.has(v.key)).length };
  });
}

/* ---------------------------- pinned versions ----------------------------
   A pin is a commit: the document as it stands, copied aside under its own id,
   with the turn that pinned it as parent. Nothing about a pin is shared with
   the snapshot history (which is automatic, one per turn, and disposable): a
   pin is deliberate and named, it survives the budget trim ahead of it, and it
   is what `canvas__restore_version` checks out. Both live in the same record,
   so a rewind, a chat delete and a chat export take them together. */
export async function canvasPin(id, { key = '', label = '', content, type } = {}) {
  if (!id) return null;
  if (serverMode()) return canvasAction(id, 'pin', { key, label, content, type });
  return serial(id, async () => {
    const doc = await canvasDocGet(id);
    if (!doc) return null;
    const entry = canvasVerShape({
      vid: canvasVerId(), key, label,
      content: typeof content === 'string' ? content : doc.content,
      type: type == null ? doc.type : type,
      ts: Date.now(),
    });
    if (!entry) return null;
    const list = doc.vers.filter((v) => v.vid !== entry.vid);
    list.push(entry);
    let bytes = list.reduce((n, v) => n + (v.content?.length || 0), 0);
    while (list.length > CANVAS_VERS) bytes -= list.shift().content?.length || 0;
    // Oldest pins go first when the budget runs out. The turns-history budget is
    // separate and untouched: pins never evict the automatic snapshots.
    while (list.length > 1 && bytes > CANVAS_VER_BYTES) bytes -= list.shift().content?.length || 0;
    await writeDoc(id, { vers: list });
    return entry;
  });
}

/* The index, without the copies: what the page hands the server so the canvas
   tools can list pins and know an id is real, and what a rewind reports.
   Oldest first, so the numbering a model reads matches the order they were made. */
export async function canvasVerIndex(id) {
  const doc = await canvasDocGet(id);
  return (doc?.vers || []).map((v) => ({ vid: v.vid, label: v.label, ts: v.ts, bytes: v.content.length, turn: v.key }));
}

/* One pin in full, for anything that has to show a pin before checking it out
   (the pane's list, a diff against the live document). */
export async function canvasVerPeek(id, vid) {
  const v = (await canvasDocGet(id))?.vers.find((e) => e.vid === vid);
  return v ? { vid: v.vid, label: v.label, type: v.type, content: v.content, ts: v.ts, key: v.key } : null;
}

/* Check a pin out: the document becomes the copy. The pin itself stays — a pin
   is not consumed by being restored, and checking the same one out twice is the
   same checkout. */
export async function canvasVerRestore(id, vid) {
  if (!id || !vid) return null;
  if (serverMode()) return canvasAction(id, 'restore', { vid });
  return serial(id, async () => {
    const doc = await canvasDocGet(id);
    const e = doc?.vers.find((v) => v.vid === vid);
    if (!e) return null;
    await writeDoc(id, { content: e.content || '', type: e.type || 'html' });
    return { content: e.content || '', type: cleanType(e.type), label: e.label, vid: e.vid };
  });
}

/* For tests and for the pane's own bookkeeping. */
export async function canvasHistOf(id) {
  return (await canvasDocGet(id))?.hist || [];
}
