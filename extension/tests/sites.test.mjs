import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from './helpers/mini-dom.mjs';
import * as I from '../lib/integrations.js';
import { SITE_CASES } from './fixtures/sites.mjs';

// The mini DOM does not decode entities; decode the few used in fixtures.
const decode = (h) => h.replace(/&middot;/g, '·').replace(/&ndash;/g, '–');

for (const c of SITE_CASES) {
  test(`${c.id}: ${c.url}`, () => {
    const integ = I.findIntegration(c.url);
    assert.equal(integ?.id, c.id, 'routed to the right integration');
    const info = integ.extract(parseHTML(decode(c.html)), c.url);
    if (c.expect === null) { assert.equal(info, null); return; }
    assert.ok(info, 'extracted');
    assert.equal(info.title, c.expect.title);
    assert.equal(info.description, c.expect.description);
    assert.equal(info.key, c.expect.key);
    if (c.expect.context) assert.deepEqual(info.context, c.expect.context);
    if (c.expect.floating) assert.equal(integ.placement, 'floating');
  });
}

test('every integration has a fixture or a dedicated test, and valid https origins', () => {
  const covered = new Set(SITE_CASES.map((c) => c.id));
  for (const id of ['clickup', 'notion', 'google', 'gmail', 'github']) covered.add(id); // covered in integrations.test.mjs
  for (const i of I.INTEGRATIONS) {
    assert.ok(covered.has(i.id), `${i.id} has fixtures`);
    assert.ok(i.origins.length > 0 && i.origins.every((o) => /^https:\/\/[^/]+\/\*$/.test(o)), `${i.id} origins`);
    assert.equal(typeof i.matches, 'function');
  }
  assert.equal(new Set(I.INTEGRATIONS.map((i) => i.id)).size, I.INTEGRATIONS.length);
  assert.ok(I.INTEGRATIONS.length >= 24);
});

test('host routing does not match lookalike domains', () => {
  for (const u of ['https://figma.com.evil.example/file/abc', 'https://notatlassian.net/browse/A-1', 'https://evil-linear.app/x/issue/A-1', 'https://slack.com.evil.io/client/a/b']) {
    assert.equal(I.findIntegration(u), null, u);
  }
});
