import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.js';
import * as o from '../lib/offline.js';
import { organization as org } from '../lib/organization.js';

test('hostContextNames: host, registrable domain, brand', () => {
  assert.deepEqual(c.hostContextNames('www.acmeapps.com'), ['acmeapps.com', 'acmeapps']);
  assert.deepEqual(c.hostContextNames('app.acme.io'), ['app.acme.io', 'acme.io', 'acme']);
  assert.deepEqual(c.hostContextNames('shop.example.co.uk'), ['shop.example.co.uk', 'example.co.uk', 'example']);
  assert.deepEqual(c.hostContextNames('localhost'), ['localhost']);
  assert.deepEqual(c.hostContextNames(''), []);
});

test('cleanPageTitle strips counters and site suffixes/prefixes', () => {
  assert.equal(c.cleanPageTitle('(3) Quarterly plan - Acme Apps', 'www.acmeapps.com'), 'Quarterly plan');
  assert.equal(c.cleanPageTitle('Quarterly plan | Acme Apps Docs', 'docs.acmeapps.com'), 'Quarterly plan');
  assert.equal(c.cleanPageTitle('Acme Apps – Pricing', 'acmeapps.com'), 'Pricing');
  assert.equal(c.cleanPageTitle('How to cook rice - Recipes - Example', 'www.example.com'), 'How to cook rice - Recipes');
  assert.equal(c.cleanPageTitle('Plain title', 'unrelated.org'), 'Plain title');
  assert.equal(c.cleanPageTitle('Example', 'www.example.com'), 'Example');
  assert.equal(c.cleanPageTitle('', 'www.example.com'), 'example.com');
  assert.equal(c.cleanPageTitle('  Spaced   out  ', 'x.org'), 'Spaced out');
});

test('pageEntryFor guesses the project from the host, loosely, else default', () => {
  const projects = [{ id: 1, name: 'Acme Apps', active: true }, { id: 2, name: 'Internal', active: true }];
  const a = c.pageEntryFor({ title: '(2) Roadmap - Acme Apps', url: 'https://www.acmeapps.com/roadmap' }, projects, 2);
  assert.deepEqual([a.description, a.project_id, a.host], ['Roadmap', 1, 'www.acmeapps.com']);
  const b = c.pageEntryFor({ title: 'Something', url: 'https://other.org/x' }, projects, 2);
  assert.equal(b.project_id, 2);
  assert.equal(c.pageEntryFor({ title: 'x', url: 'https://other.org' }, projects, null).project_id, null);
});

test('originPattern only for http(s)', () => {
  assert.equal(c.originPattern('https://a.example.com/x?y=1'), 'https://a.example.com/*');
  assert.equal(c.originPattern('http://localhost:8080/p'), 'http://localhost:8080/*');
  assert.equal(c.originPattern('chrome://extensions'), null);
  assert.equal(c.originPattern('nope'), null);
});

test('isNetworkError: fetch failures and gateway errors only', () => {
  assert.equal(o.isNetworkError({ network: true, status: 0 }), true);
  assert.equal(o.isNetworkError({ status: 503 }), true);
  assert.equal(o.isNetworkError({ status: 400 }), false);
  assert.equal(o.isNetworkError({ status: 403 }), false);
  assert.equal(o.isNetworkError({ status: 500 }), false);
  assert.equal(o.isNetworkError(null), false);
});

test('pickBase records server values of patched fields', () => {
  assert.deepEqual(o.pickBase({ description: 'a', project_id: 5, billable: false }, { description: 'b', tag_ids: [1] }), { description: 'a', tag_ids: null });
});

test('enqueue: edits fold into a queued start; stop completes it', () => {
  let q = o.enqueue([], { op: 'start', localId: 'local-1', body: { description: 'a', start: '2026-10-22T09:00:00Z' } });
  q = o.enqueue(q, { op: 'edit', target: 'local-1', patch: { description: 'b' }, base: { description: 'a' } });
  q = o.enqueue(q, { op: 'stop', target: 'local-1', stop: '2026-10-22T10:00:00Z' });
  assert.equal(q.length, 1);
  assert.equal(q[0].body.description, 'b');
  assert.equal(q[0].body.stop, '2026-10-22T10:00:00Z');
  const e = o.localEntryFrom(q[0].body, 'local-1', 7);
  assert.equal(e.duration, 3600);
  assert.equal(e._local, true);
});

test('enqueue: edits to a server entry merge, keeping the earliest base', () => {
  let q = o.enqueue([], { op: 'edit', target: 5, patch: { description: 'b' }, base: { description: 'a' } });
  q = o.enqueue(q, { op: 'edit', target: 5, patch: { description: 'c', project_id: 9 }, base: { description: 'b', project_id: null } });
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].patch, { description: 'c', project_id: 9 });
  assert.deepEqual(q[0].base, { description: 'a', project_id: null });
  q = o.enqueue(q, { op: 'stop', target: 5, stop: 'x' });
  assert.deepEqual(q.map((x) => x.op), ['edit', 'stop']);
});

test('enqueue does not mutate its input; unknown ops throw', () => {
  const q0 = [{ op: 'edit', target: 5, patch: { a: 1 }, base: { a: 0 } }];
  const q1 = o.enqueue(q0, { op: 'edit', target: 5, patch: { a: 2 }, base: { a: 1 } });
  assert.deepEqual(q0[0].patch, { a: 1 });
  assert.deepEqual(q1[0].patch, { a: 2 });
  assert.throws(() => o.enqueue([], { op: 'nope' }));
});

test('resolveTarget maps local ids once synced', () => {
  assert.equal(o.resolveTarget(5, {}), 5);
  assert.equal(o.resolveTarget('local-1', { 'local-1': 42 }), 42);
  assert.equal(o.resolveTarget('local-2', {}), null);
  assert.equal(o.isLocalId('local-x'), true);
  assert.equal(o.isLocalId(5), false);
  assert.equal(o.queuedEntries([{ op: 'start', localId: 'local-1', body: { description: 'q', start: '2026-10-22T09:00:00Z' } }, { op: 'stop', target: 3, stop: 'x' }]).length, 1);
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { INTEGRATIONS } from '../lib/integrations.js';

test('manifest: default install only touches ClickUp and the server; optional hosts cover every integration', () => {
  const m = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json'), 'utf8'));
  assert.deepEqual(m.content_scripts[0].matches, ['https://app.clickup.com/*']);
  assert.equal(m.content_scripts.length, 1);
  assert.ok(m.host_permissions.every((h) => /clickup|localhost/.test(h)), m.host_permissions.join());
  // The default server comes from lib/organization.js: neutral (empty) in the repo; scripts/package.py fills it in the package.
  assert.equal(c.DEFAULT_SETTINGS.serverUrl, c.TEAM_API_URL);
  assert.equal(c.TEAM_API_URL, org.apiBaseURL.replace(/\/+$/, ''));
  assert.equal(c.TEAM_WEB_URL, org.webBaseURL ? org.webBaseURL.replace(/\/+$/, '') + '/' : '');
  assert.deepEqual(org, { apiBaseURL: '', webBaseURL: '', organizationName: '' }, 'committed organization.js stays neutral');
  const optional = new Set(m.optional_host_permissions);
  const war = new Set(m.web_accessible_resources.flatMap((r) => r.matches));
  for (const i of INTEGRATIONS) for (const o of i.origins) {
    assert.ok(war.has(o), `WAR matches ${o}`);
    if (i.id !== 'clickup') assert.ok(optional.has(o), `optional host ${o}`);
  }
  for (const cmd of ['toggle-timer', 'start-page-timer', '_execute_action']) assert.ok(m.commands[cmd], cmd);
  for (const p of ['activeTab', 'scripting', 'alarms', 'idle', 'notifications', 'storage', 'contextMenus']) assert.ok(m.permissions.includes(p), p);
});
