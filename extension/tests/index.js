// Lets `node --test extension/tests` (a bare directory argument) work on current Node versions,
// which resolve the directory as a CommonJS entry point. Loads every *.test.mjs here.
const { readdirSync } = require('node:fs');
for (const f of readdirSync(__dirname).filter((n) => n.endsWith('.test.mjs')).sort()) {
  import('./' + f);
}
