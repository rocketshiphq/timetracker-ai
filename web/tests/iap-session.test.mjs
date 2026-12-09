import test from 'node:test';
import assert from 'node:assert/strict';
import { patch } from '../js/api.js';
import { accessDeniedCopy, installSessionRecovery } from '../js/session-recovery.js';

test('IAP rejects a stop as a recoverable sign-in failure, while app permissions stay distinct', async () => {
  const original = globalThis.fetch;
  try {
    let response = new Response('Invalid IAP credentials: empty token', {
      status: 401, headers: { 'X-Goog-IAP-Generated-Response': 'true', 'Content-Type': 'text/html' },
    });
    globalThis.fetch = async (_url, opts) => {
      assert.equal(opts.credentials, 'same-origin');
      assert.equal(opts.headers['X-Requested-With'], 'XMLHttpRequest');
      return response;
    };
    await assert.rejects(patch('/time_entries/1/stop'), (e) => e.sessionExpired && !e.network && e.status === 401);
    response = new Response('Workspace membership required', { status: 403 });
    await assert.rejects(patch('/time_entries/1/stop'), (e) => !e.sessionExpired && e.status === 403);
  } finally { globalThis.fetch = original; }
});

test('the access page gives deactivated accounts a reactivation step and preserves other denial reasons', () => {
  const deactivated = accessDeniedCopy('Your account is deactivated');
  assert.equal(deactivated.title, 'Your account is deactivated');
  assert.match(deactivated.detail, /reactivate your account/);
  const invitation = 'You are not a Time Tracker member yet; ask an admin for an invitation';
  assert.equal(accessDeniedCopy(invitation).detail, invitation);
  const domain = 'Only company accounts can use Time Tracker';
  assert.equal(accessDeniedCopy(domain).detail, domain);
  assert.match(accessDeniedCopy(null).detail, /add you to a workspace/);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const signedIn = (id) => Response.json({ user: { id }, workspaces: [{ id: 9 }] });

function recovery(t, activeUserId, fetchSession) {
  const document = new EventTarget();
  const window = new EventTarget();
  const restored = [];
  const requests = [];
  const outcomes = { banners: 0, dismissed: 0, boots: 0 };
  t.mock.method(globalThis, 'fetch', (...args) => {
    requests.push(args);
    return fetchSession();
  });
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  Object.assign(globalThis, { document, window });
  t.after(() => Object.assign(globalThis, { document: oldDocument, window: oldWindow }));
  document.addEventListener('tt-session-restored', (event) => restored.push(event.detail));
  installSessionRecovery({
    currentUserId: () => activeUserId,
    showSignIn: () => {
      outcomes.banners += 1;
      return { remove: () => { outcomes.dismissed += 1; } };
    },
    resumeBoot: () => { outcomes.boots += 1; },
  });
  return {
    requests, restored, outcomes,
    expire: () => document.dispatchEvent(new Event('tt-session-expired')),
    focus: () => window.dispatchEvent(new Event('focus')),
  };
}

test('a concurrent IAP expiration triggers one read-only probe before showing sign-in', async (t) => {
  const flow = recovery(t, 4, async () => signedIn(4));
  flow.expire();
  flow.expire();
  await tick();

  assert.equal(flow.requests.length, 1);
  const [[url, request]] = flow.requests;
  assert.equal(url, '/tt/v1/session');
  assert.equal(request.method ?? 'GET', 'GET');
  assert.equal(request.credentials, 'same-origin');
  assert.equal(request.redirect, 'error');
  assert.equal(request.cache, 'no-store');
  assert.equal(request.headers['X-Requested-With'], 'XMLHttpRequest');
  assert.deepEqual(flow.restored, [{ user: { id: 4 }, workspaces: [{ id: 9 }] }]);
  assert.equal(flow.outcomes.banners, 0);
});

test('a rejected probe keeps sign-in available until the original account returns', async (t) => {
  let next = () => new Response('Invalid IAP credentials: empty token', { status: 401 });
  const flow = recovery(t, 4, async () => next());
  flow.expire();
  await tick();
  assert.equal(flow.outcomes.banners, 1);

  flow.expire();
  assert.equal(flow.requests.length, 1);
  next = () => signedIn(5);
  flow.focus();
  await tick();
  assert.equal(flow.restored.length, 0);
  assert.equal(flow.outcomes.dismissed, 0);
  assert.equal(flow.outcomes.boots, 0);

  next = () => signedIn(4);
  flow.focus();
  await tick();
  assert.equal(flow.outcomes.banners, 1);
  assert.equal(flow.outcomes.dismissed, 1);
  assert.equal(flow.restored.length, 1);
});

test('a session restored before boot resumes startup without a replay signal', async (t) => {
  const flow = recovery(t, undefined, async () => signedIn(4));
  flow.expire();
  await tick();
  assert.equal(flow.outcomes.boots, 1);
  assert.equal(flow.restored.length, 0);
});
