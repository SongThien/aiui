/* The settings sheet's number fields save what you typed. readNum used to clamp
   every field with no max attribute to 0 (Number('') is 0), so the Context
   window override — and every other unbounded numeric setting — silently saved
   as its default and the window never applied.
   Covered here, against the real page:
   A. an unbounded field keeps its value (contextWindow, maxTokens)
   B. a bounded field still clamps to its max (compactAt)
   C. a blank field still falls back to the default
   D. the saved window drives the meter (8.3k/4.1k, not the detected 33k)
   E. the value survives a reload
   F. shared settings apply to every chat and model choices stay with their chat
   Run: node test/settings-save.test.mjs */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8135;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-setsave-'));
const fail = (m) => { console.error('FAIL: ' + m); process.exitCode = 1; };
const ok = (m) => console.log('ok: ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// No provider behind the endpoint: settings saving never talks to the model.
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
try {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await fetch(BASE + '/api/mcp')).ok; } catch { /* not yet */ }
    if (!up) await sleep(250);
  }
  if (!up) { console.error('server never came up:\n' + log); process.exit(1); }

  const saveProvider = { id: 'ss', name: 'Save mock', preset: 'custom', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'k', model: 'save-mock', useProxy: true, models: [], supportsTools: false, supportsVision: false, supportsAudio: false };
  const otherProvider = { ...saveProvider, id: 'other', name: 'Other provider', model: 'other-mock', models: [{ id: 'other-mock' }] };
  await fetch(BASE + '/api/providers', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ active: saveProvider.id, providers: [saveProvider, otherProvider] }),
  });

  const ctx = await browser.newContext({ viewport: { width: 1000, height: 640 } });
  await ctx.addInitScript(() => {
    localStorage.setItem('aiui.hello', '1');
    if (!localStorage.getItem('aiui.settings')) {
      localStorage.setItem('aiui.settings', JSON.stringify({ temperature: 0.4, top_k: 40 }));
    }
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  // exactly what the user does: open the sheet, type into the field, save
  await page.click('#openSettings');

  const set = async (id, value) => {
    await page.fill('#' + id, value);
    await page.press('#' + id, 'Tab'); // blur commits — the same change event the real flow fires
  };
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('aiui.settings')));

  /* -------- A. unbounded fields keep the typed value -------- */
  await set('contextWindow', '8192');
  let s = await stored();
  s.contextWindow === 8192 ? ok('Context window saves the typed value') : fail(`Context window saved as ${s.contextWindow} — readNum still clamps unbounded fields to 0`);

  await page.click('#settingsTabs button[data-tab="sampling"]');
  if (await page.inputValue('#samplingMode') !== 'provider' || !await page.locator('#maxTokens').isDisabled()) {
    fail('Sampling should start in Provider defaults mode with overrides disabled');
  } else ok('Sampling starts in Provider defaults mode');
  await page.selectOption('#samplingMode', 'custom');
  if (await page.inputValue('#temperature') === '0.4' && await page.inputValue('#top_k') === '') {
    ok('Legacy overrides are kept and omitted legacy fields become blank');
  } else fail('Legacy settings did not preserve the explicit temperature override');
  await set('maxTokens', '2048');
  s = await stored();
  s.maxTokens === 2048 ? ok('Max tokens (also unbounded) saves the typed value') : fail(`Max tokens saved as ${s.maxTokens}`);
  await page.click('#settingsTabs button[data-tab="general"]');

  /* -------- B. bounded fields still clamp -------- */
  await set('compactAt', '200');
  s = await stored();
  s.compactAt === 95 ? ok('Compact at still clamps to its max (95)') : fail(`Compact at saved as ${s.compactAt} — the clamp is gone`);

  /* -------- C. blank falls back to the default -------- */
  await set('contextWindow', '');
  s = await stored();
  s.contextWindow === 0 ? ok('A blank Context window falls back to per-model detection (0)') : fail(`blank Context window saved as ${s.contextWindow}`);

  /* -------- D. the saved window drives the meter -------- */
  await set('contextWindow', '4096');
  await page.click('#closeSettings');
  await page.waitForFunction(() => /\/4\.1k/.test(document.querySelector('#tokenHint')?.textContent || ''), null, { timeout: 10000 })
    ? ok('the meter shows the override (…/4.1k), not the detected window')
    : fail(`the meter ignored the override: "${await page.evaluate(() => document.querySelector('#tokenHint')?.textContent)}"`);

  /* -------- E. it survives a reload -------- */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(400);
  s = await stored();
  const field = await page.evaluate(() => document.querySelector('#contextWindow')?.value);
  s.contextWindow === 4096 && field === '4096'
    ? ok('the override survives a reload (storage + the field)')
    : fail(`after reload: storage=${s.contextWindow}, field="${field}"`);

  /* -------- F. settings are shared across all chats -------- */
  const oldChat = await page.evaluate(async () => {
    const { startChat } = await import('/js/state.js');
    const previous = startChat();
    previous.title = 'Previous chat';
    previous.requestSettings = { systemPrompt: 'Legacy chat prompt', compactMode: 'background' };
    previous.providerId = 'ss';
    previous.modelId = 'save-mock';
    previous.reasoningEffort = 'low';
    startChat();
    return previous.id;
  });
  await page.click('#openSettings');
  const changedChat = new URL(page.url()).hash;
  await page.click('#settingsTabs button[data-tab="agent"]');
  await set('systemPrompt', 'Prompt shared across chats');
  await page.click('#settingsTabs button[data-tab="general"]');
  await set('contextWindow', '16384');
  await page.selectOption('#compactMode', 'submit');
  await page.click('#settingsTabs button[data-tab="sampling"]');
  await set('temperature', '0.2');
  assert.equal(await page.locator('#samplingReasoningEffort').count(), 0);
  await page.click('#settingsTabs button[data-tab="providers"]');
  assert.equal(await page.locator('#provList .prov-item').count(), 2);
  assert.equal(await page.locator('#provList .active, #provList [data-act="use"]').count(), 0);
  s = await stored();
  assert.equal(s.agents.find(({ id }) => id === s.defaultAgentId).systemPrompt, 'Prompt shared across chats');
  assert.equal(s.contextWindow, 16384);
  assert.equal(s.compactMode, 'submit');
  assert.equal(s.temperature, 0.2);
  assert.equal(s.reasoningEffort, undefined);
  assert.equal(s.active, saveProvider.id);
  await page.click('#closeSettings');
  await page.click('#modelPill');
  await page.click('#popProvStrip [data-prov="other"]');
  await page.click('#modelPopList [data-id="other-mock"]');
  await page.click('#reasonPill');
  await page.click('#reasonPop [data-eff="high"]');
  await page.click('#openSettings');
  await page.click('#settingsTabs button[data-tab="general"]');
  await Promise.all([page.waitForEvent('domcontentloaded'), page.click('#reloadApp')]);
  await page.click('#openSettings');
  await page.waitForFunction(() => document.querySelector('#compactMode').value === 'submit');
  assert.equal(new URL(page.url()).hash, changedChat);
  assert.equal(await page.inputValue('#systemPrompt'), 'Prompt shared across chats');
  assert.equal(await page.locator('#reasonLabel').textContent(), 'High');
  assert.equal(await page.locator('#modelLabel').getAttribute('title'), otherProvider.model);
  await page.click('#closeSettings');

  await page.click('#sideToggle');
  await page.locator('#chatList').getByRole('button', { name: 'Previous chat', exact: true }).click();
  assert.equal(new URL(page.url()).hash, '#c=' + oldChat);
  assert.equal(await page.locator('#modelLabel').getAttribute('title'), saveProvider.model);
  assert.equal(await page.locator('#reasonLabel').textContent(), 'Low');
  await page.click('#openSettings');
  assert.equal(await page.inputValue('#compactMode'), 'submit');
  assert.equal(await page.inputValue('#systemPrompt'), 'Prompt shared across chats');
  await page.uncheck('#autoCompact');
  await page.click('#saveAllSettings');
  await page.click('#closeSettings');

  await page.click('#newChat');
  assert.equal(await page.locator('#modelLabel').getAttribute('title'), saveProvider.model);
  assert.equal(await page.locator('#reasonLabel').textContent(), 'Default');
  await page.click('#openSettings');
  assert.equal(await page.inputValue('#compactMode'), 'submit');
  assert.equal(await page.inputValue('#systemPrompt'), 'Prompt shared across chats');
  assert.equal(await page.inputValue('#contextWindow'), '16384');
  assert.equal(await page.locator('#autoCompact').isChecked(), false);
  await page.click('#settingsTabs button[data-tab="sampling"]');
  assert.equal(await page.inputValue('#temperature'), '0.2');
  const legacyFields = await page.evaluate(async () => (await import('/js/state.js')).chats
    .filter((record) => Object.hasOwn(record, 'requestSettings')));
  assert.deepEqual(legacyFields, []);
  ok('Chats use shared settings and keep their own model and reasoning');

  errors.length ? fail('page errors: ' + errors.join('\n')) : ok('no page errors');
} finally {
  await browser.close().catch(() => {});
  srv.kill();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(process.exitCode || 0);
