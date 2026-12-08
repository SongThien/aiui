/* The markdown renderer, in a real browser page (KaTeX and all). A regression
   suite for content preservation: nothing a model writes may silently vanish
   from the thread. The case that started it: a heading glued straight to its
   body ("### Título" + newline + text, no blank line) used to drop the body —
   three whole sections of an answer rendered as bare headings.
   Run: node test/markdown.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.MD_PORT || 5176);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-md-'));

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

const browser = await chromium.launch();
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/api/mcp`)).ok) break; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error('server died:\n' + slog);
    await new Promise((r) => setTimeout(r, 250));
  }

  const page = await (await browser.newContext()).newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  // md() output; text() gives the visible words of the rendered HTML
  const run = (src) => page.evaluate(async (s) => {
    const { md } = await import('/js/util.js');
    const html = md(s);
    const div = document.createElement('div');
    div.innerHTML = html;
    return { html, text: div.innerText.replace(/\s+/g, ' ').trim() };
  }, src);

  // 1. the bug itself: heading + body with no blank line keeps the body
  let r = await run('### Cách dễ nhất\nKhông cần code gì phức tạp.');
  ok('heading glued to paragraph: both render', r.html.includes('<h3>') && r.text.includes('Không cần code gì phức tạp.'));

  // 2. the same, glued to a list
  r = await run('### Các bước\n*   **Bước 1:** Mở app.\n*   **Bước 2:** Quét mã.');
  ok('heading glued to list: list renders', r.html.includes('<h3>') && r.html.includes('<ul>') && r.text.includes('Bước 2'));

  // 3. several sections in a row — the shape of the original report
  r = await run('### 1. A\nbody one\n\n### 2. B\n- item one\n- item two\n\n### 3. C\nbody three');
  ok('every section body survives', ['body one', 'item one', 'item two', 'body three'].every((x) => r.text.includes(x)));

  // 4. paragraph followed immediately by list lines (no blank line) — the list
  //    interrupts the paragraph instead of showing raw * bullets
  r = await run('Dùng tính năng này nhé:\n* một\n* hai');
  ok('list interrupts a glued paragraph', r.html.includes('<p>') && r.html.includes('<ul>') && r.text.includes('hai'));

  // 5. hr glued to text
  r = await run('---\nafter the line');
  ok('hr glued to text keeps the text', r.html.includes('<hr>') && r.text.includes('after the line'));

  // 6. untouched shapes: pure lists, tables, quotes, code, links
  r = await run('- a\n- b');
  ok('pure bullet list', r.html === '<ul><li>a</li><li>b</li></ul>');
  r = await run('1. a\n2. b');
  ok('pure ordered list', r.html === '<ol><li>a</li><li>b</li></ol>');
  r = await run('2. 💯');
  ok('single ordered item keeps its starting number', r.html === '<ol start="2"><li>💯</li></ol>');
  r = await run('4. a\n5. b');
  ok('ordered list can start above one', r.html === '<ol start="4"><li>a</li><li>b</li></ol>');
  r = await run('| a | b |\n|---|---|\n| 1 | 2 |');
  ok('table renders', r.html.includes('<table>') && r.text.includes('1'));
  // tables glued to other text (the streaming shape models actually emit)
  r = await run('Here is the comparison:\n| a | b |\n|---|---|\n| 1 | 2 |');
  ok('intro line glued to table: both render', r.html.includes('<table>') && r.text.includes('Here is the comparison:'));
  r = await run('| a | b |\n|---|---|\n| 1 | 2 |\ntrailing note');
  ok('table glued to trailing text: text not dropped', r.html.includes('</table>') && r.text.includes('trailing note'));
  // streaming snapshots: header arrived but separator hasn't → still readable text
  r = await run('| Name | Notes |\n');
  ok('streaming: header only keeps text', r.text.includes('Name'));
  r = await run('| Name | Notes |\n|---|---|\n| one | fi');
  ok('streaming: partial row renders header', r.html.includes('<table>') && r.text.includes('Name'));
  r = await run('> quoted');
  ok('blockquote renders', r.html.includes('<blockquote>') && r.text.includes('quoted'));
  r = await run('see `code` here');
  ok('inline code renders', r.html.includes('<code>code</code>'));
  r = await run('```\nconst a = 1;\n```');
  ok('fenced code renders', r.html.includes('<pre>'));
  r = await run('go [home](https://example.com) now');
  ok('links render', r.html.includes('<a href="https://example.com"'));
  // money stays text (the inline $…$ rule must not eat between two prices)
  r = await run('costs $5 and $10 total');
  ok('two prices are not eaten as math', r.text.includes('$5') && r.text.includes('$10'));
  // a heading alone on its block is still just a heading
  r = await run('### Solo\n\npara');
  ok('standalone heading unchanged', r.html === '<h3>Solo</h3>\n<p>para</p>');

  // 7. media references: the model quotes an aiui-media:// link back to the user
  r = await run('Here it is: [screenshot.png](aiui-media://vm51y182s8uo)');
  ok('media link renders as a link', r.html.includes('<a href="aiui-media://vm51y182s8uo"') && r.html.includes('data-media="vm51y182s8uo"') && r.text.includes('screenshot.png'));
  r = await run('stored at aiui-media://vm51y182s8uo for later');
  ok('bare media reference becomes a link', r.html.includes('data-media="vm51y182s8uo"') && r.text.includes('aiui-media://vm51y182s8uo'));
  // two references in one line, and the words around them survive
  r = await run('[a.png](aiui-media://aaa111) then aiui-media://bbb222 end');
  ok('two references both link', (r.html.match(/data-media="/g) || []).length === 2 && r.text.includes('then') && r.text.includes('end'));
  // the line the tool result hands the model stays readable, not escaped apart
  r = await run('[image shot.png image/png 3.1 kB] aiui-media://ccc333 — stored on this device');
  ok('tool media line survives intact', r.html.includes('data-media="ccc333"') && r.text.includes('stored on this device'));
  // media the model quotes back as the markdown-image spelling becomes an empty
  // span: the kind (and so the player) comes from the store when it is painted
  r = await run('here: ![shot.png](aiui-media://ddd444)');
  ok('markdown media renders an inline placeholder', r.html.includes('<span class="md-media" data-media="ddd444"') && r.html.includes('data-alt="shot.png"') && !r.html.includes('<a href="aiui-media://ddd444"'));
  r = await run('![a.png](aiui-media://eee555) and [b.wav](aiui-media://fff666)');
  ok('image and link side by side both render', r.html.includes('data-media="eee555"') && r.html.includes('<a href="aiui-media://fff666"') && r.text.includes('and'));
  // an image syntax pointed at anything else is left alone
  r = await run('![alt](https://example.com/x.png)');
  ok('remote markdown image is not turned into a stored image', !r.html.includes('md-img') && r.text.includes('alt'));
  // an unknown scheme is still just text
  r = await run('see other://xyz here');
  ok('unrelated scheme untouched', !r.html.includes('<a') && r.text.includes('other://xyz'));
} finally {
  await browser.close();
  srv.kill();
}

console.log(failures ? `${failures} markdown check(s) failed` : 'all markdown checks passed');
process.exit(failures ? 1 : 0);
