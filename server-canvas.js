const { fail, token } = require('./server-workspace');
const { createCanvasRenderer } = require('./server-canvas-render');
const types = ['html', 'svg', 'xml', 'markdown', 'mermaid', 'code', 'plaintext'];
const typeOf = (type) => types.includes(type) ? type : 'html';
const size = 512 * 1024;
const contentOf = (value) => typeof value === 'string' ? value.slice(0, size) : '';
const empty = (id) => ({ id, content: '', type: 'html', hist: [], vers: [], ts: Date.now() });

function trim(rows, max, bytes) {
  let length = rows.reduce((n, row) => n + row.content.length, 0);
  while (rows.length > max || length > bytes) length -= rows.shift().content.length;
  return rows;
}

function history(rows, pinned) {
  if (!Array.isArray(rows)) return [];
  const shaped = rows.slice(pinned ? -50 : -40).filter((row) => row && typeof row.content === 'string'
    && (pinned ? typeof row.vid === 'string' && row.vid : typeof row.key === 'string' && row.key));
  return trim(shaped.map((row) => ({
    key: String(row.key || '').slice(0, 100), content: contentOf(row.content), type: typeOf(row.type), ts: Number(row.ts) || Date.now(),
    ...(pinned ? { vid: row.vid.slice(0, 100), label: String(row.label || '').slice(0, 120) } : {}),
  })), pinned ? 50 : 40, (pinned ? 4 : 6) * 1024 * 1024);
}

function createCanvas(workspace, media) {
  const { store, record, changed, checkHead } = workspace;
  const renderCanvas = createCanvasRenderer(workspace, media);
  const get = (id) => record('canvas', id);
  const paneRecord = (row) => {
    if (!row.value) return row;
    const { revisions, ...value } = row.value;
    return { ...row, value };
  };
  function put(id, patch) {
    const base = get(id).value || empty(id);
    return changed('canvas', id, {
      id, content: patch.content == null ? base.content : contentOf(patch.content),
      type: patch.type == null ? base.type : typeOf(patch.type),
      hist: patch.hist == null ? base.hist : history(patch.hist, false),
      vers: patch.vers == null ? base.vers : history(patch.vers, true),
      revisions: patch.revisions == null ? (base.revisions || []) : trim(patch.revisions.slice(-40).filter((row) => row && typeof row.vid === 'string' && typeof row.content === 'string').map((row) => ({ vid: row.vid.slice(0, 100), key: String(row.key || '').slice(0, 100), callId: String(row.callId || '').slice(0, 200), action: row.action === 'edit' ? 'edit' : 'create', content: contentOf(row.content), type: typeOf(row.type), ts: Number(row.ts) || Date.now() })), 40, 6 * 1024 * 1024),
      ts: Date.now(),
    });
  }

  function snapshot(id, key, create = false) {
    const doc = get(id).value || (create ? empty(id) : null);
    if (!doc || !key) return { ok: false, entries: 0 };
    const hist = doc.hist.filter((row) => row.key !== key);
    hist.push({ key, content: doc.content, type: doc.type, ts: Date.now() });
    return { ok: true, entries: put(id, { hist }).value.hist.length };
  }

  function pin(id, args) {
    const doc = get(id).value;
    if (!doc) return null;
    const entry = {
      key: args.key || '', vid: token().slice(0, 14), label: String(args.label || '').slice(0, 120),
      content: args.content == null ? doc.content : contentOf(args.content),
      type: typeOf(args.type ?? doc.type), ts: Date.now(),
    };
    put(id, { vers: [...doc.vers, entry] });
    return entry;
  }

  function restore(id, vid) {
    const entry = get(id).value?.vers.find((row) => row.vid === vid);
    if (!entry) return null;
    put(id, { content: entry.content, type: entry.type });
    return entry;
  }

  function revert(id, key) {
    const doc = get(id).value;
    const index = doc?.hist.findIndex((row) => row.key === key) ?? -1;
    if (index < 0) return null;
    const entry = doc.hist[index];
    const removed = new Set(doc.hist.slice(index + 1).map((row) => row.key));
    const vers = doc.vers.filter((row) => !removed.has(row.key));
    put(id, { content: entry.content, type: entry.type, hist: doc.hist.slice(0, index + 1), vers, revisions: (doc.revisions || []).filter((row) => row.key !== key && !removed.has(row.key)) });
    return { content: entry.content, type: entry.type, droppedVers: doc.vers.length - vers.length };
  }

  const ops = {
    canvasDocGet: (id) => get(id).value,
    canvasDocPut: (id, patch) => put(id, patch).value,
    canvasApplyDoc: () => {},
    canvasVerIndex: (id) => (get(id).value?.vers || []).map((row) => ({
      vid: row.vid, label: row.label, ts: row.ts, bytes: row.content.length, turn: row.key,
    })),
    canvasPinVersion: ({ label }, id, meta) => {
      const entry = pin(id, { label, key: meta?.assistantId });
      return 'Pinned ' + entry.vid + ' "' + entry.label + '". Restore with canvas__restore_version (id: "' + entry.vid + '").';
    },
    canvasRestoreVersion: ({ vid }, id) => {
      const entry = restore(id, vid);
      const fence = entry.content.includes('`') ? '~~~' : '```';
      return 'Restored pin ' + vid + ' "' + entry.label + '".\n' + fence + (entry.type === 'markdown' ? 'md' : '') + '\n' + entry.content + '\n' + fence;
    },
  };

  let toolQueue = Promise.resolve();
  async function tool(id, body, signal) {
    const { canvasToolsCall } = await import('./js/canvas-tool-core.mjs');
    const result = toolQueue.then(async () => {
      signal?.throwIfAborted();
      if (!record('chats', id).value) throw fail(404, 'Chat unavailable');
      const key = body.meta?.assistantId;
      const writes = /^canvas__(?:create|edit|clear|pin_version|restore_version)$/.test(body.name);
      if (writes && key && !get(id).value?.hist.some((row) => row.key === key)) snapshot(id, key, true);
      return canvasToolsCall(body.name, media.expandArgs(body.args || {}), { sessionId: id, meta: body.meta, ops, serverRender: true });
    });
    toolQueue = result.catch(() => {});
    const output = await result;
    return output.render ? renderCanvas(output, id, signal) : output;
  }

  async function route(req, id, action, url, read) {
    const current = get(id);
    if (req.method === 'GET') {
      if (action === 'revision') {
        const callId = url.searchParams.get('callId');
        const revision = callId ? current.value?.revisions?.find(row => row.callId === callId) : null;
        return { revision: revision || null };
      }
      if (url.searchParams.has('head') && url.searchParams.get('head') === current.head) return { head: current.head };
      return url.searchParams.get('view') === 'pane' ? paneRecord(current) : current;
    }
    const body = await read(req);
    if (!record('chats', id).value) throw fail(404, 'Chat unavailable');
    if (req.method === 'POST') {
      if (action === 'tool') return tool(id, body);
      if (action === 'snapshot') return snapshot(id, body.key);
      if (action === 'pin') return pin(id, body);
      if (action === 'restore') return restore(id, body.vid);
      if (action === 'revert') return revert(id, body.key);
    }
    if (req.method === 'PUT') {
      checkHead(get(id), body.head);
      const row = put(id, body.patch || {});
      return url.searchParams.get('view') === 'pane' ? paneRecord(row) : row;
    }
    if (req.method === 'DELETE') { store.delete('canvas', id); return { ok: true }; }
    throw fail(405, 'Method not allowed');
  }
  return { route, tool };
}

module.exports = { createCanvas };
