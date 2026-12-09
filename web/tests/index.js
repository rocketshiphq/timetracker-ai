// Lets `node --test web/tests` work on every Node version: newer Node treats the argument as a
// module path (and resolves a directory to index.js) instead of recursing into it. This loads every
// *.test.mjs file in this directory so they all run in this one test process.
const fs = require('node:fs');
const path = require('node:path');
for (const f of fs.readdirSync(__dirname).sort()) {
  if (f.endsWith('.test.mjs')) require(path.join(__dirname, f));
}
