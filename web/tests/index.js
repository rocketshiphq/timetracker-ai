// Node 22 resolves `node --test web/tests` to this file. Pass each test file to
// the runner so suites with their own browser mocks and app state stay isolated.
const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const files = readdirSync(__dirname).filter((file) => file.endsWith('.test.mjs')).sort()
  .map((file) => join(__dirname, file));
if (!files.length) throw new Error('No web test files found');

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT; // Start a runner, not another worker of the outer runner.
const result = spawnSync(process.execPath, [...process.execArgv, '--test', ...files], {
  env, stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
