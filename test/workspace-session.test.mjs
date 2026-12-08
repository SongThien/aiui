import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import workspaceModule from '../server-workspace.js';

const { createWorkspace } = workspaceModule;
const hour = 60 * 60 * 1000;
const idleLimit = 48 * hour;
const dir = mkdtempSync(join(tmpdir(), 'aiui-session-'));
const actualNow = Date.now;
let now = actualNow();
Date.now = () => now;
process.env.AIUI_LEGACY_LOCAL = '0';
process.env.AIUI_USERNAME = 'admin';
delete process.env.AIUI_PASSWORD;

const request = (cookie, method = 'GET', origin) => ({
  method, headers: { cookie, origin, host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' },
});
async function auth(workspace, action, req, body) {
  const headers = new Map();
  const res = { setHeader: (name, value) => headers.set(name, value) };
  const result = await workspace.auth(req, res, action, async () => body, (_res, _status, data) => data);
  return { result, cookie: headers.get('Set-Cookie') };
}

try {
  let workspace = createWorkspace(dir);
  const login = await auth(workspace, 'login', request('', 'POST', 'https://localhost'), {
    username: 'admin', password: workspace.generatedPassword,
  });
  assert.match(login.cookie, /Max-Age=172800; Secure$/);
  const cookie = login.cookie.split(';')[0];
  const sessionKey = workspace.store.ids('sessions')[0];
  assert.ok(!cookie.includes(sessionKey));
  assert.equal(workspace.store.get('sessions', sessionKey).expiresAt, now + idleLimit);

  now += hour;
  workspace = createWorkspace(dir);
  const opened = await auth(workspace, 'session', request(cookie));
  assert.equal(opened.result.authenticated, true);
  assert.match(opened.cookie, /Max-Age=172800; Secure$/);

  now += 47 * hour;
  const used = await auth(workspace, 'touch', request(cookie, 'POST'));
  assert.equal(used.result.ok, true);
  assert.equal(workspace.store.get('sessions', sessionKey).expiresAt, now + idleLimit);

  now += idleLimit - 1;
  workspace = createWorkspace(dir);
  assert.equal(workspace.authenticated(request(cookie)), true);
  now++;
  assert.equal(workspace.authenticated(request(cookie)), false);
  await assert.rejects(auth(workspace, 'touch', request(cookie, 'POST')), { status: 401 });

  const next = await auth(workspace, 'login', request('', 'POST'), {
    username: 'admin', password: workspace.generatedPassword,
  });
  const nextCookie = next.cookie.split(';')[0];
  await auth(workspace, 'logout', request(nextCookie, 'POST'));
  assert.equal(createWorkspace(dir).authenticated(request(nextCookie)), false);

  process.env.AIUI_PASSWORD = 'test-password';
  workspace = createWorkspace(dir);
  const configured = await auth(workspace, 'login', request('', 'POST'), {
    username: 'admin', password: process.env.AIUI_PASSWORD,
  });
  const configuredCookie = configured.cookie.split(';')[0];
  assert.equal(createWorkspace(dir).authenticated(request(configuredCookie)), true);
  process.env.AIUI_PASSWORD = 'different-test-password';
  assert.equal(createWorkspace(dir).authenticated(request(configuredCookie)), false);
  console.log('PASS  Durable sessions, rolling 48-hour expiry, logout, and password changes');
} finally {
  Date.now = actualNow;
  rmSync(dir, { recursive: true, force: true });
}
