/* Small DOM/format/markdown helpers shared by every module. */

const $ = (id) => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const ext = (n) => (n.split('.').pop() || 'bin').toLowerCase();
const fmtTok = (n) => (n >= 1e6 ? `${Number((n / 1e6).toFixed(1))}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : String(Math.round(n) || 0));

/* First non-empty line, truncated — used as the inline preview of a collapsed block */
function firstLine(s, n = 90) {
  const l = String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
  return l.length > n ? l.slice(0, n) + '…' : l;
}

/* ------------------------------- markdown ------------------------------- */
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* --------------------------- math (KaTeX) ---------------------------
   $$…$$ and \[…\] become display blocks, $…$ and \(…\) go inline. Rendered
   with KaTeX when the library is on the page (loaded from the CDN in
   index.html); without it the TeX simply stays visible as plain text. */
function texToHtml(tex, display) {
  try {
    return window.katex.renderToString(tex, { displayMode: display, throwOnError: false });
  } catch { return null; }
}

// The TeX is extracted before esc() and stashed, so it can never be mangled by
// the markdown passes — and markdown inside the math is never rendered either.
function renderMath(s, stash) {
  if (!window.katex) return s;
  const swap = (re, display) => {
    s = s.replace(re, (m, t) => {
      const h = texToHtml(t.trim(), display);
      return h == null ? m : stash(h);
    });
  };
  // display first, so $$…$$ is never half-matched by the inline rule
  swap(/\$\$([\s\S]+?)\$\$/g, true); // $$…$$
  swap(/\\\[([\s\S]+?)\\\]/g, true); // \[…\]
  // inline $…$: both delimiters hug the TeX (no space just inside), no $ within —
  // so "costs $5 and $10" stays text while $x^2$ renders
  swap(/\$([^\s$][^$\n]*?[^\s$]|\S)\$/g, false);
  swap(/\\\(([\s\S]+?)\\\)/g, false); // \(…\)
  return s;
}

function pretty(json) {
  try { return JSON.stringify(JSON.parse(json), null, 2); } catch { return String(json || ''); }
}

/* ------------------------------ markdown ------------------------------ */
/* --------------------------- stored tool media ---------------------------
   A tool can answer with a picture, a sound or a file instead of text. Those
   parts are kept in the browser (js/media.js) and the model is given a link of
   our own scheme — `aiui-media://<id>` — which is the only way it can point the
   user at something it cannot itself display. The scheme is deliberately not
   http: nothing outside this browser can serve it, and a click opens the stored
   bytes instead of navigating anywhere. */
const MEDIA_SCHEME = 'aiui-media://';
const mediaLink = (id, label) => `<a href="${MEDIA_SCHEME}${id}" data-media="${id}" title="stored in this browser"><i class="ri-links-line"></i> ${label}</a>`;

/* -------------------------------------------------------------------------- */
/*                                    md()                                    */
/* -------------------------------------------------------------------------- */
function md(src) {
  const blocks = [];
  const stash = (html) => { blocks.push(html); return `\u0000${blocks.length - 1}\u0000`; };

  // fenced code first, kept on its own line so block splitting stays intact
  let s = String(src || '').replace(/```(\w*)\r?\n?([\s\S]*?)```/g, (_, lang, code) =>
    `\n${stash(`<pre><button class="copy">copy</button><code data-lang="${esc(lang)}">${esc(code.replace(/\s+$/, ''))}</code></pre>`)}\n`);

  // inline code is stashed too, so math extraction can't reach inside it
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${esc(code)}</code>`));

  s = renderMath(s, stash);
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?])/g, '$1<em>$2</em>');
  /* Media the tool returned, which the model quotes back as the markdown-image
     spelling so the user sees it in the answer instead of as a bare link. What
     kind the bytes are lives in the store, not in the text, so md() stamps the
     id on a placeholder that knows nothing yet — media.js reads the record when
     the element lands and turns a picture into an <img>, a sound into
     <audio controls>, a film into <video controls> (and leaves a chip saying so
     when the record is gone). Must run before the link rule, which would
     otherwise eat the `[alt](…)` half and leave a stray `!`. */
  s = s.replace(/!\[([^\]]*)\]\(aiui-media:\/\/([\w-]+)\)/g, (_, alt, id) =>
    `<span class="md-media" data-media="${id}" data-alt="${esc(alt || '')}" title="Click to enlarge"></span>`);
  /* A tool answered with media instead of text, and the model quotes the link it
     was given. The scheme is ours, so a click can only ever open a file this
     browser itself was handed — media.js resolves `data-media` links. Spelled
     out here instead of imported, so util.js keeps no dependency on media.js. */
  s = s.replace(/\[([^\]]+)\]\(aiui-media:\/\/([\w-]+)\)/g, (_, label, id) => mediaLink(id, label));
  s = s.replace(/(^|[\s(])aiui-media:\/\/([\w-]+)/g, (_, pre, id) => pre + mediaLink(id, MEDIA_SCHEME + id));

  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/(^|\s)(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, (m, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener">${url}</a>`);

  // One block of lines → its HTML. Named so a heading glued to its body (no
  // blank line after "# …") can recurse on the remaining lines: the heading is
  // rendered as a heading, and the body as whatever the body is — never dropped.
  const renderBlock = (block) => {
    const lines = block.split('\n');
    const first = lines[0].trim();

    if (/^\u0000\d+\u0000$/.test(first)) return block.trim();
    if (/^---+$/.test(first)) return lines.length > 1 ? '<hr>\n' + renderBlock(lines.slice(1).join('\n')) : '<hr>';

    const h = first.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const head = `<h${h[1].length}>${h[2].trim()}</h${h[1].length}>`;
      return lines.length > 1 ? head + '\n' + renderBlock(lines.slice(1).join('\n')) : head;
    }

    // '>' is already escaped to '&gt;' by esc() before we get here
    if (/^(&gt;|>)\s?/.test(first)) return `<blockquote>${lines.map((l) => l.replace(/^(&gt;|>)\s?/, '')).join('<br>')}</blockquote>`;

    if (lines.every((l) => /^\s*[-*+]\s+/.test(l) || /^\s*(\d+)\.\s+/.test(l))) {
      const start = first.match(/^(\d+)\./)?.[1];
      const tag = start ? 'ol' : 'ul';
      const startAttr = start && Number(start) !== 1 ? ` start="${start}"` : '';
      const items = lines.map((l) => l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''));
      return `<${tag}${startAttr}>${items.map((i) => `<li>${i}</li>`).join('')}</${tag}>`;
    }

    // a paragraph and a list glued into one block (no blank line between them):
    // consecutive list-item lines split off into a real list — the way a list
    // interrupts a paragraph in CommonMark — instead of showing raw * bullets
    const isItem = (l) => /^\s*([-*+]|\d+\.)\s+/.test(l);
    if (lines.some(isItem)) {
      const parts = [];
      let run = [lines[0]], runItem = isItem(lines[0]);
      for (const l of lines.slice(1)) {
        if (isItem(l) === runItem) run.push(l);
        else { parts.push(run); run = [l]; runItem = !runItem; }
      }
      parts.push(run);
      return parts.map((p) => renderBlock(p.join('\n'))).join('\n');
    }

    // a table may be glued to other text (an intro line above it, a stray line
    // below): find the header/separator pair anywhere in the block and render
    // the lines around it as blocks of their own — never silently dropped
    const sep = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;
    const ti = lines.findIndex((l, i) => l.includes('|') && i < lines.length - 1 && sep.test(lines[i + 1]));
    if (ti !== -1) {
      const cells = (l) => l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
      const head = cells(lines[ti]).map((c) => `<th>${c}</th>`).join('');
      let end = lines.length; // rows run until a line without a pipe
      for (let j = ti + 2; j < lines.length; j++) if (!lines[j].includes('|')) { end = j; break; }
      const rows = lines.slice(ti + 2, end).map((l) => `<tr>${cells(l).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
      const parts = [];
      if (ti > 0) parts.push(renderBlock(lines.slice(0, ti).join('\n')));
      parts.push(`<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`);
      if (end < lines.length) parts.push(renderBlock(lines.slice(end).join('\n')));
      return parts.join('\n');
    }

    return `<p>${lines.join('<br>')}</p>`;
  };

  const out = s.split(/\n{2,}/).map(renderBlock).join('\n');

  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]);
}

document.addEventListener('click', (e) => {
  if (e.target.classList?.contains('copy')) {
    navigator.clipboard.writeText(e.target.parentElement.querySelector('code').textContent);
    e.target.textContent = 'copied';
    setTimeout(() => { e.target.textContent = 'copy'; }, 1200);
  }
});

/* ---------------------------- notifications ---------------------------- */
/* Two surfaces, on purpose:
   toast()  — transient, fades on its own. Routine chatter ("saved", "copied").
   notify() — sticky: stays on screen until the user dismisses it, so nothing the
              user has to act on is ever missed — a failed turn, a retry in
              progress, a run waiting on them or on the provider, a save that
              didn't stick. Pass a stable `id` to update/replace one notice in
              place instead of stacking duplicates of the same event. */
const NOTICE_ICON = {
  err: 'ri-error-warning-line', warn: 'ri-alert-line', retry: 'ri-refresh-line',
  wait: 'ri-time-line', ok: 'ri-checkbox-circle-line', info: 'ri-information-line',
};
const MAX_NOTICES = 4;         // a broken loop must not bury the screen
const notices = new Map();     // id -> handle (updated in place)
const live = [];               // every open notice, oldest first

/* The strip sits just under the header, whose height changes with the layout (the
   phone header wraps to two rows) — measure it each time rather than trust a value
   published earlier, which goes stale whenever the header reflows. */
function placeNotices() {
  const bar = $('topbar'), box = $('notices');
  if (!bar || !box) return;
  box.style.top = Math.round(bar.getBoundingClientRect().bottom + 8) + 'px';
}

function closeNotice(h) {
  h.el.remove();
  if (h.id != null && notices.get(h.id) === h) notices.delete(h.id);
  const i = live.indexOf(h);
  if (i >= 0) live.splice(i, 1);
}

function notify(msg, kind = 'err', opts = {}) {
  const id = opts.id ?? null;
  const prev = id != null ? notices.get(id) : null;
  if (prev) return prev.show(msg, kind, opts.title);

  const el = document.createElement('div');
  const icon = document.createElement('i');
  const body = document.createElement('div'); body.className = 'nbody';
  const title = document.createElement('b');
  const text = document.createElement('span');
  const x = document.createElement('button');
  x.className = 'nx'; x.title = 'Dismiss'; x.innerHTML = '<i class="ri-close-line"></i>';
  body.append(title, text);
  el.append(icon, body, x);

  const h = {
    id,
    el,
    show(m, k = kind, t = opts.title) {
      el.className = 'notice ' + k;
      icon.className = 'nicon ' + (NOTICE_ICON[k] || NOTICE_ICON.info);
      title.textContent = t || '';
      title.hidden = !t;
      text.textContent = m;
      return h;
    },
    dismiss() { closeNotice(h); },
  };
  h.show(msg);
  x.onclick = () => h.dismiss();
  placeNotices();
  $('notices').appendChild(el);
  live.push(h);
  if (id != null) notices.set(id, h);
  while (live.length > MAX_NOTICES) live[0].dismiss();
  return h;
}

function dismiss(id) {
  const h = notices.get(id);
  if (h) h.dismiss();
}
placeNotices();
window.addEventListener('resize', placeNotices);

/* -------------------------------- toasts -------------------------------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .4s'; setTimeout(() => el.remove(), 400); }, 4200);
}

/* ------------------------------- lightbox ------------------------------- */
/* Full-size viewer for anything a turn produced: click any picture in the
   thread (a user attachment, a canvas render, stored tool media). Sound and
   video get a player where the picture would sit, a PDF or text file a frame —
   a document we cannot show is downloaded instead of opened here (media.js
   decides). Esc, the ✕ button and the backdrop all close it. */
const lb = () => $('lightbox');

/* Turn navigation: `list` is the media of the turn that opened the viewer (a
   picture row, a tool card's chips, one message's markdown images) as entry
   resolvers — async () => {src, name, kind} — so a step resolves its own bytes
   lazily; one that the store has dropped resolves to null and is skipped. A
   single item (or none) arrives with no list and the buttons stay hidden. */
let lbList = null, lbIdx = 0;
function openLightbox(item, list = null, index = 0) {
  if (!item?.src) return;
  const { src, name = '', kind = 'image' } = item;
  const img = $('lbImg'), box = $('lbMedia');
  box.replaceChildren();          // detaching a player is what stops it
  box.hidden = true;
  if (kind === 'image') {
    img.hidden = false;
    img.src = src;
    img.alt = name || 'attached image';
  } else {
    img.removeAttribute('src');   // an empty src attribute re-fetches the page itself
    img.hidden = true;
    const player = /^(audio|video)$/.test(kind) ? document.createElement(kind) : document.createElement('iframe');
    if (player.tagName === 'VIDEO') player.playsInline = true;
    else if (player.tagName === 'IFRAME') player.referrerPolicy = 'no-referrer';
    player.controls = true;
    player.src = src;
    player.tabIndex = 0;
    box.appendChild(player);
    box.hidden = false;
  }
  $('lbName').textContent = name || '';
  $('lbOpen').href = src;
  $('lbDl').href = src;
  $('lbDl').download = name || ('media-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, ''));
  lbList = list?.length > 1 ? list : null;
  lbIdx = lbList ? Math.max(0, Math.min(index, lbList.length - 1)) : 0;
  $('lbPos').textContent = lbList ? `${lbIdx + 1} / ${lbList.length}` : '';
  $('lbPos').hidden = !lbList;
  $('lbPrev').hidden = $('lbNext').hidden = !lbList;
  lb().classList.remove('hidden');
  document.body.classList.add('modal-open');
}
async function lbStep(delta) {
  if (!lbList) return;
  const n = lbList.length;
  for (let s = 0; s < n; s++) {
    lbIdx = (lbIdx + delta + n) % n;
    const item = await lbList[lbIdx]().catch(() => null);
    if (item?.src) { openLightbox(item, lbList, lbIdx); return; }
  }
  toast('That media is no longer stored in this browser.');
}
function closeLightbox() {
  lbList = null;
  lb().classList.add('hidden');
  document.body.classList.remove('modal-open');
  $('lbImg').removeAttribute('src');
  $('lbMedia').replaceChildren();
}
lb()?.addEventListener('click', (e) => { if (e.target === lb()) closeLightbox(); });
$('lbPrev').onclick = () => lbStep(-1);
$('lbNext').onclick = () => lbStep(1);

/* -------------------------- notification chimes --------------------------
   Two-note chimes for completed turns and tool approval requests.
   Autoplay policy only lets audio start from
   a user gesture, so the AudioContext is created and resumed on the first
   click or keypress and stays unlocked for the life of the page. */
let chimeCtx = null;
let lastApprovalChime = -Infinity;
function unlockChime() {
  try {
    if (!chimeCtx) chimeCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (chimeCtx.state === 'suspended') chimeCtx.resume().catch(() => {});
  } catch { /* no Web Audio: the chime is simply silent */ }
}
addEventListener('pointerdown', unlockChime, true);
addEventListener('keydown', unlockChime, true);

function chime(kind = 'complete') {
  if (!chimeCtx || chimeCtx.state !== 'running') return;
  const now = chimeCtx.currentTime;
  const approval = kind === 'approval';
  if (approval) {
    if (now - lastApprovalChime < 0.5) return; // avoid layering parallel approval prompts
    lastApprovalChime = now;
  }
  const notes = approval ? [587.33, 440] : [659.25, 880];
  for (const [index, frequency] of notes.entries()) {
    const osc = chimeCtx.createOscillator();
    const gain = chimeCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = frequency;
    const t = now + index * 0.13;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    osc.connect(gain).connect(chimeCtx.destination);
    osc.start(t);
    osc.stop(t + 0.5);
  }
}

export { $, chime, closeLightbox, dismiss, esc, ext, firstLine, fmtTok, lbStep, md, notify, openLightbox, placeNotices, pretty, toast, uid };
