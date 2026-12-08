/* Editing an MCP server, end to end. Before this there was no way to change a
   server: a typo in the command meant remove-and-retype, and a server that never
   connected could not be fixed at all. Covers POST /api/mcp/update (the key half)
   and the sheet that drives it: prefill, save, cancel, transport switch.
   Run: node test/mcp-edit.test.mjs   (spawns its own server) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.MCP_EDIT_PORT || 5187);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-mcp-edit-'));
const MCP_FILE = join(TMP, 'mcp.json');

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

let slog = '';
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: MCP_FILE, AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stdout.on('data', (c) => (slog += c));
srv.stderr.on('data', (c) => (slog += c));

const api = async (path, body) => {
  const r = await fetch(BASE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const disk = () => JSON.parse(readFileSync(MCP_FILE, 'utf8'));

/* a streamable-HTTP MCP stub that records the headers each request arrived with */
const seen = [];
const REC_PORT = PORT + 1;
createServer((rq, rs) => {
  let body = '';
  rq.on('data', (c) => (body += c));
  rq.on('end', () => {
    seen.push({ method: JSON.parse(body || '{}').method, headers: rq.headers });
    const id = JSON.parse(body || '{}').id;
    if (rq.method === 'POST' && id == null) { rs.writeHead(202).end(); return; }
    const result = JSON.parse(body || '{}').method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'rec', version: '1' } }
      : { tools: [{ name: 'hello', description: '', inputSchema: { type: 'object' } }] };
    rs.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
}).listen(REC_PORT);

const browser = await chromium.launch();
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await api('/api/mcp')).status === 200) break; } catch { /* not yet */ }
    if (srv.exitCode != null) throw new Error('server died:\n' + slog);
    await new Promise((r) => setTimeout(r, 250));
  }

  /* ------------------------------ the endpoint ------------------------------ */
  const added = await api('/api/mcp/add', { name: 'edit-me', command: 'node', args: ['test/mcp-test-server.js'], env: { FOO: 'bar' }, timeoutMs: 30000 });
  ok('added a stdio server', added.status === 200);
  const id = added.json.server?.id;
  ok('it connects', (await api(`/api/mcp/${id}/tools`)).json.tools?.length > 0);

  // the editor needs the config back, but never the secret
  const listed = (await api('/api/mcp')).json.servers.find((s) => s.id === id);
  ok('the list returns env and hasApiKey so the form can prefill', listed.env?.FOO === 'bar' && listed.hasApiKey === false);
  ok('the list never returns the access key itself', !('apiKey' in listed));

  const saved = await api('/api/mcp/update', { id, name: 'renamed', command: 'node', args: ['-e', '0'], env: { A: 'B' }, apiKey: '', timeoutMs: 15000 });
  ok('update reports the new config', saved.json.server?.name === 'renamed' && saved.json.server?.timeoutMs === 15000);
  const onDisk = () => disk().find((s) => s.id === id);
  ok('update persisted to the config file', onDisk()?.name === 'renamed' && onDisk()?.env?.A === 'B' && onDisk()?.args?.join(' ') === '-e 0');
  ok('update left the enable switch alone', onDisk().enabled !== false);

  const remote = (await api('/api/mcp/add', { name: 'remote', url: 'http://127.0.0.1:9/mcp', apiKey: 'sekret' })).json.server;
  ok('hasApiKey is true once a key is set', (await api('/api/mcp')).json.servers.find((s) => s.id === remote.id).hasApiKey === true);
  await api('/api/mcp/update', { id: remote.id, name: 'remote', url: 'http://127.0.0.1:9/mcp', apiKey: '' });
  ok('a blank access key in the form keeps the stored key', disk().find((s) => s.id === remote.id)?.apiKey === 'sekret');
  await api('/api/mcp/update', { id: remote.id, name: 'remote', url: 'http://127.0.0.1:9/mcp', apiKey: 'new-key' });
  ok('a typed access key replaces the stored key', disk().find((s) => s.id === remote.id)?.apiKey === 'new-key');

  /* custom headers: stored, prefilled, and actually sent on the wire */
  const REC = `http://127.0.0.1:${REC_PORT}/mcp`;
  const hdr = (await api('/api/mcp/add', { name: 'hdr', url: REC, apiKey: 'k1', headers: { 'x-custom': 'yes' } })).json.server;
  ok('headers come back for prefill', (await api('/api/mcp')).json.servers.find((s) => s.id === hdr.id).headers?.['x-custom'] === 'yes');
  await api(`/api/mcp/${hdr.id}/tools`);
  ok('custom headers reach the MCP server', seen.some((r) => r.method === 'tools/list' && r.headers['x-custom'] === 'yes'));
  ok('the access key rides along as Bearer', seen.some((r) => r.headers.authorization === 'Bearer k1'));
  await api('/api/mcp/update', { id: hdr.id, name: 'hdr', url: REC, headers: { 'X-API-Key': 'abc' } });
  await api(`/api/mcp/${hdr.id}/tools`);
  ok('edited headers reach the MCP server', seen.some((r) => r.method === 'tools/list' && r.headers['x-api-key'] === 'abc'));
  /* headers the protocol itself needs stay ours even if someone types them, and
     clearing the field means no extras rather than leftovers */
  await api('/api/mcp/update', { id: hdr.id, name: 'hdr', url: REC, headers: { 'content-type': 'text/plain', accept: 'text/html' } });
  const before = seen.length;
  const retyped = await api(`/api/mcp/${hdr.id}/tools`);
  ok('a hand-typed content-type cannot break the connection', (retyped.json?.tools?.length ?? 0) > 0);
  ok('the protocol headers stay ours', seen.slice(before).every((r) => r.headers['content-type'] === 'application/json' && r.headers.accept.includes('text/event-stream')));
  await api('/api/mcp/update', { id: hdr.id, name: 'hdr', url: REC, headers: {} });
  ok('empty headers clear the extras', disk().find((s) => s.id === hdr.id)?.headers === undefined);
  await api('/api/mcp/remove', { id: hdr.id });

  const toHttp = await api('/api/mcp/update', { id, name: 'renamed', url: 'http://127.0.0.1:9/mcp' });
  ok('an entry can switch transport', toHttp.json.server?.transport === 'http' && toHttp.json.server?.url === 'http://127.0.0.1:9/mcp');
  ok('switching to http drops the stdio fields', toHttp.json.server?.command === undefined && toHttp.json.server?.args === undefined);
  const toStdio = await api('/api/mcp/update', { id, name: 'renamed', command: 'node', args: ['test/mcp-test-server.js'] });
  ok('an entry can switch transport', toStdio.json.server?.transport === 'stdio' && toStdio.json.server?.command === 'node');
  ok('switching back to stdio drops the http url', toStdio.json.server?.url === undefined);
  await api('/api/mcp/remove', { id: remote.id });

  for (const [name, body, status] of [
    ['an unknown id is refused', { id: 'nope', name: 'x' }, 404],
    ['the built-in server cannot be edited', { id: 'alarm', name: 'x' }, 400],
    ['the canvas is not a server on the server at all', { id: 'canvas', name: 'x' }, 404],
    ['the name is still required', { id, name: '' }, 400],
    ['stdio still needs a command', { id, name: 'x', command: '', url: '' }, 400],
    ['http still needs an http(s) url', { id, name: 'x', url: 'ftp://nope' }, 400],
    ['timeoutMs is still validated', { id, name: 'x', url: 'http://127.0.0.1:9/mcp', timeoutMs: 5 }, 400],
    ['headers must be an object', { id, name: 'x', url: 'http://127.0.0.1:9/mcp', headers: 'nope' }, 400],
  ]) {
    const r = await api('/api/mcp/update', body);
    ok(`update: ${name}`, r.status === status, `got ${r.status}, want ${status}`);
  }

  /* -------------------------------- the sheet -------------------------------- */
  // leave one well-formed server behind for the UI half
  await api('/api/mcp/update', { id, name: 'edit-me', command: 'node', args: ['test/mcp-test-server.js'], env: { FOO: 'bar' }, timeoutMs: 30000 });

  const page = await (await browser.newContext({ viewport: { width: 900, height: 900 } })).newPage();
  page.on('pageerror', (e) => ok('no page errors', false, e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.click('#openMcp');
  await page.waitForSelector('.mcp-item');

  ok('every user server offers an edit button', await page.locator('.mcp-item button', { hasText: 'edit' }).count() >= 1);
  const builtinRow = page.locator('.mcp-item', { hasText: 'built-in' });
  ok('the built-in server offers neither edit nor remove',
    await builtinRow.locator('button', { hasText: 'edit' }).count() === 0 && await builtinRow.locator('button', { hasText: 'remove' }).count() === 0);

  ok('the MCP tab is list-only', await page.locator('#mcp #mcpName').count() === 0);
  ok('the editor starts closed', !(await page.isVisible('#mcpEdit')));

  await page.locator('.mcp-item button', { hasText: 'edit' }).first().click();
  ok('edit opens the editor popup', await page.isVisible('#mcpEdit'));
  ok('the row being edited is marked', await page.locator('.mcp-item.editing').count() === 1);
  ok('name prefilled', await page.inputValue('#mcpName') === 'edit-me');
  ok('command prefilled', await page.inputValue('#mcpCmd') === 'node');
  ok('arguments prefilled', await page.inputValue('#mcpArgs') === 'test/mcp-test-server.js');
  ok('environment prefilled', await page.inputValue('#mcpEnv') === 'FOO=bar');
  ok('per-tool timeout prefilled in seconds', await page.inputValue('#mcpTimeoutPer') === '30');
  ok('the form says what it is editing', (await page.textContent('#mcpAddTitle')).includes('Editing'));
  ok('the button reads "Save & re-connect"', (await page.textContent('#mcpAddBtn')).trim() === 'Save & re-connect');
  ok('cancel is offered', await page.isVisible('#mcpCancelBtn'));

  const name = page.locator('#mcpName');
  await name.fill('unsaved draft');
  const field = await name.boundingBox();
  const fieldY = field.y + field.height / 2;
  await page.mouse.move(field.x + 12, fieldY);
  await page.mouse.down();
  await page.mouse.move(10, fieldY, { steps: 8 });
  await page.mouse.up();
  ok('dragging from an edit field onto the backdrop keeps the editor and draft',
    await page.isVisible('#mcpEdit') && await name.inputValue() === 'unsaved draft');
  await page.mouse.click(10, fieldY);
  ok('clicking the backdrop closes only the editor', !(await page.isVisible('#mcpEdit')) && await page.isVisible('#mcp'));
  await page.locator('.mcp-item button', { hasText: 'edit' }).first().click();

  await page.selectOption('#mcpKind', 'http');
  ok('switching to http reveals the url field', await page.isVisible('#mcpUrl') && !(await page.isVisible('#mcpCmd')));
  await page.selectOption('#mcpKind', 'stdio');
  ok('switching back reveals the command field', await page.isVisible('#mcpCmd'));

  await page.fill('#mcpName', 'renamed-mcp');
  await page.fill('#mcpEnv', 'FOO=bar\nBAZ=qux');
  await page.click('#mcpAddBtn');
  await page.waitForFunction(() => document.querySelector('#mcpEdit').classList.contains('hidden'));
  await page.waitForFunction(() => document.querySelector('#mcpList').textContent.includes('renamed-mcp'), null, { timeout: 20000 }).catch(() => {});
  const list = await page.textContent('#mcpList');
  ok('the sheet shows the edited entry', list.includes('renamed-mcp') && !list.includes('edit-me'), JSON.stringify(list));
  ok('saving closes the editor', !(await page.isVisible('#mcpEdit')));
  ok('save puts the form back into add mode', (await page.textContent('#mcpAddTitle')).includes('New server'));
  ok('save clears the fields', await page.inputValue('#mcpName') === '');
  ok('and clears the row mark', await page.locator('.mcp-item.editing').count() === 0);

  // a second edit round-trips what the first one wrote
  await page.locator('.mcp-item', { hasText: 'renamed-mcp' }).locator('button', { hasText: 'edit' }).click();
  ok('the saved edit comes back into the form', await page.inputValue('#mcpEnv') === 'FOO=bar\nBAZ=qux');
  ok('the new arguments come back too', await page.inputValue('#mcpArgs') === 'test/mcp-test-server.js');
  await page.fill('#mcpArgs', 'test/mcp-test-server.js --slow');
  await page.click('#mcpAddBtn');
  await page.waitForFunction(() => document.querySelector('#mcpEdit').classList.contains('hidden'));
  await page.waitForFunction(() => document.querySelector('#mcpList').textContent.includes('test/mcp-test-server.js --slow'), null, { timeout: 20000 }).catch(() => {});
  ok('the edited command is live in the list', (await page.textContent('#mcpList')).includes('--slow'));

  // an entry that fails to connect is exactly the one you need to edit
  await api('/api/mcp/add', { name: 'broken', url: 'http://127.0.0.1:9/mcp', headers: { 'X-Token': 'abc' } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.click('#openMcp');
  await page.waitForSelector('.mcp-item', { hasText: 'broken' });
  ok('a server that never connects still offers edit', await page.locator('.mcp-item', { hasText: 'broken' }).locator('button', { hasText: 'edit' }).count() === 1);
  await page.locator('.mcp-item', { hasText: 'broken' }).locator('button', { hasText: 'edit' }).click();
  ok('broken server url prefilled', await page.inputValue('#mcpUrl') === 'http://127.0.0.1:9/mcp');
  ok('headers prefilled', await page.inputValue('#mcpHeaders') === 'X-Token: abc');
  await page.click('#mcpCancelBtn');
  ok('cancel closes the editor', !(await page.isVisible('#mcpEdit')));
  ok('cancel clears the form', await page.inputValue('#mcpName') === '');
  ok('cancel clears headers', await page.inputValue('#mcpHeaders') === '');
  ok('cancel drops the row mark', await page.locator('.mcp-item.editing').count() === 0);
  ok('cancel restores add mode and its button label', (await page.textContent('#mcpAddBtn')).trim() === 'Add & connect');

  // the add path opens the same popup from "+ New server"
  await page.click('#mcpNew');
  ok('+ New server opens the editor', await page.isVisible('#mcpEdit'));
  ok('+ New server starts in add mode', (await page.textContent('#mcpAddTitle')).includes('New server'));
  await page.fill('#mcpName', 'brand-new');
  await page.fill('#mcpCmd', 'node');
  await page.fill('#mcpArgs', 'test/mcp-test-server.js');
  await page.click('#mcpAddBtn');
  await page.waitForFunction(() => document.querySelector('#mcpEdit').classList.contains('hidden'));
  await page.waitForFunction(() => document.querySelector('#mcpList').textContent.includes('brand-new'), null, { timeout: 20000 }).catch(() => {});
  ok('the add path still works', (await page.textContent('#mcpList')).includes('brand-new'));
} finally {
  await browser.close();
  srv.kill();
}

console.log(failures ? `${failures} mcp-edit check(s) failed` : 'all mcp-edit checks passed');
process.exit(failures ? 1 : 0);
