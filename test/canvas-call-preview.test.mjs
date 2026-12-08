import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir = mkdtempSync(join(tmpdir(), 'aiui-canvas-preview-'));
const port = 5198;
const server = spawn(process.execPath, ['server.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), AIUI_DATA: dir, AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: join(dir, 'providers.json') }, stdio: 'ignore' });
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
let browser;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {});
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => !!document.getElementById('chatTitle'));
  const result = await page.evaluate(async () => {
    const state = await import('/js/state.js');
    if (!state.settings.agents.length) state.settings.agents = [{ id: 'test', name: 'Test' }];
    state.settings.defaultAgentId = state.settings.agents[0].id;
    if (!state.chat()) state.startChat();
    const id = state.chat().id;
    const { canvasToolsCall } = await import('/js/canvas-tools.js');
    const { canvasDocGet } = await import('/js/canvas-store.js');
    const { toolItem } = await import('/js/render.js');
    const { canvas } = await import('/js/canvas.js');
    const call = (name, args, callId) => canvasToolsCall(name, args, { sessionId: id, meta: { assistantId: 'turn', callId } });
    await call('canvas__create', { content: '<h1>first</h1>' }, 'create-1');
    await call('canvas__edit', { find: 'first', replace: 'second' }, 'edit-1');
    await call('canvas__pin_version', { label: 'Keep the second version' }, 'pin-1');
    await call('canvas__edit', { find: 'second', replace: 'third' }, 'edit-2');
    const select = document.getElementById('canvasVersions');
    const menuValues = () => Array.from(select.options).filter(option => !option.hidden).map(option => option.value);
    const before = menuValues();
    const node = toolItem({ id: 'edit-1', name: 'canvas__edit', result: 'ok' });
    document.body.append(node);
    node.querySelector('button.canvas-call-preview').click();
    await new Promise(r => setTimeout(r, 100));
    const result = { before, after: menuValues(), selected: select.value, preview: document.querySelector('#canvasView iframe')?.srcdoc, stored: (await canvasDocGet(id)).content, current: canvas.content, open: node.open };
    select.value = '';
    select.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 100));
    return { ...result, returned: document.querySelector('#canvasView iframe')?.srcdoc };
  });
  assert.match(result.selected, /^revision:/);
  assert.match(result.preview, /<h1>second<\/h1>/);
  assert.match(result.returned, /<h1>third<\/h1>/);
  assert.deepEqual(result.before, result.after);
  assert.equal(result.after.length, 2);
  assert.equal(result.after[0], '');
  assert.match(result.after[1], /^pin:/);
  assert.equal(result.stored, '<h1>third</h1>');
  assert.equal(result.current, '<h1>third</h1>');
  assert.equal(result.open, false);
  console.log('Canvas tool-card preview selects the correct revision without changing the current document.');
} finally {
  await browser?.close();
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
