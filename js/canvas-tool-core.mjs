export const CANVAS_DOC_MAX = 512 * 1024;

/* ------------------------- tool definitions (MCP format) ------------------------- */
/* Names are bare: the client prefixes "canvas__" when it publishes them, as it does
   for every server's tools. Only the wording that named the server's copy changed:
   the document is one thing now, and the tools and the pane share it. */

export function canvasToolDefs({ serverRender = false } = {}) {
  return [
    {
      name: 'read',
      description: 'Read this chat’s canvas document verbatim. Use from/to for a 1-based inclusive slice of lines, especially on long documents. Use search to locate text by line number.',
      inputSchema: { type: 'object', properties: { from: { type: 'number', description: 'First line to return (1-based; default 1)' }, to: { type: 'number', description: 'Last line to return (inclusive; default: last line)' } } },
    },
    {
      name: 'search',
      description: 'Search the canvas document for literal text and get back the matching lines with their line numbers (grep-style), plus a match count. Use it to locate text before reading a slice or editing it — far cheaper than reading the whole document.',
      inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'Literal text to look for (matched as-is, never a regex)' }, ignoreCase: { type: 'boolean', description: 'Ignore case (default: true)' }, context: { type: 'number', description: 'Lines of context to include around each match (default 0, max 5)' }, limit: { type: 'number', description: 'Max matching lines to return (default 40, max 200)' } }, required: ['q'] },
    },
    {
      name: 'create',
      description: 'Replace the whole canvas document with new content. The content is interpreted according to the canvas\'s type (html, svg, xml, markdown, mermaid, code or plaintext — set from the canvas pane in the UI; default html). The user sees it in their pane as soon as it lands, and the version it replaces stays in the canvas history, so a rewrite is never destructive. Use "" to empty it.',
      inputSchema: { type: 'object', properties: { content: { type: 'string', description: 'Full new document content (HTML fragment, <svg> document, markdown, mermaid source, code, etc. — whatever matches the canvas type)' } }, required: ['content'] },
    },
    {
      name: 'edit',
      description: 'Edit the canvas document in place by replacing literal text: find `find` and put `replace` there. Optional from/to (1-based, inclusive line numbers) restrict the search to that slice, so identical text elsewhere is left untouched. Plain text only — never a regex. Copy `find` verbatim from canvas__read: whitespace and spelling are significant.',
      inputSchema: { type: 'object', properties: { find: { type: 'string', description: 'Literal text to look for (matched as-is, not a pattern); may span lines' }, replace: { type: 'string', description: 'Replacement text ("" deletes what was found)' }, all: { type: 'boolean', description: 'Replace every occurrence inside the range (default: first only)' }, from: { type: 'number', description: 'First line to search (1-based; default 1)' }, to: { type: 'number', description: 'Last line to search (inclusive; default: last line)' } }, required: ['find'] },
    },
    {
      name: 'clear',
      description: 'Clear the canvas document to an empty string. The document it clears is still in the chat: rewinding the turn that cleared it puts it back.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'render',
      description: 'Capture the canvas document as a PNG, or pass durationMs to record a playable silent video clip. HTML, SVG, markdown, mermaid, code, XML and plain text are supported. Console output comes back as text. ' + (serverRender
        ? 'Runs a fresh copy of the saved canvas on the server, independent of the user’s live preview. Default viewport: 1024×768.'
        : 'Defaults to a fresh run at the canvas-pane size. force_restart:false can capture the running pane.') + ' vars and script apply only to the capture.',
      inputSchema: {
        type: 'object',
        properties: {
          width: { type: 'number', description: serverRender ? 'Viewport width in px, default 1024.' : 'Viewport width in px, defaults to the canvas pane width or 1024.' },
          height: { type: 'number', description: serverRender ? 'Viewport height in px, default 768.' : 'Viewport height in px, defaults to the canvas pane height or 768.' },
          ...(!serverRender && { force_restart: { type: 'boolean', description: 'false: use the running pane when available. Default: run the document from the start.' } }),
          captureAfterMs: { type: 'number', description: 'Fixed delay in milliseconds before taking a PNG or starting a video (default 1200, range 0–60000). Counts from page load or from the request when capturing the live pane. A fresh page that is still loading after 3 seconds starts the timer then. Animations and games can keep running throughout the delay. Static PNGs may be captured immediately.' },
          durationMs: { type: 'number', description: 'Record a silent video for this many milliseconds after captureAfterMs. Accepts positive durations, clamped to 250–60000. Omit to take a PNG.' },
          fps: { type: 'number', description: 'Target frames per second when recording a video. Defaults to 10, clamped to 4–20.' },
          type: { type: 'string', description: 'Override how the document is interpreted (default: its stored canvas type). "auto" treats an <svg> root as SVG, anything else as HTML; explicit "svg"/"html" fix wrong auto-detection. Rarely needed — the render repairs and retries malformed SVG itself.' },
          vars: { type: 'object', description: 'Values for this render only. The document reads them as window.canvasVars, canvasArgs, or each key as a bare global.' },
          script: { type: 'string', description: 'JavaScript for this render only. Runs before the document scripts by default. Set scriptTiming to after_load to interact with the page, e.g. document.getElementById("btop").click(). Max 64 KB.' },
          scriptTiming: { type: 'string', enum: ['before_load', 'after_load'], description: 'Defaults to before_load (global scope). after_load runs after window load and waits for top-level await in the injected script before starting captureAfterMs. For asynchronously initialized controls, await readiness before clicking. The capture allows up to 10 extra seconds for the script. vars are always available before load.' },
        },
      },
    },
    {
      name: 'list_versions',
      description: 'List the pinned versions of this chat’s canvas, including their ids and labels. This is read-only and works even when the current canvas is empty. Use restore_version with an id to restore a pin.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'pin_version',
      description: 'Pin the document as it now stands: a named copy in this chat\'s canvas history, like a commit. Pin before a risky rewrite so `restore_version` can put it back. Calling it with no `label` lists what is pinned instead of pinning. A pin belongs to the turn that made it: rewinding that turn takes the pin with it.',
      inputSchema: { type: 'object', properties: { label: { type: 'string', description: 'What this version is — shows in the pin list (optional)' } } },
    },
    {
      name: 'restore_version',
      description: 'Check a pinned version out: the document becomes exactly what it was when that version was pinned, and the user\'s canvas pane follows. What was on the canvas before the checkout is kept in the canvas history. With no `id` it lists the pins to choose from.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The pin\'s id, from pin_version or from a pin listing (optional: no id means "show me the pins")' } } },
    },
  ];
}

/* ------------------------------ the tool call ------------------------------ */

export const isCanvasTool = (name) => String(name || '').startsWith('canvas__');

const ok = (text) => ({ content: text });
const err = (text) => ({ content: text, isError: true });

const clampNum = (v, lo, hi, d) => (v == null || v === '' || !Number.isFinite(Number(v)) ? d : Math.min(hi, Math.max(lo, Math.round(Number(v)))));
const clampDim = (v, d) => clampNum(v, 64, 4096, d);

/* "45s", "3m", "2h", "9d" — the age a pin is quoted by. */
const verAgo = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};

const verLine = (v) => `${v.vid}${v.label ? ` "${v.label}"` : ''} (${verAgo(v.ts)} ago, ${v.bytes}B${v.turn ? `, turn ${v.turn}` : ''})`;

const pinList = (list, cur) => `${list.length} pinned version${list.length === 1 ? '' : 's'} of this canvas (oldest first):\n`
  + `${list.map(verLine).join('\n')}\n`
  + `${cur.length} chars live. Check one out with restore_version {id}, the newest with {id:"newest"}.`;

/* The chat a canvas belongs to is the chat the run belongs to — never an argument,
   so a background run works on its own chat's record, not the open one's. */
export async function canvasToolsCall(name, args, ctx = {}) {
  const id = ctx.sessionId || 'default';
  const { canvasDocGet, canvasDocPut, canvasVerIndex, canvasApplyDoc,
    canvasPinVersion, canvasRestoreVersion } = ctx.ops;
  // the name arrives namespaced (canvas__read), exactly as the MCP host would send it
  const tool = String(name).replace(/^canvas__/, '');
  // a pin is filed under the turn that made it, and that is the run meta — known
  // only to the chat loop, never to the model
  args = args || {};

  const doc = await canvasDocGet(id);        // the record, as it stands when the call starts
  const cur = doc?.content || '';
  const canvasType = doc?.type || 'html';
  const revisions = (content, action) => {
    const rows = [...(doc?.revisions || []), { key: String(ctx.meta?.assistantId || ''), callId: String(ctx.meta?.callId || ''), action, content, type: canvasType, ts: Date.now(), vid: globalThis.crypto.randomUUID() }];
    let bytes = rows.reduce((n, row) => n + row.content.length, 0);
    while (rows.length > 40 || (rows.length > 1 && bytes > 6 * 1024 * 1024)) bytes -= rows.shift().content.length;
    return rows;
  };

  switch (tool) {
    case 'read': {
      if (!cur) return ok('(canvas is empty)');
      if (args.from == null && args.to == null) return ok(cur);
      const lines = cur.split('\n');
      const from = args.from == null ? 1 : Math.trunc(Number(args.from));
      const to = args.to == null ? lines.length : Math.trunc(Number(args.to));
      if (!Number.isFinite(from) || from < 1) return err('`from` must be a line number >= 1.');
      if (from > lines.length) return err(`Line ${from} is past the end (${lines.length} lines).`);
      if (!Number.isFinite(to) || to < from) return err(`\`to\` must be a line number >= from (${from}).`);
      const end = Math.min(to, lines.length);
      return ok(lines.slice(from - 1, end).join('\n'));
    }
    case 'search': {
      if (!cur) return ok('(canvas is empty)');
      if (typeof args.q !== 'string' || !args.q.length) return err('`q` is required (literal text, never a regex).');
      const ic = args.ignoreCase !== false;
      const needle = ic ? args.q.toLowerCase() : args.q;
      const lines = cur.split('\n');
      const ctxLines = Math.max(0, Math.min(5, Math.trunc(Number(args.context)) || 0));
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit)) || 40));
      const hits = [];
      let total = 0;
      for (let i = 0; i < lines.length; i++) {
        const hay = ic ? lines[i].toLowerCase() : lines[i];
        const first = hay.indexOf(needle);
        if (first === -1) continue;
        let at = first;
        let n = 0;
        while (at !== -1) { n++; total++; at = hay.indexOf(needle, at + needle.length); }
        if (hits.length < limit) hits.push({ line: i + 1, n, col: first });
      }
      if (!total) return ok(`No match for ${JSON.stringify(args.q)} in the canvas (${lines.length} lines).`);
      /* A model-written document is often one huge line, so a matched line is
         clipped around the match instead of dumping thousands of chars. */
      const clip = (raw, col) => {
        if (raw.length <= 200) return raw;
        const a = Math.max(0, col - 90);
        const b = Math.min(raw.length, col + 110);
        return `${a > 0 ? '…' : ''}${raw.slice(a, b)}${b < raw.length ? '…' : ''} [line is ${raw.length} chars, match at col ${col + 1}]`;
      };
      const hitAt = new Map(hits.map((h) => [h.line, h]));
      const shown = new Set();
      for (const h of hits) for (let i = Math.max(1, h.line - ctxLines); i <= Math.min(lines.length, h.line + ctxLines); i++) shown.add(i);
      const rows = [];
      let prev = 0;
      for (const n of [...shown].sort((a, b) => a - b)) {
        if (rows.length && n !== prev + 1) rows.push('…');
        const h = hitAt.get(n);
        rows.push(`${n}│${clip(lines[n - 1], h ? h.col : 0)}${h && h.n > 1 ? `  (×${h.n} on this line)` : ''}`);
        prev = n;
      }
      const counted = hits.reduce((s, h) => s + h.n, 0);
      const tail = total > counted ? `\n… ${total - counted} more match${total - counted === 1 ? '' : 'es'} after line ${hits[hits.length - 1].line} — raise limit or narrow q.` : '';
      return ok(`${total} match${total === 1 ? '' : 'es'} on ${hits.length} line${hits.length === 1 ? '' : 's'} for ${JSON.stringify(args.q)}`
        + `${ic ? ' (case-insensitive)' : ''} — document is ${lines.length} lines / ${cur.length} chars\n`
        + `${rows.join('\n')}${tail}\nRead a slice with read {from,to}; change one with edit {find,replace,from,to}.`);
    }
    case 'create': {
      if (typeof args.content !== 'string') return err('`content` (string) is required. Send "" to empty the canvas.');
      if (args.content.length > CANVAS_DOC_MAX) return err(`Content too large (${args.content.length} chars; max ${CANVAS_DOC_MAX}).`);
      const next = await canvasDocPut(id, { content: args.content, revisions: revisions(args.content, 'create') });
      // The pane is showing this chat's document, so it follows the write.
      canvasApplyDoc(id, next.content, next.type);
      return ok(`Canvas set. ${args.content.length} chars.`);
    }
    case 'edit': {
      if (!cur) return err('Canvas is empty — nothing to edit.');
      if (typeof args.find !== 'string' || !args.find.length) return err('`find` is required (literal text, never a regex).');
      /* from/to narrow the *search*: the text is looked for only inside that line
         slice, and the replacement lands there — identical text outside the range
         is left alone. The slice is rejoined verbatim, so nothing else moves. */
      const lines = cur.split('\n');
      const from = args.from == null ? 1 : Math.trunc(Number(args.from));
      const to = args.to == null ? lines.length : Math.trunc(Number(args.to));
      if (!Number.isFinite(from) || from < 1 || from > lines.length) return err(`\`from\` must be 1..${lines.length} (${lines.length} lines).`);
      if (!Number.isFinite(to) || to < from) return err(`\`to\` must be a line number >= from (${from}).`);
      const end = Math.min(to, lines.length);
      const scope = lines.slice(from - 1, end).join('\n');
      if (!scope.includes(args.find)) {
        const hint = cur.includes(args.find) ? ` It does appear outside lines ${from}-${end} — widen the range or drop from/to.` : '';
        return err(`Not found in lines ${from}-${end}: ` + JSON.stringify(String(args.find).slice(0, 120)) + hint);
      }
      const replacement = args.replace ?? '';
      const matchedNewlines = args.find.split('\n').length - 1;
      const locations = new Set();
      let hits = 0;
      let line = from;
      let previousEnd = 0;
      const method = args.all ? 'replaceAll' : 'replace';
      // The callback uses offsets in the original slice and inserts the replacement literally.
      const edited = scope[method](args.find, (match, offset) => {
        line += scope.slice(previousEnd, offset).split('\n').length - 1;
        const lastLine = line + matchedNewlines;
        locations.add(line === lastLine ? String(line) : `${line}-${lastLine}`);
        line = lastLine;
        previousEnd = offset + match.length;
        hits++;
        return replacement;
      });
      const next = [...lines.slice(0, from - 1), edited, ...lines.slice(end)].join('\n');
      const rec = await canvasDocPut(id, { content: next, revisions: revisions(next, 'edit') });
      canvasApplyDoc(id, rec.content, rec.type);
      const locationLabel = locations.size === 1 && !matchedNewlines ? 'line' : 'lines';
      return ok(`Edited ${hits} occurrence${hits === 1 ? '' : 's'} on original ${locationLabel} ${[...locations].join(', ')}. Canvas is now ${next.length} chars (${next.split('\n').length} lines).`);
    }
    case 'clear': {
      const rec = await canvasDocPut(id, { content: '', type: 'html' });
      canvasApplyDoc(id, rec.content, rec.type);
      return ok('Canvas cleared.');
    }
    case 'render': {
      if (!cur.trim()) return err('Canvas is empty — create something first, then render.');
      if (args.durationMs != null && (!Number.isFinite(args.durationMs) || args.durationMs <= 0)) {
        return err('durationMs must be a positive number of milliseconds.');
      }
      const durationMs = args.durationMs == null ? 0 : clampNum(args.durationMs, 250, 60000, 0);
      /* Per-render injection: data as `window.canvasVars`, plus a script that runs
         before the document's own. The stored document is not touched, so there is
         no copy of the injected page to show the user: the render runs in the
         private capture frame, and the live pane is left alone (force_restart is
         about the pane, which an injected render has no business rebuilding). */
      if (args.vars != null && (typeof args.vars !== 'object' || Array.isArray(args.vars))) return err('`vars` must be an object of name → value (JSON).');
      if (args.script != null && typeof args.script !== 'string') return err('`script` must be a string of JavaScript.');
      const vars = args.vars == null ? '' : JSON.stringify(args.vars);
      if (vars.length > 16384) return err(`\`vars\` too large (${vars.length} chars; max 16384).`);
      const script = typeof args.script === 'string' ? args.script.trim() : '';
      if (script.length > 65536) return err(`\`script\` too large (${script.length} chars; max 65536).`);
      const scriptTiming = args.scriptTiming ?? 'before_load';
      if (!['before_load', 'after_load'].includes(scriptTiming)) return err('`scriptTiming` must be "before_load" or "after_load".');
      const inject = vars || script ? { vars, script, ...(scriptTiming === 'after_load' && script ? { scriptTiming } : {}) } : null;
      // An explicit auto/svg/html still overrides, but by default the document is
      // treated as its stored canvas type — canvas.js compiles markdown/mermaid/
      // code/xml into HTML before rasterizing, so those render as images too.
      const type = ['auto', 'svg', 'html'].includes(args.type) ? args.type : canvasType;
      const isSvg = type === 'auto' ? /<svg[\s>]/i.test(cur) : type === 'svg';
      const render = {
        content: cur,
        type,
        mime: isSvg ? 'image/svg+xml' : 'text/html',
        // Unspecified means "the size the user is looking at": captureCanvasRender
        // fills in the canvas pane's own box, so the model's image and the user's
        // view are the same picture. 1024×768 survives only as the fallback when
        // that pane is closed.
        width: args.width == null ? null : clampDim(args.width, 1024),
        height: args.height == null ? null : clampDim(args.height, 768),
        captureAfterMs: clampNum(args.captureAfterMs ?? args.settleMs, 0, 60000, 1200),
        ...(durationMs ? { durationMs, fps: clampNum(args.fps, 4, 20, 10) } : {}),
        force_restart: args.force_restart !== false && !inject,
        inject,
      };
      const size = ctx.serverRender ? `at ${render.width ?? 1024}×${render.height ?? 768}px`
        : render.width ? `at ${render.width}×${render.height}px` : 'at the size of the user’s canvas pane';
      const how = ctx.serverRender ? 'in a fresh server render' : inject
        ? `fresh run with an injection; the user’s canvas pane previews the injected page`
        : render.force_restart
          ? `fresh run`
          : `from the live pane when available, otherwise from a fresh run`;
      const keys = inject && inject.vars ? Object.keys(args.vars) : [];
      const inj = inject
        ? ` Injected for this render only${keys.length ? `: window.canvasVars = {${keys.join(', ')}}` : ''}${inject.script ? `${keys.length ? ' and' : ':'} a ${inject.script.length}-char script that ran ${inject.scriptTiming === 'after_load' ? 'after window load' : 'before the document’s own'}` : ''}.`
        : '';
      if (durationMs) {
        return { content: `Recorded the canvas for ${durationMs} ms at a target of ${render.fps} fps after a ${render.captureAfterMs} ms delay.` + inj, render };
      }
      // The PNG itself is mcp.js's job: this browser has the render engine, and the
      // image part has to go through the media store like any other tool's picture.
      return { content: `Rendered the canvas ${size}, ${how} — attached as an image part for visual review. Requested capture delay: ${render.captureAfterMs} ms.${inj} Console output from the run, if the document printed anything, is appended after this text.`, render };
    }
    case 'list_versions': {
      const list = await canvasVerIndex(id);
      return ok(list.length ? pinList(list, cur) : `Nothing is pinned for this canvas (${cur.length} chars live).`);
    }
    case 'pin_version': {
      if (!cur) return err('The canvas is empty — nothing to pin. Create something first.');
      const list = await canvasVerIndex(id);
      const label = typeof args.label === 'string' ? args.label.trim().slice(0, 120) : '';
      /* No label means "tell me what is pinned" — a model that has lost track of
         its pins gets the index without pinning a copy of the current state by
         accident. */
      if (!label && args.label == null) {
        if (!list.length) return ok(`Nothing is pinned for this canvas (${cur.length} chars live). Pin the current state with pin_version {label:"…"}; a label is what makes the list readable.`);
        return ok(pinList(list, cur));
      }
      // The copy goes into this chat's record under the turn now running, and the
      // answer is the line the model reads: Pinned <id> "<label>" …
      return ok(await canvasPinVersion({ label }, id, ctx.meta));
    }
    case 'restore_version': {
      const list = await canvasVerIndex(id);
      const asking = typeof args.id === 'string' ? args.id.trim() : '';
      if (!asking || asking === 'newest') {
        const target = asking === 'newest' ? list[list.length - 1] : null;
        if (!list.length) return err('Nothing is pinned for this canvas, so there is nothing to restore. Pin the current state first: pin_version {label:"before the rewrite"}.');
        if (target) return ok(await canvasRestoreVersion({ vid: target.vid }, id, ctx.meta));
        return ok(pinList(list, cur));
      }
      const hit = list.find((v) => v.vid === asking) || list.filter((v) => v.vid.startsWith(asking)).at(-1);
      if (!hit) return err(`No pinned version "${asking}" on this canvas. Pinned: ${list.map((v) => verLine(v)).join('; ') || '(nothing)'}.`);
      return ok(await canvasRestoreVersion({ vid: hit.vid }, id, ctx.meta));
    }
    default:
      return err(`Unknown canvas tool "${name}".`);
  }
}
