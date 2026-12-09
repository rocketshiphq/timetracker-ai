'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadOrganization } = require('../src/core/organization');
const { packagedSubset } = require('../scripts/prepare-organization');

const files = (map) => (file) => { if (file in map) return JSON.stringify(map[file]); throw new Error('ENOENT'); };

test('no organization file gives neutral defaults', () => {
  const org = loadOrganization({ appRoot: '/app', env: {}, readFile: files({}) });
  assert.deepEqual(org, { organizationName: '', apiBaseURL: '', webBaseURL: '', appId: 'com.example.timetracker', updateURL: '' });
});

test('packaged file wins over the repo-root file; env file wins over both', () => {
  const packaged = { apiBaseURL: 'https://api.acme.test/', webBaseURL: 'https://acme.test/tt', organizationName: 'Acme', windows: { appId: 'test.acme.tt', updateURL: 'https://dl.acme.test/win/' } };
  const readFile = files({ '/app/organization.json': packaged, '/organization.json': { apiBaseURL: 'https://other.test' }, '/env.json': { apiBaseURL: 'https://env.test' } });
  const org = loadOrganization({ appRoot: '/app', env: {}, readFile });
  assert.equal(org.apiBaseURL, 'https://api.acme.test');
  assert.equal(org.appId, 'test.acme.tt');
  assert.equal(org.updateURL, 'https://dl.acme.test/win/');
  assert.equal(loadOrganization({ appRoot: '/app', env: { TT_ORGANIZATION_FILE: '/env.json' }, readFile }).apiBaseURL, 'https://env.test');
});

test('packaged subset keeps only what the app needs', () => {
  const subset = packagedSubset({ apiBaseURL: 'a', webBaseURL: 'w', organizationName: 'n', gcp: { project: 'x' }, windows: { appId: 'id', updateURL: 'u', author: 'z' } });
  assert.deepEqual(subset, { organizationName: 'n', apiBaseURL: 'a', webBaseURL: 'w', windows: { appId: 'id', updateURL: 'u' } });
});
