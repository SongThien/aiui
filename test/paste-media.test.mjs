/* Pasted screenshots arrive through DataTransferItem rather than
   clipboardData.files in several browsers. */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = 5193;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-paste-media-'));
let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  — ${extra}` : ''}`);
  if (!cond) failures++;
};

const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let slog = '';
srv.stdout.on('data', (c) => { slog += c; });
srv.stderr.on('data', (c) => { slog += c; });

const waitUp = async () => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${BASE}/api/mcp`)).ok) return; } catch { /* starting */ }
    if (srv.exitCode != null) throw new Error(`server died:\n${slog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server never came up:\n${slog}`);
};

const browser = await chromium.launch();
let page;
try {
  await waitUp();
  page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('input'), null, { timeout: 15000 });

  const result = await page.evaluate(async () => {
    const { clipboardFiles } = await import('/js/attachments.js');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'screenshot.png', { type: 'image/png' }));
    const files = clipboardFiles(dt);
    return { count: files.length, name: files[0]?.name, type: files[0]?.type };
  });
  ok('pasted DataTransferItem is converted to a File', result.count === 1 && result.type === 'image/png', JSON.stringify(result));

  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'clipboard.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.getElementById('input').dispatchEvent(event);
  });
  await page.waitForSelector('#attachments .att', { timeout: 5000 });
  ok('pasting media into the chatbox creates an attachment', await page.locator('#attachments .att').count() === 1);
} finally {
  await browser.close();
  srv.kill();
  rmSync(TMP, { recursive: true, force: true });
}

if (failures) process.exitCode = 1;
