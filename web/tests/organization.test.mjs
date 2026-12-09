import assert from 'node:assert/strict';
import test from 'node:test';
import { companyEmailPhrase, leaveUrl, organizationName, portalName } from '../js/organization.js';

function withMeta(t, values) {
  const original = globalThis.document;
  globalThis.document = { querySelector: (selector) => {
    const name = /name="([^"]+)"/.exec(selector)?.[1];
    return name in values ? { content: values[name] } : null;
  } };
  t.after(() => { globalThis.document = original; });
}

test('an unconfigured shell uses neutral wording and no leave link', (t) => {
  withMeta(t, {});
  assert.equal(organizationName(), '');
  assert.equal(portalName(), '');
  assert.equal(leaveUrl(), '');
  assert.equal(companyEmailPhrase(), 'a verified company email');
});

test('configured values come from the shell, and only https leave links are used', (t) => {
  withMeta(t, { 'tt-organization-name': 'Example Co', 'tt-portal-name': 'Example Portal',
    'tt-leave-url': 'https://portal.example.com/leave' });
  assert.equal(companyEmailPhrase(), 'a verified Example Co email');
  assert.equal(portalName(), 'Example Portal');
  assert.equal(leaveUrl(), 'https://portal.example.com/leave');
  withMeta(t, { 'tt-leave-url': 'javascript:alert(1)' });
  assert.equal(leaveUrl(), '');
});

