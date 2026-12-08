// A junk request line must not take the whole server down.
//   node test/malformed-url.test.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.MALFORMED_PORT || 5197);
const HOST = '127.0.0.1';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}${extra ? '  — ' + extra : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${extra ? '  — ' + extra : ''}`); }
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiui-malformed-'));
const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST, AIUI_DATA: dataDir, AIUI_MCP: path.join(dataDir, 'mcp.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let alive = true;
srv.on('exit', () => { alive = false; });

const raw = (requestLine) => new Promise((resolve, reject) => {
  const sock = net.connect(PORT, HOST, () => sock.write(requestLine));
  let out = '';
  sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('no reply')); });
  sock.on('data', (d) => { out += d.toString(); });
  sock.on('close', () => resolve(out));
  sock.on('error', reject);
});

const get = (p) => new Promise((resolve, reject) => {
  http.get(`http://${HOST}:${PORT}${p}`, (res) => {
    let d = '';
    res.on('data', (c) => (d += c));
    res.on('end', () => resolve({ status: res.statusCode, body: d }));
  }).on('error', reject);
});

try {
  for (let i = 0; i < 40 && !(await get('/api/mcp').then(() => true).catch(() => false)); i++) {
    await new Promise((r) => setTimeout(r, 250));
  }

  // "GET //" parsed as a protocol-relative URL throws inside the URL constructor.
  const junk = await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  ok('the junk request line is refused', /HTTP\/1\.1 400/.test(junk), JSON.stringify(junk.split('\r\n')[0]));
  ok('and the app stays up', alive);

  const still = await get('/api/mcp');
  ok('a normal request still answers', still.status === 200, `status ${still.status}`);
} catch (err) {
  fail++;
  console.log('FAIL  the probe threw:', err.message);
} finally {
  try { srv.stdout.destroy(); } catch {}
  try { srv.stderr.destroy(); } catch {}
  srv.kill();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
}

console.log(fail ? `\n${fail} of ${pass + fail} checks FAILED` : `\nall malformed-url checks passed`);
process.exit(fail ? 1 : 0);
