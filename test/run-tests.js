const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const env = { ...process.env };
const bundledBrowsers = join(__dirname, '..', 'node_modules', '.playwright-browsers');
if (!env.PLAYWRIGHT_BROWSERS_PATH && existsSync(bundledBrowsers)) env.PLAYWRIGHT_BROWSERS_PATH = bundledBrowsers;

const failed = [];
for (const test of process.argv.slice(2)) {
  const run = spawnSync(process.execPath, [test], {
    stdio: 'inherit',
    env: { ...env, AIUI_LEGACY_LOCAL: test === 'test/workspace.test.mjs' ? '0' : '1' },
  });
  if (run.error) console.error(run.error.message);
  if (run.status !== 0) failed.push(test);
}

if (failed.length) {
  console.error('Failed tests: ' + failed.join(', '));
  process.exitCode = 1;
}
