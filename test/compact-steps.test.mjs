/* Compact thinking + tool calls (Display → Compact thinking & tool calls).
   The reasoning, tool cards and the run fold must render as flat one-line rows
   — no boxes, ~12px, chevron at the row's right edge, content indented off a
   rail — and the setting must switch back to the old cards, live.
   Same production path as tool-order.test.mjs: paced SSE provider that streams
   reasoning, text, a tool call, then the answer.
   Run: node test/compact-steps.test.mjs */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = Number(process.env.COMPACT_PORT || 8127);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-compact-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const ROUND1 = [
  { reasoning_content: 'the user is asking about the flags ' },
  { reasoning_content: 'so i should call the tool ' },
  { tool_calls: [{ index: 0, id: 'call_c1', type: 'function', function: { name: 'alarm__list', arguments: '' } }] },
  { tool_calls: [{ index: 0, function: { arguments: '{"filter":"all"}' } }] },
  { finish_reason: 'tool_calls' },
];
const ROUND2 = [{ content: 'the flags are listed ' }, { finish_reason: 'stop' }];
let hits = 0;
const provider = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'cmp-mock' }] }));
  }
  if (!req.url.endsWith('/chat/completions')) { // tokenizer probe: nothing to stream
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'no tokenizer here' } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const queue = (hits++ === 0 ? ROUND1 : ROUND2).slice();
  const t = setInterval(() => {
    if (queue.length) sse(res, { choices: [{ delta: queue.shift() }] });
    else { clearInterval(t); res.end('data: [DONE]\n\n'); }
  }, 30);
  req.on('close', () => clearInterval(t));
});

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT, AIUI_DATA: TMP, AIUI_MCP: path.join(TMP, 'mcp.json'), AIUI_PROVIDERS: path.join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (c) => (log += c));
srv.stderr.on('data', (c) => (log += c));

const browser = await chromium.launch();
try {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not yet */ }
    if (!up) await sleep(250);
  }
  if (!up) { console.error('server never came up:\n' + log); process.exit(1); }
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const provPort = provider.address().port;

  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: 'cmp', providers: [{ id: 'cmp', name: 'Compact mock', preset: 'custom', baseUrl: `http://127.0.0.1:${provPort}/v1`, apiKey: 'k', model: 'cmp-mock', useProxy: true, models: [], supportsTools: true, supportsVision: false, supportsAudio: false }] }),
  });

  const ctx = await browser.newContext({ viewport: { width: 1000, height: 640 } });
  await ctx.addInitScript(() => localStorage.setItem('aiui.hello', '1')); // no welcome modal over the UI
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  await page.fill('#input', 'what flags are on?');
  await page.click('#btnSend');
  await page.waitForFunction(() => !document.querySelector('.btnStop:not(.hidden)') && document.querySelector('.msg.assistant .run'), null, { timeout: 60000 });
  await sleep(300); // debounced save + final repaint
  await page.waitForFunction(() => !!document.querySelector('.msg.assistant .run .tool-item'), null, { timeout: 20000 });

  /* The fold, its reasoning and the tool card inside it, measured flat. */
  const flat = () => page.evaluate(() => {
    const px = (el, p) => getComputedStyle(el).getPropertyValue(p);
    const run = document.querySelector('.msg.assistant .run');
    const sum = run.querySelector(':scope > summary');
    const think = run.querySelector('.thinking');
    const tool = run.querySelector('.tool-item');
    const item = tool.querySelector(':scope > summary');
    const code = item.querySelector('code');
    const chevron = getComputedStyle(sum, '::after').content;
    return {
      compactClass: document.documentElement.classList.contains('compact-steps'),
      rowHeight: Math.round(sum.getBoundingClientRect().height),
      chevron,
      run: { border: px(run, 'border-top-width'), bg: px(run, 'background-color'), font: px(sum, 'font-size') },
      think: think ? { border: px(think, 'border-top-width'), bg: px(think, 'background-color') } : null,
      tool: { border: px(tool, 'border-top-width'), bg: px(tool, 'background-color'), font: px(item, 'font-size') },
      chip: {
        bg: px(code, 'background-color'), border: px(code, 'border-top-width'),
        ws: px(code, 'white-space'), of: px(code, 'overflow-x'), te: px(code, 'text-overflow'),
        h: Math.round(code.getBoundingClientRect().height),
      },
      rail: px(run.querySelector('.run-inner'), 'padding-left'),
    };
  });

  const f = await flat();
  f.compactClass ? ok('the flat mode class is on by default') : fail('html.compact-steps missing with the default settings');
  f.run.border === '0px' && f.run.bg === 'rgba(0, 0, 0, 0)'
    ? ok(`the run fold is flat (no border, no card: ${f.run.border} / ${f.run.bg})`)
    : fail(`the run fold kept its card (${f.run.border} / ${f.run.bg})`);
  f.run.font === '12px' ? ok(`the summary line is small (${f.run.font})`) : fail(`summary font is ${f.run.font}, expected 12px`);
  f.rowHeight > 0 && f.rowHeight <= 26
    ? ok(`the fold is a compact single line (${f.rowHeight}px tall)`)
    : fail(`the fold row is ${f.rowHeight}px tall, expected <= 26px`);
  f.chevron && f.chevron !== 'none' ? ok(`the disclosure chevron is drawn (${f.chevron})`) : fail('no chevron on the fold row');
  f.think && f.think.border === '0px' && f.think.bg === 'rgba(0, 0, 0, 0)'
    ? ok('the reasoning block renders flat too')
    : fail(`the thinking block kept its card (${JSON.stringify(f.think)})`);
  f.tool.border === '0px' && f.tool.bg === 'rgba(0, 0, 0, 0)' && f.tool.font === '12px'
    ? ok(`the tool call renders as a flat 12px row (${f.tool.font})`)
    : fail(`the tool card kept its card (${JSON.stringify(f.tool)})`);
  f.chip.bg === 'rgba(0, 0, 0, 0)' && f.chip.border === '0px' && f.chip.ws === 'nowrap' && f.chip.h <= 20
    ? ok(`the tool name is a plain single-line label (${f.chip.h}px tall, no box)`)
    : fail(`the tool name is not a plain single-line label (${JSON.stringify(f.chip)})`);
  // A long MCP-style tool name must stay on one line, and abbreviate with an
  // ellipsis once it runs out of room (proven by shrinking the row).
  const longName = await page.evaluate(() => {
    const item = document.querySelector('.msg.assistant .run .tool-item');
    const sum = item.querySelector(':scope > summary');
    const code = sum.querySelector('code');
    code.textContent = 'my-mcp__personal_memory_list_paths';
    const wide = { h: Math.round(code.getBoundingClientRect().height), rowH: Math.round(sum.getBoundingClientRect().height) };
    code.style.maxWidth = '140px';
    const narrow = { h: Math.round(code.getBoundingClientRect().height), clipped: code.scrollWidth > code.clientWidth + 1 };
    code.style.maxWidth = '';
    return { wide, narrow };
  });
  (longName.wide.h <= 22 && longName.wide.rowH <= 28 && longName.narrow.h <= 22 && longName.narrow.clipped)
    ? ok(`a long tool name stays on one line (row ${longName.wide.rowH}px) and ellipsises when short of room`)
    : fail(`a long tool name did not stay on one line (${JSON.stringify(longName)})`);
  parseFloat(f.rail) >= 10 ? ok(`the opened content hangs off a rail (${f.rail} inset)`) : fail(`.run-inner inset is ${f.rail}`);

  // opened: the reasoning and the args inside are the smaller text, still readable
  await page.click('.msg.assistant .run > summary');
  await page.click('.msg.assistant .run .tool-item > summary');
  await sleep(150);
  const opened = await page.evaluate(() => {
    const px = (el, p) => getComputedStyle(el).getPropertyValue(p);
    const pre = document.querySelector('.msg.assistant .run .tool-item .kv pre');
    const th = document.querySelector('.msg.assistant .run .thinking');
    return {
      toolOpen: !!document.querySelector('.msg.assistant .run .tool-item[open]'),
      preFont: pre ? px(pre, 'font-size') : null,
      preMax: pre ? px(pre, 'max-height') : null,
      thinkOpen: th?.open,
    };
  });
  opened.toolOpen ? ok('a flat row opens on click') : fail('clicking the flat tool row did not open it');
  opened.preFont === '11.5px' && opened.preMax === '220px'
    ? ok(`the payload text shrank with it (${opened.preFont}, capped at ${opened.preMax})`)
    : fail(`payload text is ${opened.preFont} / ${opened.preMax}, expected 11.5px / 220px`);

  // the state badge reads as faint trailing text, not a pill; the red error pill is untouched.
  const badge = await page.evaluate(() => {
    const b = document.querySelector('.msg.assistant .run .tool-name .badge:not(.err)');
    const cs = getComputedStyle(b);
    return { text: b.textContent.trim(), bg: cs.backgroundColor, border: cs.borderTopColor };
  });
  const clear = (v) => /transparent|rgba\(0, 0, 0, 0\)/.test(v);
  badge.text === 'ok' && clear(badge.bg) && clear(badge.border)
    ? ok('a passing tool row marks its state as plain text')
    : fail(`the state badge is still a pill (${JSON.stringify(badge)})`);

  // light theme: the rows are painted from the light tokens, so they stay readable.
  const light = await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    // computed colours normalise oklch percentages, so compare against probe elements
    const probe = (v) => {
      const el = document.createElement('span');
      el.style.color = `var(--${v})`;
      el.hidden = true;
      document.getElementById('thread').appendChild(el);
      const c = getComputedStyle(el).color;
      el.remove();
      return c;
    };
    const sum = document.querySelector('.msg.assistant .run > summary');
    const out = {
      label: getComputedStyle(sum.querySelector('.tlabel')).color,
      muted: probe('muted-fg'),
      chevron: getComputedStyle(sum, '::after').color,
      faint: probe('fg-faint'),
    };
    document.documentElement.dataset.theme = 'dark';
    return out;
  });
  light.label === light.muted && light.chevron === light.faint
    ? ok('light theme paints the rows from the light tokens')
    : fail(`light theme colours are ${JSON.stringify(light)}`);

  // the setting switches it off: the cards come straight back, no reload
  await page.evaluate(() => {
    document.getElementById('openSettings').click();
    const box = document.getElementById('compactSteps');
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('closeSettings').click();
  });
  await sleep(300);
  const cards = await page.evaluate(() => {
    const px = (el, p) => getComputedStyle(el).getPropertyValue(p);
    const run = document.querySelector('.msg.assistant .run');
    const tool = document.querySelector('.msg.assistant .run .tool-item, .msg.assistant .tool-item');
    return {
      compactClass: document.documentElement.classList.contains('compact-steps'),
      runBorder: px(run, 'border-top-width'),
      toolBorder: tool ? px(tool, 'border-top-width') : null,
      font: px(run.querySelector(':scope > summary'), 'font-size'),
      stored: JSON.parse(localStorage.getItem('aiui.settings') || '{}').compactSteps,
    };
  });
  !cards.compactClass ? ok('unchecking the setting drops html.compact-steps') : fail('html.compact-steps still set after unchecking');
  cards.stored === false ? ok('the setting was persisted') : fail(`compactSteps stored as ${JSON.stringify(cards.stored)}`);
  parseFloat(cards.runBorder) > 0 && parseFloat(cards.toolBorder) > 0 && cards.font === '13px'
    ? ok(`re-rendered with the cards back (${cards.runBorder} border, ${cards.font} label)`)
    : fail(`the cards did not come back (run ${cards.runBorder}, tool ${cards.toolBorder}, font ${cards.font})`);
  errors.length ? fail('page errors: ' + errors.join(' | ')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  provider.close();
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
