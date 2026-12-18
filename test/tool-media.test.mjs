/* The bug this covers: a tool that returned media used to hand the model a
   "[image image/png 128744 bytes]" note and throw the bytes away, so nothing
   was ever shown and nothing could be referred back to. In a real browser page,
   this drives the production path (js/mcp.js callTool → js/media.js) with a
   tool result carrying text + image + audio, and asserts the bytes land in the
   browser's media store, the chat gets metadata-only references, the reference
   survives a reload, and deleting the chat takes the media with it.
   Run: node test/tool-media.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.MEDIA_PORT || 5179);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-media-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', (c) => (slog += c));
srv.stderr.on('data', (c) => (slog += c));

/* A 1×1 PNG and a whisper of a WAV: real files, small enough to keep in the test. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';

const browser = await chromium.launch();
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/api/mcp`)).ok) break; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error('server died:\n' + slog);
    await new Promise((r) => setTimeout(r, 250));
  }

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  const first = await page.evaluate(async ({ png, wav }) => {
    const mcp = await import('/js/mcp.js');
    const media = await import('/js/media.js');
    const { md } = await import('/js/util.js');
    const sid = 'node-media-test-' + Date.now();

    // A tool that is not installed anywhere: only its record in the tool list
    // matters, because callTool fetches /api/mcp/<serverId>/call and we stub
    // that reply with the shape an MCP server really sends (base64 parts).
    mcp.mcpTools.push({ serverId: 'stub', mcpName: 'poster', function: { name: 'stub__poster' } });
    const real = window.fetch;
    const b64 = (url) => String(url).split(',')[1];
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/mcp/stub/call')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            result: {
              isError: false,
              content: [
                { type: 'text', text: 'the poster is ready' },
                { type: 'image', mimeType: 'image/png', data: b64(png) },
                { type: 'audio', mimeType: 'audio/wav', data: b64(wav) },
              ],
            },
          }),
        };
      }
      return real(url, opts);
    };
    let res;
    try {
      res = await mcp.callTool({ id: 't1', name: 'stub__poster', args: '{}' }, null, sid);
    } finally { window.fetch = real; }

    const audioRef = (res.media || []).find((m) => m.kind === 'audio');
    const rec = audioRef ? await media.mediaGet(audioRef.id) : null;

    // render the reference line the model would quote back, the way the thread does
    const html = md('Look: [poster.png](' + (res.media?.[0] ? 'aiui-media://' + res.media[0].id : 'aiui-media://x') + ')');

    return {
      content: String(res.content || ''),
      images: (res.images || []).map((u) => u.slice(0, 22)),
      media: res.media || [],
      storedDataUrl: String(rec?.dataUrl || '').slice(0, 22),
      storedBytes: rec?.bytes ?? 0,
      html,
      sid,
      ids: (res.media || []).map((m) => m.id),
      line: rec ? media.mediaLine(rec) : '',
      icon: media.mediaIcon('audio'),
    };
  }, { png: PNG, wav: WAV });

  const pngRef = first.media.find((m) => m.kind === 'image');
  const wavRef = first.media.find((m) => m.kind === 'audio');
  const raw = first.content + JSON.stringify(first.media);

  ok('text part still reaches the model', first.content.includes('the poster is ready'));
  ok('image part is no longer a discarded placeholder', !/\[image image\/png \d+ bytes\]/.test(first.content));
  ok('image part becomes an inline-image reference line', !!pngRef && first.content.includes(`![${pngRef.name}](aiui-media://${pngRef.id})`) && /\[image \S+ image\/png/.test(first.content));
  ok('audio part becomes an inline-player reference line', !!wavRef && first.content.includes(`![${wavRef.name}](aiui-media://${wavRef.id})`));
  ok('the model is told to use markdown for images', /put this exact markdown image in your reply/i.test(first.content));
  ok('the model is told the audio displays inline', wavRef && first.content.includes(`![${wavRef.name}]`) && /it displays right in the answer/.test(first.content));
  ok('the model is told b64(…) gets the bytes for another tool', /b64\(aiui-media:\/\//i.test(first.content));
  ok('image data URL still returned for vision + the card', first.images.length === 1 && first.images[0].startsWith('data:image/png'));
  ok('references carry no bytes', first.media.length === 2 && !raw.includes('dataUrl') && !/[A-Za-z0-9+/]{100}/.test(raw) && first.media.every((m) => typeof m.bytes === 'number' && m.id && m.mime && m.name));
  ok('bytes round-trip out of the store', first.storedDataUrl.startsWith('data:audio/wav') && first.storedBytes > 0);
  ok('reference line renders as a clickable link', first.html.includes('data-media="' + pngRef.id + '"') && first.html.includes('png'));

  /* The tool card is what the user actually sees. Seed a finished turn the way
     chat.js leaves one behind (rounds → calls) and let the real renderer paint
     it — same code path a reopened chat takes. */
  const paint = () => page.evaluate(async (media) => {
    const s = await import('/js/state.js');
    if (!s.settings.agents.length) {
      const { normalizeAgentSettings } = await import('/js/agents.mjs');
      Object.assign(s.settings, normalizeAgentSettings({ ...s.settings, agents: [{ id: 'test', name: 'Test' }], defaultAgentId: 'test' }));
    }
    if (!s.chat()) s.startChat();
    const call = { id: 'c1', name: 'stub__poster', args: '{}', result: 'the poster is ready', media };
    s.chat().messages = [
      { role: 'user', content: 'make me noise', ts: Date.now(), id: 'u1' },
      { role: 'assistant', content: 'done', ts: Date.now(), id: 'a1', toolCalls: [call], rounds: [{ text: 'done', think: '', calls: [call] }] },
    ];
    s.saveChats();
    const { renderThread } = await import('/js/render.js');
    renderThread();
    await new Promise((r) => setTimeout(r, 800));
    const row = document.querySelector('.tool-media');
    return {
      rowCount: document.querySelectorAll('.tool-media').length,
      slots: row ? row.querySelectorAll('.media-slot').length : 0,
      audioSrc: row?.querySelector('audio')?.getAttribute('src') || '',
      audioPlaying: !!row?.querySelector('audio')?.controls,
      chip: row?.querySelector('.file-chip')?.textContent.trim() || '',
      imgs: row ? row.querySelectorAll('img').length : 0,
    };
  }, first.media);
  const card = await paint();
  ok('one media row for the call', card.rowCount === 1 && card.slots === first.media.filter((m) => m.kind !== 'image').length, JSON.stringify(card));
  ok('audio plays inside the card', card.audioSrc.startsWith('blob:') && card.audioPlaying, JSON.stringify(card));
  ok('images stay out of the media row', card.imgs === 0);
  const uninterrupted = await page.evaluate(async () => {
    const { chat } = await import('/js/state.js');
    const { renderThread } = await import('/js/render.js');
    const player = document.querySelector('.tool-media audio');
    // The metadata fixture has no samples. Give it two seconds of silence.
    const bytes = new Uint8Array(44 + 176400);
    bytes.set(Uint8Array.from(atob('UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA='), c => c.charCodeAt(0)));
    const header = new DataView(bytes.buffer);
    header.setUint32(4, bytes.length - 8, true);
    header.setUint32(40, bytes.length - 44, true);
    player.src = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    player.muted = true;
    await player.play();
    let paused = false;
    player.onpause = () => { paused = true; };
    chat().messages.push({ role: 'user', content: 'next', id: 'u2', ts: Date.now() });
    renderThread();
    renderThread();
    await new Promise(resolve => setTimeout(resolve, 150));
    const playing = player === document.querySelector('.tool-media audio') && !paused && !player.paused && player.currentTime > 0;
    player.pause();
    URL.revokeObjectURL(player.src);
    chat().messages.pop();
    return playing;
  });
  ok('sending another message keeps the tool player running', uninterrupted);

  /* A server that mislabels its parts: a video handed over as `type: 'image'` used
     to be stored as a picture — the model got an image line, and the tool card
     painted an <img> of undecodable bytes (the "rendered canvas" alt text)
     instead of a player. The mime decides what a part is; the declared type only
     fills in when the mime says nothing. */
  const miscased = await page.evaluate(async ({ png, wav, sid }) => {
    const mcp = await import('/js/mcp.js');
    mcp.mcpTools.push({ serverId: 'stub', mcpName: 'poster', function: { name: 'stub__poster' } });
    const real = window.fetch;
    const b64 = (url) => String(url).split(',')[1];
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/mcp/stub/call')) {
        return { ok: true, status: 200, json: async () => ({ result: { isError: false, content: [
          { type: 'image', mimeType: 'video/mp4', data: b64(wav) },
          { type: 'resource', resource: { uri: 'https://cdn.example/clip.webm', mimeType: 'video/webm', blob: b64(wav) } },
          { type: 'image', data: b64(png) },
        ] } }) };
      }
      return real(url, opts);
    };
    let res;
    try {
      res = await mcp.callTool({ id: 't3', name: 'stub__poster', args: '{}' }, null, sid);
    } finally { window.fetch = real; }
    const kinds = (res.media || []).map((m) => m.kind);
    const vidRef = (res.media || []).find((m) => m.kind === 'video');
    let painted = null;
    if (vidRef) {
      const call = { id: 'c9', name: 'stub__poster', args: '{}', result: 'clip is ready', media: [vidRef] };
      const s = await import('/js/state.js');
      if (!s.chat()) s.startChat();
      s.chat().messages = [
        { role: 'user', content: 'make a clip', ts: Date.now(), id: 'u9' },
        { role: 'assistant', content: 'done', ts: Date.now(), id: 'a9', toolCalls: [call], rounds: [{ text: 'done', think: '', calls: [call] }] },
      ];
      s.saveChats();
      const { renderThread } = await import('/js/render.js');
      renderThread();
      await new Promise((r) => setTimeout(r, 800));
      const row = document.querySelector('.tool-media');
      const player = row?.querySelector('video');
      painted = {
        row: !!row,
        player: !!player,
        controls: !!player?.controls,
        src: String(player?.getAttribute('src') || '').slice(0, 5),
        brokenImgs: [...(row?.querySelectorAll('img') || [])].length,
      };
    }
    return { kinds, images: (res.images || []).length, content: String(res.content || ''), painted };
  }, { png: PNG, wav: WAV, sid: first.sid });
  ok('a video mislabeled as an image part is stored as a video', miscased.kinds[0] === 'video' && miscased.images === 1, JSON.stringify(miscased.kinds));
  ok('a video resource with a video mime stays a video', miscased.kinds[1] === 'video' && miscased.kinds[2] === 'image', JSON.stringify(miscased.kinds));
  ok('a mime-less image part keeps the declared type', miscased.kinds[2] === 'image');
  ok('the video shows as a player, not a broken img', miscased.painted && miscased.painted.row && miscased.painted.player && miscased.painted.controls && miscased.painted.src === 'blob:' && miscased.painted.brokenImgs === 0, JSON.stringify(miscased.painted));

  /* Undecodable bytes used to ride inline as image parts: the provider decodes
     them with its own toolkit (PIL refused the SVG with "cannot identify image
     file"), silently dropped the part, and the prompt divergence rode every
     replayed turn — the prefix cache missed and the model re-prefilled the
     whole conversation each time. Now only what this browser decodes rides
     inline; SVG and corrupt bytes stay a stored reference the model can quote.
     A GIF decodes here and in PIL, so it keeps riding inline. */
  const gate = await page.evaluate(async (sid) => {
    const mcp = await import('/js/mcp.js');
    mcp.mcpTools.push({ serverId: 'stub', mcpName: 'poster', function: { name: 'stub__poster' } });
    const real = window.fetch;
    const SVG = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    const BROKEN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='.slice(0, 60);
    const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/mcp/stub/call')) {
        return { ok: true, status: 200, json: async () => ({ result: { isError: false, content: [
          { type: 'image', mimeType: 'image/svg+xml', data: SVG.split(',')[1] },
          { type: 'image', mimeType: 'image/png', data: BROKEN.split(',')[1] },
          { type: 'image', mimeType: 'image/gif', data: GIF.split(',')[1] },
        ] } }) };
      }
      return real(url, opts);
    };
    let res;
    try {
      res = await mcp.callTool({ id: 't4', name: 'stub__poster', args: '{}' }, null, sid);
    } finally { window.fetch = real; }
    return {
      images: res.images || [],
      mediaKinds: (res.media || []).map((m) => m.kind),
      content: String(res.content || ''),
      svg: SVG, broken: BROKEN,
    };
  }, first.sid);
  ok('SVG and corrupt bytes no longer ride inline as image parts',
    gate.images.length === 1 && !gate.images.includes(gate.svg) && !gate.images.includes(gate.broken), JSON.stringify(gate.images.map((u) => u.slice(0, 24))));
  ok('a GIF (decodable here and in PIL) keeps riding inline', gate.images[0]?.startsWith('data:image/gif'));
  ok('all three parts are still stored and referenced for the model to quote',
    gate.mediaKinds.length === 3 && gate.mediaKinds.every((k) => k === 'image') && gate.content.includes('aiui-media://'), JSON.stringify(gate.content.slice(0, 400)));

  // Persistence is the whole point: a reload must find the same record.
  await page.reload({ waitUntil: 'domcontentloaded' });
  const after = await page.evaluate(async (id) => {
    const media = await import('/js/media.js');
    const rec = await media.mediaGet(id);
    return { dataUrl: String(rec?.dataUrl || '').slice(0, 22), openable: !!rec };
  }, first.ids[1]);
  ok('media survives a reload', after.openable && after.dataUrl.startsWith('data:audio/wav'));
  const card2 = await paint();
  ok('audio plays again after a reload', card2.rowCount === 1 && card2.audioSrc.startsWith('blob:'), JSON.stringify(card2));

  /* A tool that asks for base64 gets real bytes: the b64(aiui-media://…) the
     model puts in its arguments is expanded at submit time — the whole value or
     inside a larger string, at any depth. */
  const b64pass = await page.evaluate(async ({ png, id, sid }) => {
    const mcp = await import('/js/mcp.js');
    mcp.mcpTools.push({ serverId: 'stub', mcpName: 'poster', function: { name: 'stub__poster' } });   // the reload above reset the module's tool list
    const real = window.fetch;
    let body = null;
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/mcp/stub/call')) {
        body = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }) };
      }
      return real(url, opts);
    };
    let res;
    try {
      res = await mcp.callTool({ id: 't2', name: 'stub__poster', args: JSON.stringify({
        image: 'b64(aiui-media://' + id + ')',
        wrapped: 'prefix b64( aiui-media://' + id + ' ) suffix',
        nested: { deep: ['b64(aiui-media://' + id + ')'] },
        plain: 'not a media call',
      }) }, null, sid);
    } finally { window.fetch = real; }
    const a = (body && body.arguments) || {};
    const want = String(png).split(',')[1];
    return {
      exact: a.image === want,
      wrapped: a.wrapped === 'prefix ' + want + ' suffix',
      nested: Array.isArray(a.nested?.deep) && a.nested.deep[0] === want,
      plain: a.plain === 'not a media call',
      content: String(res.content || ''),
    };
  }, { png: PNG, id: first.ids[0], sid: first.sid });
  ok('b64(aiui-media://…) in an argument resolves to the base64', b64pass.exact, JSON.stringify(b64pass));
  ok('b64(…) resolves inside a larger string and nested structures', b64pass.wrapped && b64pass.nested, JSON.stringify(b64pass));
  ok('arguments without the shorthand pass through untouched', b64pass.plain && b64pass.content === 'ok');

  /* A user upload joins the same store: the send path stores pending
     attachments and keeps refs on the user message, and buildMessages turns
     those refs into the same reference lines a tool result gets — so the model
     can reach the upload by aiui-media:// link, including via b64(…). */
  const upload = await page.evaluate(async ({ png, sid }) => {
    const context = await import('/js/context.js');
    const media = await import('/js/media.js');
    const shot = { id: 'u1', name: 'my shot.png', mime: 'image/png', kind: 'image', format: 'png', dataUrl: png };
    const stored = await media.mediaPutAll([
      shot,
      { id: 'u2', name: 'notes.txt', mime: 'text/plain', kind: 'text', format: 'txt', dataUrl: '', text: 'plain text' },
    ], { chatId: sid, src: 'user' });
    const refs = stored.filter(Boolean).map((rec) => media.mediaRef(rec));
    const req = context.buildMessages({ messages: [{ role: 'user', content: 'what is this', files: [shot], media: refs }] });
    const text = JSON.stringify(req);
    return {
      refs: refs.length,
      noTextRef: refs.every((r) => r.mime !== 'text/plain'),
      bytes: (await media.mediaGet(refs[0]?.id || ''))?.dataUrl || '',
      line: text.includes('aiui-media://') && text.includes('b64(aiui-media://'),
      inline: text.includes('image_url'),
    };
  }, { png: PNG, sid: first.sid });
  ok('a user upload joins the media store with a reference', upload.refs === 1 && upload.noTextRef && upload.bytes.startsWith('data:image/png'), JSON.stringify(upload));
  ok('the request carries the upload inline and as a b64-ready link', upload.inline && upload.line, JSON.stringify(upload));

  /* An attached video used to vanish for the model: buildMessages handled
     text/image/audio/pdf files and silently skipped kind:'video' — the model
     never saw anything. Now a video rides as a description line plus its
     attach-time frames (attachments.js grabs them) as plain image parts; a
     frame-less video still gets the description so the model at least knows
     the attachment exists. */
  const video = await page.evaluate(async ({ png, mockBase }) => {
    const context = await import('/js/context.js');
    // a vision-capable provider, like state.js's capsOf would resolve for a
    // vision model: without it the frames ride only for vision models
    const p = { id: 'pc', preset: 'custom', baseUrl: `${mockBase}/v1`, apiKey: 'k', useProxy: true, model: 'mock-vision', supportsVision: true, models: [] };
    const mk = (over) => ({ id: 'v1', name: 'clip.mp4', mime: 'video/mp4', kind: 'video', format: 'mp4', dataUrl: png, ...over });
    const frame = () => png; // the frame payload shape is what matters here, not its pixels
    const withFrames = mk({ duration: 12, frames: [frame(), frame(), frame(), frame()], frameTimes: [0, 3, 6, 9] });
    const bare = mk({ frames: [], frameTimes: [] });
    const build = (files) => context.buildMessages({ messages: [{ role: 'user', content: 'watch this', files }] }, p);
    const req = build([withFrames]);
    const last = req[req.length - 1];
    const part = Array.isArray(last.content) ? last.content : [];
    const texts = part.filter((x) => x.type === 'text').map((x) => x.text);
    const imgs = part.filter((x) => x.type === 'image_url');
    const bareLast = build([bare]).at(-1);
    const bareParts = Array.isArray(bareLast.content) ? bareLast.content : [{ type: 'text', text: bareLast.content }];
    return {
      desc: texts.some((t) => t.startsWith('[Video: clip.mp4') && t.includes('0s, 3s, 6s, 9s')),
      imgs: imgs.length,
      bareDesc: bareParts.some((x) => x.type === 'text' && String(x.text).includes('[Video: clip.mp4')),
      bareImgs: bareParts.filter((x) => x.type === 'image_url').length,
    };
  }, { png: PNG, mockBase: BASE });
  ok('an attached video reaches the model as a description plus its frames', video.desc && video.imgs === 4, JSON.stringify(video));
  ok('a video without frames still gets a description line', video.bareDesc && video.bareImgs === 0, JSON.stringify(video));

  /* Dense per-second sampling (settings.videoFps) would list hundreds of
     timestamps on the description line of every replayed turn — past a dozen
     frames the line describes the sampling rhythm instead. */
  const dense = await page.evaluate(async ({ png, mockBase }) => {
    const context = await import('/js/context.js');
    const p = { id: 'pc', preset: 'custom', baseUrl: `${mockBase}/v1`, apiKey: 'k', useProxy: true, model: 'mock-vision', supportsVision: true, models: [] };
    const times = Array.from({ length: 480 }, (_, i) => Math.round(i * 25) / 100);
    const req = context.buildMessages({ messages: [{ role: 'user', content: 'watch this', files: [{ id: 'v1', name: 'long.mp4', mime: 'video/mp4', kind: 'video', format: 'mp4', dataUrl: png, duration: 120, frames: times.map(() => png), frameTimes: times }] }] }, p);
    const parts = Array.isArray(req.at(-1).content) ? req.at(-1).content : [];
    const text = String(parts.find((x) => x.type === 'text' && String(x.text).startsWith('[Video:'))?.text || '');
    return { imgs: parts.filter((x) => x.type === 'image_url').length, rhythm: text.includes('480 frames sampled every 0.25s from 0s to 119.75s'), noTimeList: !text.includes('0s, 0.3s, 0.5s') };
  }, { png: PNG, mockBase: BASE });
  ok('a densely sampled video describes its rhythm instead of listing every timestamp', dense.imgs === 480 && dense.rhythm && dense.noTimeList, JSON.stringify(dense));

  // A link the model quoted back has to be clickable and open the viewer.
  const lb = await page.evaluate(async (id) => {
    const { md } = await import('/js/util.js');
    const host = document.createElement('div');
    host.innerHTML = md('listen: [my sound](aiui-media://' + id + ')');
    document.body.appendChild(host);
    host.querySelector('a[data-media]').click();
    await new Promise((r) => setTimeout(r, 700));
    const box = document.getElementById('lightbox');
    return {
      open: !box.classList.contains('hidden'),
      tag: box.querySelector('#lbMedia > *')?.tagName || '',
      src: String(box.querySelector('#lbMedia > *')?.getAttribute('src') || '').slice(0, 5),
      imgHidden: document.getElementById('lbImg').hidden,
      posHidden: document.getElementById('lbPos').hidden,
      navHidden: document.getElementById('lbPrev').hidden && document.getElementById('lbNext').hidden,
    };
  }, first.ids[1]);
  ok('a quoted link opens the viewer with real audio', lb.open && lb.tag === 'AUDIO' && lb.src === 'blob:', JSON.stringify(lb));
  ok('the image pane steps aside for the viewer', lb.imgHidden);
  ok('a lone media item keeps the ‹ › buttons and the counter hidden', lb.posHidden && lb.navHidden, JSON.stringify(lb));

  /* The ‹ › tour: three pictures quoted in one answer make a three-stop tour.
     The buttons, the counter, the arrow keys and the wrap-around all have to
     follow the order the message shows the pictures in. */
  await page.evaluate(async ({ png, sid }) => {
    const media = await import('/js/media.js');
    const s = await import('/js/state.js');
    // three distinct pictures: the store dedupes identical bytes to one record
    const stored = await media.mediaPutAll(['a', 'b', 'c'].map((n) => ({ name: `${n}.png`, mime: 'image/png', kind: 'image', format: 'png', dataUrl: png + '00'.repeat(n.charCodeAt(0)) })), { chatId: sid, src: 'tool' });
    const refs = stored.filter(Boolean).map((r) => media.mediaRef(r));
    if (!s.chat()) s.startChat();
    const text = refs.map((r) => `![${r.name}](aiui-media://${r.id})`).join(' ');
    s.chat().messages = [
      { role: 'user', content: 'show me all three', ts: Date.now(), id: 'nu1', files: [] },
      { role: 'assistant', ts: Date.now(), id: 'na1', content: text, toolCalls: [], rounds: [{ text, think: '', calls: [] }] },
    ];
    s.saveChats();
  }, { png: PNG, sid: first.sid });
  const tour = await page.evaluate(async () => {
    const { renderThread } = await import('/js/render.js');
    const { closeLightbox } = await import('/js/util.js');
    closeLightbox();
    renderThread();
    await new Promise((r) => setTimeout(r, 800));
    const read = () => ({
      pos: document.getElementById('lbPos').textContent,
      alt: document.getElementById('lbImg').alt,
      posHidden: document.getElementById('lbPos').hidden,
      navHidden: document.getElementById('lbPrev').hidden && document.getElementById('lbNext').hidden,
    });
    const imgs = document.querySelectorAll('.msg img.md-img');
    imgs[0].click();
    await new Promise((r) => setTimeout(r, 400));
    const first = read();
    document.getElementById('lbNext').click();
    await new Promise((r) => setTimeout(r, 400));
    const afterNext = read();
    // the arrows drive the same tour while the viewer is open — and wrap at the ends
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await new Promise((r) => setTimeout(r, 400));
    const afterRight = read();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await new Promise((r) => setTimeout(r, 400));
    const wrappedRight = read();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    await new Promise((r) => setTimeout(r, 400));
    const wrappedLeft = read();
    closeLightbox();
    return { found: imgs.length, first, afterNext, afterRight, wrappedRight, wrappedLeft };
  });
  ok('three quoted pictures render and the first opens as stop 1 of a tour',
    tour.found === 3 && tour.first.pos === '1 / 3' && tour.first.alt === 'a.png' && !tour.first.posHidden && !tour.first.navHidden, JSON.stringify(tour));
  ok('the › button steps to the next picture and the counter follows',
    tour.afterNext.pos === '2 / 3' && tour.afterNext.alt === 'b.png', JSON.stringify(tour.afterNext));
  ok('the arrow keys drive the tour and it wraps at both ends',
    tour.afterRight.pos === '3 / 3' && tour.afterRight.alt === 'c.png'
      && tour.wrappedRight.pos === '1 / 3' && tour.wrappedRight.alt === 'a.png'
      && tour.wrappedLeft.pos === '3 / 3' && tour.wrappedLeft.alt === 'c.png',
    JSON.stringify({ afterRight: tour.afterRight, wrappedRight: tour.wrappedRight, wrappedLeft: tour.wrappedLeft }));

  // Back to the tool-chat, so the delete checks below delete the right media.
  // The rounds carry the call (the renderer paints `rounds[].calls`), or no
  // tool card — and no media row — would show at all.
  const restore = { id: 'c1', name: 'stub__poster', args: '{}', result: 'the poster is ready', media: JSON.parse(JSON.stringify(first.media)) };
  await page.evaluate(async (messages) => {
    const s = await import('/js/state.js');
    s.chat().messages = messages;
    s.saveChats();
    const { renderThread } = await import('/js/render.js');
    renderThread();
  }, [{ role: 'user', content: 'make me noise', ts: Date.now(), id: 'u1' },
    { role: 'assistant', content: 'done', ts: Date.now(), id: 'a1', toolCalls: [restore], rounds: [{ text: 'done', think: '', calls: [restore] }] }]);

  // An image quoted back as markdown is shown inline — the whole point of the
  // instruction the tool result gives the model.
  const inline = await page.evaluate(async (id) => {
    const { md, closeLightbox } = await import('/js/util.js');
    closeLightbox();
    const host = document.createElement('div');
    host.id = 'md-media-host';
    host.innerHTML = md('here: ![poster.png](aiui-media://' + id + ')');
    document.body.appendChild(host);
    await new Promise((r) => setTimeout(r, 700));
    const img = host.querySelector('img.md-img');
    img?.click();
    await new Promise((r) => setTimeout(r, 500));
    const box = document.getElementById('lightbox');
    const out = {
      found: !!img,
      env: String(img?.getAttribute('src') || '').slice(0, 5),
      alt: img?.alt || '',
      open: !box.classList.contains('hidden'),
      viewer: String(document.getElementById('lbImg').getAttribute('src') || '').slice(0, 5),
    };
    closeLightbox();
    host.remove();
    return out;
  }, first.ids[0]);
  ok('a quoted markdown image fills in from the store', inline.found && inline.env === 'blob:' && inline.alt === 'poster.png', JSON.stringify(inline));
  ok('clicking the inline image opens it full size', inline.open && inline.viewer === 'data:', JSON.stringify(inline));

  // The same spelling quoted for the audio part plays right in the answer — no
  // link to click through, a real player where the picture would sit.
  const inlineAudio = await page.evaluate(async (id) => {
    const { md } = await import('/js/util.js');
    const host = document.createElement('div');
    host.id = 'md-audio-host';
    host.innerHTML = md('here: ![tool-audio.wav](aiui-media://' + id + ')');
    document.body.appendChild(host);
    await new Promise((r) => setTimeout(r, 700));
    const a = host.querySelector('audio.md-media-player');
    const out = { found: !!a, controls: !!a?.controls, src: String(a?.getAttribute('src') || '').slice(0, 5), link: !!host.querySelector('a'), img: host.querySelectorAll('img').length };
    host.remove();
    return out;
  }, first.ids[1]);
  ok('a quoted sound plays inline in the answer', inlineAudio.found && inlineAudio.controls && inlineAudio.src === 'blob:' && !inlineAudio.link && inlineAudio.img === 0, JSON.stringify(inlineAudio));

  const ghost = await page.evaluate(async () => {
    const { md } = await import('/js/util.js');
    const host = document.createElement('div');
    host.innerHTML = md('![gone.png](aiui-media://nosuch123)');
    document.body.appendChild(host);
    await new Promise((r) => setTimeout(r, 600));
    const out = { imgs: host.querySelectorAll('img').length, gone: !!host.querySelector('.file-chip.gone'), text: host.textContent.trim() };
    host.remove();
    return out;
  });
  ok('a missing image says so instead of showing a broken picture', ghost.imgs === 0 && ghost.gone && /no longer stored/.test(ghost.text), JSON.stringify(ghost));

  // Deleting the chat must take its media with it (nothing orphaned in storage).
  const gone = await page.evaluate(async ({ sid, ids }) => {
    const media = await import('/js/media.js');
    await media.mediaDeleteChat(sid);
    const back = await Promise.all(ids.map((id) => media.mediaGet(id)));
    return back.every((rec) => !rec?.dataUrl);
  }, { sid: first.sid, ids: first.ids });
  ok('deleting the chat deletes its media', gone);

  const stale = await page.evaluate(async () => {
    const { renderThread } = await import('/js/render.js');
    renderThread();
    await new Promise((r) => setTimeout(r, 400));
    const chips = [...document.querySelectorAll('.tool-media .file-chip')];
    return { chips: chips.map((c) => c.textContent.trim()), allGone: chips.length > 0 && chips.every((c) => c.classList.contains('gone')) };
  });
  ok('a stale reference degrades to a plain chip', stale.allGone && stale.chips.length > 0, JSON.stringify(stale));
} finally {
  await browser.close();
  srv.kill();
}

console.log(failures ? `${failures} tool-media check(s) failed` : 'all tool-media checks passed');
process.exitCode = failures ? 1 : 0;
