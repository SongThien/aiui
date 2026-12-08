import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { inspectContext } from '../js/context-inspection.mjs';
import { replayChat } from '../js/prompt-data.mjs';

const temp = await mkdtemp(join(tmpdir(), 'aiui-context-'));
const password = 'context-panel-test';
const generation = [];
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  res.setHeader('content-type', 'application/json');
  if (req.url.endsWith('/input_tokens')) {
    res.end(JSON.stringify({ input_tokens: 300 }));
  } else if (req.url.endsWith('/chat/completions')) {
    generation.push(body);
    res.end(JSON.stringify({ choices: [{ message: { content: 'New summary ' + generation.length } }] }));
  } else res.end('{"data":[]}');
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');

const providersFile = join(temp, 'providers.json');
await writeFile(providersFile, JSON.stringify({
  active: 'p', providers: [{ id: 'p', preset: 'custom', name: 'Mock',
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
    model: 'mock', models: [{ id: 'mock', manual: true, tools: true }] }],
}));

const port = Number(process.env.CONTEXT_PANEL_PORT || 8179);
const base = 'http://127.0.0.1:' + port;
const launch = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, AIUI_LEGACY_LOCAL: '0', AIUI_USERNAME: 'admin', AIUI_PASSWORD: password,
    AIUI_DATA: temp, AIUI_MCP: join(temp, 'mcp.json'), AIUI_PROVIDERS: providersFile, HOST: '127.0.0.1', PORT: String(port) },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const user = (id, content) => ({ id, role: 'user', content, ts: 1 });
const assistant = (id, content, extra) => ({ id, role: 'assistant', content, ts: 2, ...extra });
const round = (id, result) => ({ calls: [{ id, name: 'test__lookup', args: '{}', result }] });

let browser;
try {
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    ready = await fetch(base + '/api/auth/session').then((r) => r.ok).catch(() => false);
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'Server started');
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (route, method = 'GET', body) => {
    const response = await fetch(base + '/api/' + route, {
      method, headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, method + ' ' + route + ' ' + await response.clone().text());
    return response.json();
  };

  const original = [
    user('u1', 'Original checkpoint request'),
    assistant('a1', 'Original checkpoint answer'),
    user('u2', 'Original stripped request'),
    assistant('a2', 'Original stripped answer'),
    { ...user('u3', 'Omitted request'), contextStripped: true },
    assistant('a3', 'Omitted answer', { contextStripped: true }),
    user('old-tools', 'Older tools request'),
    assistant('old-tool-answer', 'Older final answer', {
      rounds: [round('old-source', 'Older original tool result'), { text: 'Older final answer', calls: [] }],
      earlySummary: 'Old summary outside the loaded window', roundsFrom: 1,
    }),
    ...Array.from({ length: 15 }, (_, i) => [
      user('fill-u-' + i, 'Request ' + i), assistant('fill-a-' + i, 'Answer ' + i),
    ]).flat(),
    user('tools', 'Original tools request'),
    assistant('tool-answer', 'Final answer', {
      rounds: [
        round('compact-call', 'Original compacted tool result'),
        round('raw-call', 'Original kept tool result'),
        { text: 'Final answer', calls: [] },
      ],
      earlySummary: 'Old round summary', roundsFrom: 1, prefetched: { 2: 'Unused background summary' },
    }),
  ];
  const prefs = { systemPrompt: '', compactMode: 'background', contextWindow: 8192, autoCompact: false };
  await api('settings', 'PUT', prefs);
  await api('chats/context_test', 'PATCH', { head: null, delta: { keep: 0, messages: original,
    meta: { title: 'Context test', created: 1, summary: 'Old checkpoint', summaryTo: 'a1',
      strippedSummary: { text: 'Old stripped summary', ids: ['u2', 'a2'] } } } });

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  await context.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
  await context.addInitScript(() => localStorage.setItem('aiui.hello', '1'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(base + '/#c=context_test');
  const dialog = page.getByRole('dialog', { name: 'Context', exact: true });
  const options = dialog.getByRole('combobox', { name: 'Context entries' });
  const close = () => dialog.getByRole('button', { name: 'Close', exact: true }).click();
  const list = dialog.getByRole('navigation', { name: 'Context entries' });
  const select = (key) => options.selectOption(key);
  const choose = (name) => list.getByRole('button', { name }).click();
  const regen = () => dialog.getByRole('button', { name: 'Regenerate summary' }).click();
  const apply = () => dialog.getByRole('button', { name: 'Apply summary' }).click();
  const current = () => dialog.locator('.context-summary-content').allTextContents();
  const load = () => api('chats/context_test?all=1');

  await page.locator('#btnContext').click();
  await list.getByRole('button', { name: /Checkpoint summary/ }).waitFor();
  assert.equal(await options.isVisible(), false);
  assert.equal(await page.locator('[data-mid="u1"]').count(), 0, 'Old turn stays outside the rendered window');
  await choose(/Omitted turns/);
  assert.equal(await list.getByRole('button', { name: /Omitted turns/ }).getAttribute('aria-current'), 'true');
  assert.match(await dialog.innerText(), /Omitted from context/);
  assert.equal(await dialog.getByRole('button', { name: 'Regenerate summary' }).count(), 0);
  await choose(/Background summary/);
  assert.deepEqual(await current(), ['Unused background summary']);
  assert.match(await dialog.innerText(), /Not in context yet/);
  await choose(/Checkpoint summary/);
  await regen();
  await dialog.getByText('New summary 1', { exact: true }).waitFor();
  assert.deepEqual(await current(), ['Old checkpoint', 'New summary 1']);
  assert.match(JSON.stringify(generation[0].messages), /Original checkpoint answer/);
  assert.doesNotMatch(JSON.stringify(generation[0].messages), /Old checkpoint|Original stripped request/);
  assert.equal(generation[0].tools, undefined);
  assert.equal((await load()).value.summary, 'Old checkpoint');

  const stale = await load();
  const { title, created, summary, summaryTo, strippedSummary } = stale.value;
  const oldMeta = { title, created, summary, summaryTo, strippedSummary };
  await api('chats/context_test', 'PATCH', { head: stale.head, delta: { meta: { ...oldMeta, title: 'Changed externally' } } });
  await apply();
  await dialog.getByText(/Context changed|Record changed/).waitFor();
  assert.equal((await load()).value.summary, 'Old checkpoint');
  await close();

  await page.locator('#btnContext').click();
  await choose(/Older turns summary/);
  await regen();
  await dialog.getByText('New summary 2', { exact: true }).waitFor();
  assert.match(JSON.stringify(generation[1].messages), /Original stripped answer/);
  assert.doesNotMatch(JSON.stringify(generation[1].messages), /Old stripped summary|Original checkpoint request/);
  await apply();
  await dialog.getByRole('button', { name: 'Undo last apply' }).waitFor();
  assert.equal((await load()).value.strippedSummary.text, 'New summary 2');
  await dialog.getByRole('button', { name: 'Undo last apply' }).click();
  await dialog.getByText('Previous summary restored.').waitFor();
  assert.equal((await load()).value.strippedSummary.text, 'Old stripped summary');
  await close();

  const run = page.locator('[data-mid="tool-answer"] .run');
  await run.locator(':scope > summary').click();
  const raw = run.getByRole('button', { name: 'Round 2 · Kept in context' });
  await raw.click();
  await dialog.getByText(/This round is kept in context/).waitFor();
  await close();
  await run.getByRole('button', { name: 'Round 1 · Summarized' }).click();
  await regen();
  await dialog.getByText('New summary 3', { exact: true }).waitFor();
  assert.deepEqual(await current(), ['Old round summary', 'New summary 3']);
  assert.match(JSON.stringify(generation[2].messages), /Original compacted tool result/);
  assert.doesNotMatch(JSON.stringify(generation[2].messages), /Old round summary|Original kept tool result/);
  assert.equal(generation[2].tools, undefined);
  await apply();
  await dialog.getByRole('button', { name: 'Undo last apply' }).waitFor();
  const next = (await load()).value;
  assert.equal(inspectContext(next, prefs.compactMode).entries.get('rounds:tool-answer').text, 'New summary 3');
  const replay = replayChat(next, prefs, {});
  assert.match(JSON.stringify(replay), /New summary 3/);
  assert.match(JSON.stringify(replay), /Original kept tool result/);
  assert.doesNotMatch(JSON.stringify(replay), /Old round summary|Original compacted tool result/);
  await page.reload();
  await page.locator('[data-mid="tool-answer"] .context-status').click();
  await dialog.getByRole('button', { name: 'Undo last apply' }).click();
  await dialog.getByText('Previous summary restored.').waitFor();
  const restored = (await load()).value;
  assert.deepEqual(restored.messages, original);
  assert.deepEqual(errors, []);
  await close();

  await page.setViewportSize({ width: 380, height: 730 });
  await page.locator('#btnContext').click();
  assert.equal(await list.isVisible(), false);
  await select('rounds:old-tool-answer');
  assert.equal(await page.locator('[data-mid="old-tool-answer"]').count(), 0);
  await regen();
  await dialog.getByText('New summary 4', { exact: true }).waitFor();
  assert.deepEqual(await current(), ['Old summary outside the loaded window', 'New summary 4']);
  assert.match(JSON.stringify(generation[3].messages), /Older original tool result/);
  assert.ok(await dialog.evaluate((node) => node.getBoundingClientRect().width <= innerWidth && node.scrollWidth <= node.clientWidth));
  await apply();
  await dialog.getByRole('button', { name: 'Undo last apply' }).waitFor();
  assert.equal((await load()).value.messages.find(({ id }) => id === 'old-tool-answer').earlySummary, 'New summary 4');
  await dialog.getByRole('button', { name: 'Undo last apply' }).click();
  await dialog.getByText('Previous summary restored.').waitFor();
  assert.deepEqual((await load()).value.messages, original);
  await select('checkpoint');
  await dialog.getByText('Source turns (1)', { exact: true }).click();
  await dialog.getByRole('button', { name: /Turn 1 · Original checkpoint request/ }).click();
  await page.locator('[data-mid="u1"] .context-status').waitFor();
  assert.equal(await dialog.count(), 0);
  console.log('Context panel previews the replay, regenerates from historical input, detects stale drafts, persists undo, and opens older turns.');
} finally {
  await browser?.close();
  if (launch.exitCode === null && launch.signalCode === null) {
    const stopped = once(launch, 'exit');
    launch.kill();
    await stopped;
  }
  provider.close();
  await rm(temp, { recursive: true, force: true });
}
