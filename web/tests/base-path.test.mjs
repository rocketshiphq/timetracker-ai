import assert from 'node:assert/strict';
import test from 'node:test';
import { appPath, stripBasePath } from '../js/base.js';
import { get } from '../js/api.js';
import { reloadRetiredRelease } from '../js/router.js';
import { loadSession, state } from '../js/state.js';

test('A portal prefix applies to browser routes and authenticated API calls once', async (t) => {
  const original = globalThis.document;
  globalThis.document = { querySelector: () => ({ content: '/time-tracker' }) };
  t.after(() => { globalThis.document = original; });

  assert.equal(appPath('/app/settings'), '/time-tracker/app/settings');
  assert.equal(appPath('/time-tracker/app/settings'), '/time-tracker/app/settings');
  assert.equal(stripBasePath('/time-tracker/app/settings'), '/app/settings');
  assert.equal(appPath('https://portal.example.com/leave'), 'https://portal.example.com/leave');
  assert.equal(appPath('//external.example'), '//external.example');

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/time-tracker/tt/v1/session?date=2026-11-27');
    assert.equal(options.credentials, 'same-origin');
    return Response.json({ ok: true });
  });
  assert.deepEqual(await get('/tt/v1/session', { date: '2026-11-27' }), { ok: true });
});

test('a bootstrap dependency failure still lets a valid session open the app', async (t) => {
  const requested = [];
  state.online = true;
  const session = { user: { id: 7, default_workspace_id: 9 }, workspaces: [{ id: 9 }] };
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(url);
    if (url === '/tt/v1/bootstrap' || url === '/api/v9/me/projects') {
      return new Response(null, { status: 503 });
    }
    if (url === '/tt/v1/session') return Response.json(session);
    if (url === '/api/v9/me/preferences') return Response.json({ first_day_of_week: 0 });
    return Response.json([]);
  });
  assert.equal(await loadSession(), 'ok');
  assert.deepEqual(requested.slice(0, 2), ['/tt/v1/bootstrap', '/tt/v1/session']);
  assert.equal(state.wid, 9);
  assert.equal(state.prefs.first_day_of_week, 0);
});

test('a retired portal shell reloads once and an active shell keeps its error', async (t) => {
  const asset = new URL('https://portal.example.com/time-tracker/static/d5b8eaa439a771c3/js/router.js');
  const attempts = new Map();
  let reloads = 0;
  let status = 200;
  for (const [key, value] of Object.entries({
    navigator: { onLine: true },
    location: { reload: () => reloads++ },
    sessionStorage: { getItem: (k) => attempts.get(k), setItem: (k, v) => attempts.set(k, v) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, asset);
    assert.deepEqual(options, { method: 'HEAD', cache: 'no-store' });
    return new Response(null, { status });
  });
  assert.equal(await reloadRetiredRelease(() => true, asset), false);
  status = 403;
  assert.equal(await reloadRetiredRelease(() => true, asset), false);
  status = 404;
  assert.equal(await reloadRetiredRelease(() => false, asset), false);
  assert.equal(await reloadRetiredRelease(() => true, asset), true);
  assert.equal(await reloadRetiredRelease(() => true, asset), false);
  assert.equal(reloads, 1);
});
