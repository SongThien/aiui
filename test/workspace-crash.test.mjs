import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const modulePath = require.resolve('../server-workspace.js');
const { createWorkspace } = require(modulePath);
const dir = mkdtempSync(join(tmpdir(), 'aiui-crash-'));
const group = (name) => join(dir, 'workspace', name);
const main = join(group('chats'), 'one.json');
const corrupt = Buffer.alloc(500);

try {
  process.env.AIUI_LEGACY_LOCAL = '0';
  let workspace = createWorkspace(dir);
  const first = workspace.changed('chats', 'one', { id: 'one', messages: [{ role: 'assistant', content: 'Saved' }] });
  const second = workspace.changed('chats', 'one', { id: 'one', messages: [{ role: 'assistant', content: 'Latest complete snapshot' }] });
  assert.deepEqual(JSON.parse(readFileSync(main + '.bak', 'utf8')), first);

  // Kill the isolated writer after it flushed the next JSON, before its rename.
  // The old primary must remain valid and the orphan temp must never be indexed.
  const interrupted = spawnSync(process.execPath, ['-e', [
    "const fs = require('node:fs');",
    "const { createWorkspace } = require(process.argv[1]);",
    "const workspace = createWorkspace(process.argv[2]);",
    "const rename = fs.renameSync;",
    "fs.renameSync = (a,b) => b.endsWith('one.json') ? process.exit(71) : rename(a,b);",
    "workspace.changed('chats', 'one', {id:'one', messages:[{role:'assistant', content:'Interrupted'}]});",
  ].join('\n'), modulePath, dir]);
  assert.equal(interrupted.status, 71, interrupted.stderr?.toString());
  assert.ok(readdirSync(group('chats')).some((file) => file.endsWith('.tmp')));
  assert.deepEqual(createWorkspace(dir).record('chats', 'one'), second);

  // Simulate a torn/zero-filled primary; the previous valid snapshot survives.
  writeFileSync(main, corrupt);
  writeFileSync(join(group('chats'), 'unrecoverable.json'), corrupt);
  mkdirSync(group('sessions'), { recursive: true });
  const badSession = join(group('sessions'), 'bad.json');
  writeFileSync(badSession, corrupt);
  workspace = createWorkspace(dir);
  assert.deepEqual(workspace.chatIndex(), [{ id: 'one', head: second.head }]);
  assert.deepEqual(workspace.record('chats', 'one'), second);
  assert.deepEqual(workspace.record('chats', 'unrecoverable'), { head:null, value:null });
  assert.deepEqual(readFileSync(badSession), corrupt);
  assert.deepEqual(readFileSync(main), corrupt);

  const third = workspace.changed('chats', 'one', { id: 'one', messages: [] });
  assert.deepEqual(createWorkspace(dir).record('chats', 'one'), third);
  assert.deepEqual(JSON.parse(readFileSync(main + '.bak', 'utf8')), second);
  workspace.chatDelta('one', { head: third.head, delta: { deleted: true } });
  assert.deepEqual(createWorkspace(dir).chatIndex(), []);
  assert.throws(() => readFileSync(main + '.bak'), { code:'ENOENT' });
  console.log('PASS  Interrupted write keeps prior chat; corrupt chat recovers; bad records do not block startup');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
