/* Short-window sidebar: the chat list must stay a real, scrollable strip and
   every chat row / the footer must be reachable, in full panel and in the icon
   rail. Run: node test/sidebar-scroll.test.mjs */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = Number(process.env.SIDEBAR_PORT || 8128);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-sidebar-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT, AIUI_DATA: TMP, AIUI_MCP: path.join(TMP, 'mcp.json'), AIUI_PROVIDERS: path.join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (c) => (log += c));
srv.stderr.on('data', (c) => (log += c));

const browser = await chromium.launch();
const errors = [];
const ctx = await browser.newContext({ viewport: { width: 900, height: 468 } });
await ctx.addInitScript(() => { try { localStorage.setItem('aiui.hello', '1'); } catch {} });
const page = await ctx.newPage();
// The sidebar geometry test runs offline and does not need icon fonts or math rendering.
await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/(remixicon@4\.5\.0\/fonts\/remixicon\.css|katex@0\.16\.11\/dist\/katex\.min\.(css|js))$/, (route) =>
  route.fulfill({ contentType: route.request().resourceType() === 'script' ? 'application/javascript' : 'text/css', body: '' }));
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

let up = false;
for (let i = 0; i < 80 && !up; i++) {
  try { up = (await fetch(`${BASE}/api/mcp`)).ok; } catch {}
  if (!up) await sleep(250);
}
if (!up) { console.log('server log:\n' + log); fail('server did not start'); }

const geo = () =>
  page.evaluate(() => {
    const sb = document.getElementById('sidebar');
    const list = document.getElementById('chatList');
    const cs = getComputedStyle(sb);
    const rows = [...list.querySelectorAll('.chat-item')];
    const lb = list.getBoundingClientRect();
    const sbb = sb.getBoundingClientRect();
    const nav = document.querySelector('.side-nav').getBoundingClientRect();
    const foot = document.querySelector('.side-foot').getBoundingClientRect();
    const last = rows.length ? rows[rows.length - 1].getBoundingClientRect() : null;
    const r1 = (v) => Math.round(v * 10) / 10;
    return {
      h: window.innerHeight,
      sbW: r1(sbb.width),
      sbScroll: sb.scrollHeight - sb.clientHeight,
      sbBottom: r1(sbb.bottom),
      overflowX: cs.overflowX,
      overflowY: cs.overflowY,
      overscroll: cs.overscrollBehaviorY,
      gutter: cs.scrollbarGutter,
      listH: r1(lb.height),
      listBottom: r1(lb.bottom),
      listScroll: list.scrollHeight - list.clientHeight,
      listOverflowY: getComputedStyle(list).overflowY,
      listOpacity: getComputedStyle(list).opacity,
      navH: r1(nav.height),
      navBottom: r1(nav.bottom),
      footBottom: r1(foot.bottom),
      rows: rows.length,
      rowH: rows.length ? r1(rows[0].getBoundingClientRect().height) : 0,
      lastBottom: last ? r1(last.bottom) : 0,
    };
  });

const expand = async () => {
  if (await page.evaluate(() => document.getElementById('app').classList.contains('side-collapsed'))) {
    await page.locator('#sideToggle').click();
    await page.waitForFunction(() => !document.getElementById('app').classList.contains('side-collapsed'), null, { timeout: 4000 });
    await sleep(350);
  }
};
const collapse = async () => {
  if (!(await page.evaluate(() => document.getElementById('app').classList.contains('side-collapsed')))) {
    await page.locator('#sideToggle').click();
    await page.waitForFunction(() => document.getElementById('app').classList.contains('side-collapsed'), null, { timeout: 4000 });
    await sleep(350);
  }
};

await page.goto(`${BASE}/`);
await page.waitForSelector('#sidebar .nav-item');
await expand();

// 12 chats through the UI (rows land at ~43px, so the rail overflows 468px) and
// 14 more in a tall window, so the full panel list overflows too. The New-chat
// button only drafts now (a chat gets its id on first send), so the history is
// seeded directly.
const seedChats = async (n) => page.evaluate(async (count) => {
  const st = await import('/js/state.js');
  const { renderChatList } = await import('/js/render.js');
  for (let i = 0; i < count; i++) st.startChat();
  st.saveChats();
  renderChatList();
  return st.chats.length;
}, n);
await seedChats(12);
await sleep(300);
const MANY = 12;
await page.setViewportSize({ width: 900, height: 1000 });
await sleep(200);
await seedChats(14);
await sleep(300);
await page.setViewportSize({ width: 900, height: 468 });
await sleep(200);
const a = await geo();
if (a.rows < MANY + 14) fail(`expected >= ${MANY + 14} chat rows, got ${a.rows}`);
if (a.sbW < 200) fail(`sidebar not expanded: ${a.sbW}`);
// The nav keeps a readable height instead of being squashed by leftover space.
if (!(a.navH > 8 * 26 && a.navH < 8 * 46)) fail(`nav block height implausible: ${a.navH}px`);
// The chat list keeps a real strip that scrolls on its own.
if (a.listH < 60) fail(`chat list too short: ${a.listH}px`);
if (a.listH > 140) fail(`chat list too tall for a 468px window: ${a.listH}px`);
if (a.listOverflowY !== 'auto') fail(`chat list is not a scroll container: ${a.listOverflowY}`);
if (a.listScroll < 100) fail(`chat list has no inner scroll: ${a.listScroll}`);
if (!['auto', 'scroll'].includes(a.overflowY)) fail(`sidebar not scrollable: ${a.overflowY}`);
if (a.overflowX !== 'hidden') fail(`sidebar overflow-x changed: ${a.overflowX}`);
if (a.overscroll !== 'contain') fail(`overscroll-behavior-y: ${a.overscroll}`);
if (a.gutter !== 'stable') fail(`sidebar scrollbar-gutter: ${a.gutter}`);
// The squeezed chrome leaves the sidebar itself only a small scroll.
if (a.sbScroll > 180) fail(`sidebar overflow too large: ${a.sbScroll}px`);
// Every chat row is reachable: no rows are left clipped under the panel edge.
await page.evaluate(() => { document.getElementById('chatList').scrollTop = 1e6; });
await sleep(120);
const b = await geo();
if (b.lastBottom > b.listBottom + 1) fail(`last chat row clipped: bottom ${b.lastBottom} > list bottom ${b.listBottom}`);
// …and the footer at the bottom of the panel is reachable too.
await page.evaluate(() => { document.getElementById('sidebar').scrollTop = 1e6; });
await sleep(120);
const c = await geo();
if (c.footBottom > c.sbBottom + 1) fail(`footer clipped: bottom ${c.footBottom} > sidebar bottom ${c.sbBottom}`);
if (c.footBottom > c.h + 1) fail(`footer below the viewport: ${c.footBottom} > ${c.h}`);
ok(`468px: list ${a.listH}px with ${a.listScroll}px inner scroll, sidebar scroll ${a.sbScroll}px`);

// The last row is reachable and clickable.
const lastTitle = await page.evaluate(() => {
  const rows = document.querySelectorAll('#chatList .chat-item');
  return rows.length ? rows[rows.length - 1].querySelector('.t').textContent.trim() : '';
});
await page.evaluate(() => {
  const rows = document.querySelectorAll('#chatList .chat-item');
  rows[rows.length - 1].querySelector('.t').click();
});
await sleep(300);
const activeTitle = await page.inputValue('#chatTitle');
if (lastTitle && activeTitle !== lastTitle) fail(`clicking the last row opened "${activeTitle}", expected "${lastTitle}"`);
ok('last chat row reachable and clickable in a short window');

// Icon rail in the same short window: list hidden, no dead space to scroll.
await collapse();
const rail = await geo();
if (rail.sbW > 70) fail(`rail not collapsed: ${rail.sbW}px`);
if (rail.listOpacity !== '0') fail(`rail chat list visible: opacity ${rail.listOpacity}`);
if (rail.sbScroll > 6) fail(`rail has dead vertical scroll: ${rail.sbScroll}px`);
ok(`rail at 468px: ${rail.sbW}px wide, vertical overflow ${rail.sbScroll}`);
await expand();

// Tall window: the sidebar fits, so only the list scrolls.
await page.setViewportSize({ width: 900, height: 1000 });
await sleep(250);
const t = await geo();
if (t.sbScroll > 0) fail(`sidebar scrolls in a tall window: ${t.sbScroll}px`);
if (t.rows < 11) fail(`tall window lost rows: ${t.rows}`);
ok(`1000px: sidebar overflow ${t.sbScroll}, list ${t.listH}px fits ${t.rows} rows`);

// The rail is a scroll container, so with 26 chats every row stays reachable.
await collapse();
const manyRail = await geo();
if (manyRail.sbW > 70) fail(`rail not collapsed with 26 chats: ${manyRail.sbW}px`);
await page.evaluate(() => { document.getElementById('sidebar').scrollTop = 1e6; });
await sleep(120);
const railLast = await page.evaluate(() => {
  const sb = document.getElementById('sidebar').getBoundingClientRect();
  const rows = document.querySelectorAll('#chatList .chat-item');
  const last = rows[rows.length - 1].getBoundingClientRect();
  return { rows: rows.length, visible: last.bottom <= sb.bottom + 1 && last.top >= sb.top - 1, bottom: Math.round(last.bottom) };
});
if (railLast.rows < 26) fail(`rail lost chat rows: ${railLast.rows}`);
if (!railLast.visible) fail(`rail: last chat row out of view after scrolling (bottom ${railLast.bottom})`);
ok(`rail, ${manyRail.rows} chats: overflow ${manyRail.sbScroll}px, last row reachable`);
await page.setViewportSize({ width: 900, height: 468 });
await sleep(200);
await expand();
const shortMany = await geo();
if (shortMany.listScroll < 100) fail(`468px with 26 chats: list has no inner scroll: ${shortMany.listScroll}`);
if (shortMany.sbScroll > 180) fail(`468px with 26 chats: sidebar overflow too large: ${shortMany.sbScroll}px`);
ok(`468px, ${shortMany.rows} chats: list ${shortMany.listH}px scrolls ${shortMany.listScroll}px, sidebar overflow ${shortMany.sbScroll}px`);

// The rail in a tall window shows all its icon rows without scrolling.
await page.setViewportSize({ width: 900, height: 1000 });
await sleep(200);
await collapse();
const rt = await geo();
if (rt.sbW > 70) fail(`rail not collapsed in a tall window: ${rt.sbW}px`);
if (rt.sbScroll > 6) fail(`rail scrolls in a tall window: ${rt.sbScroll}px`);
await page.setViewportSize({ width: 900, height: 468 });
await sleep(200);
await expand();
const back = await geo();
if (back.rows < 23) fail(`chat rows lost after collapse/expand: ${back.rows}`);
if (back.listH < 60) fail(`chat list collapsed after round-trip: ${back.listH}px`);
ok(`collapse round-trip: ${back.rows} chat rows, list ${back.listH}px`);

for (const e of errors) fail(e);
await browser.close();
srv.kill();
await sleep(200);
console.log(process.exitCode ? 'SIDEBAR SCROLL FAILURES' : 'sidebar scroll OK');
