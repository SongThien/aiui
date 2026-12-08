import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const dir = mkdtempSync(join(process.cwd(), '.aiui-mcp-stop-'));
let pendingId, cancelledId;
const mcp = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const msg = JSON.parse(Buffer.concat(chunks).toString());
  res.setHeader('content-type', 'application/json');
  if (msg.method === 'notifications/cancelled') { cancelledId = msg.params.requestId; res.writeHead(202); return res.end(); }
  if (msg.id == null) { res.writeHead(202); return res.end(); }
  if (msg.method === 'tools/call' && msg.params.name === 'slow') { pendingId = msg.id; return; }
  const result = msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } } : { content: [{ type: 'text', text: 'ok' }] };
  res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
});
let app;
try {
  mcp.listen(0, '127.0.0.1'); await once(mcp, 'listening');
  const config = join(dir, 'mcp.json');
  const childPath = join(dir, 'stdio.cjs'), logPath = join(dir, 'stdio.log');
  writeFileSync(childPath, `const readline=require('node:readline'),fs=require('node:fs'); readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='notifications/cancelled'){fs.appendFileSync(process.argv[2],'cancel:'+m.params.requestId+'\\n');return;}if(m.id==null)return;if(m.method==='tools/call' && m.params.name==='slow'){fs.appendFileSync(process.argv[2],'call:'+m.id+'\\n');return;}const result=m.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{},serverInfo:{name:'test',version:'1'}}:{content:[{type:'text',text:'ok'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`);
  writeFileSync(config, JSON.stringify([{ id: 'test', name: 'test', transport: 'http', url: `http://127.0.0.1:${mcp.address().port}/mcp` }, { id: 'stdio', name: 'stdio', transport: 'stdio', command: process.execPath, args: [childPath, logPath] }]));
  app = spawn(process.execPath, ['server.js'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, AIUI_LEGACY_LOCAL: '0', HOST: '127.0.0.1', PORT: '0', AIUI_USERNAME: 'admin', AIUI_PASSWORD: 'mcp-stop-test', AIUI_DATA: dir, AIUI_MCP: config, AIUI_PROVIDERS: join(dir, 'providers.json') }, stdio: ['ignore', 'pipe', 'inherit'] });
  let serverLog = '';
  const origin = await new Promise((resolve, reject) => { app.stdout.on('data', chunk => { serverLog += chunk; const m = /http:\/\/127\.0\.0\.1:\d+/.exec(serverLog); if (m) resolve(m[0]); }); app.once('exit', code => reject(new Error('Server exited: ' + code))); });
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ username: 'admin', password: 'mcp-stop-test' }) });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], origin, 'content-type': 'application/json' };
  const controller = new AbortController();
  const pending = fetch(origin + '/api/mcp/test/call', { method: 'POST', headers, body: JSON.stringify({ name: 'slow', arguments: {} }), signal: controller.signal }).catch(e => e);
  for (let i = 0; i < 100 && pendingId == null; i++) await new Promise(r => setTimeout(r, 20));
  assert.notEqual(pendingId, undefined);
  controller.abort(); await pending;
  for (let i = 0; i < 100 && cancelledId == null; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(cancelledId, pendingId, 'MCP receives cancellation for the right request');
  const next = await fetch(origin + '/api/mcp/test/call', { method: 'POST', headers, body: JSON.stringify({ name: 'fast', arguments: {} }) });
  assert.equal(next.status, 200, 'MCP connection remains usable');
  const stdioAbort = new AbortController();
  const stdio = fetch(origin + '/api/mcp/stdio/call', { method: 'POST', headers, body: JSON.stringify({ name: 'slow', arguments: {} }), signal: stdioAbort.signal }).catch(e => e);
  const log = () => existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  for (let i = 0; i < 100 && !log().includes('call:'); i++) await new Promise(r => setTimeout(r, 20));
  const id = /call:(\d+)/.exec(log())?.[1];
  if (!id) { const response = await stdio; throw new Error('stdio tool did not start: ' + (response.text ? await response.text() : String(response)) + '\n' + serverLog); }
  stdioAbort.abort(); await stdio;
  for (let i = 0; i < 100 && !log().includes('cancel:'); i++) await new Promise(r => setTimeout(r, 20));
  assert.match(log(), new RegExp('cancel:' + id + '\\n'));
  const after = await fetch(origin + '/api/mcp/stdio/call', { method: 'POST', headers, body: JSON.stringify({ name: 'fast', arguments: {} }) });
  assert.equal(after.status, 200, 'stdio connection remains usable');
  console.log('Stopping a tool sends MCP cancellation and leaves the connection usable.');
} finally {
  app?.kill(); mcp.closeAllConnections(); mcp.close(); rmSync(dir, { recursive: true, force: true });
}
