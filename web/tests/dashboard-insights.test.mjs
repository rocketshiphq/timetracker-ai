import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM needed by the real Insights mount; requests resolve in controlled order.
class Element {
  constructor(tag = '', text = '') { this.tag = tag; this.text = text; this.children = []; this.attrs = {}; this.handlers = {}; this.classList = { add() {} }; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children.map((c) => c instanceof Element ? c : new Element('', String(c))); }
  setAttribute(key, value) { this.attrs[key] = value; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(key, handler) { this.handlers[key] = handler; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}
let state, mount;
const originalGlobals = Object.fromEntries(['Node', 'document', 'navigator', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
before(async () => {
  globalThis.Node = Element;
  globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Element('', text) };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  ({ state } = await import('../js/state.js'));
  ({ mount } = await import('../js/views/insights.js'));
});
after(() => {
  for (const [key, descriptor] of Object.entries(originalGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
const reply = (value) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => value, text: async () => JSON.stringify(value) });

function requests() {
  const pending = [];
  globalThis.fetch = (url) => new Promise((resolve, reject) => pending.push({ url, resolve: (value) => resolve(reply(value)), reject }));
  return pending;
}
function button(root, label) { return root.all().find((n) => n.tag === 'button' && n.textContent === label); }

test('Insights ignores old summary success/error and never paints after unmount', async () => {
  state.wid = 1100001; state.admin = true; state.prefs.first_day_of_week = 1;
  const pending = requests(), root = new Element();
  const cleanup = await mount(root);
  const old = pending.find((p) => p.url.includes('/summary'));
  button(root, 'This week').handlers.click();
  const current = pending.at(-1);
  current.resolve({ narrative: 'Current week result' }); await settle();
  old.resolve({ narrative: 'Stale result' }); await settle();
  assert.match(root.textContent, /Current week result/);
  assert.doesNotMatch(root.textContent, /Stale result/);
  button(root, 'Last month').handlers.click(); const obsolete = pending.at(-1);
  button(root, 'This month').handlers.click(); const latest = pending.at(-1);
  latest.resolve({ narrative: 'Latest month result' }); await settle();
  obsolete.reject(new Error('late failure')); await settle();
  assert.match(root.textContent, /Latest month result/);
  assert.doesNotMatch(root.textContent, /offline/);
  button(root, 'Last week').handlers.click(); const leaving = pending.at(-1);
  cleanup(); const before = root.textContent;
  leaving.resolve({ narrative: 'Result after leaving page' }); await settle();
  pending.find((p) => p.url.includes('/digests')).resolve([{ title: 'Late digest' }]); await settle();
  assert.equal(root.textContent, before);
});

test('Insights failure offers retry for same selected range and default week starts Monday', async () => {
  state.prefs.first_day_of_week = undefined;
  const pending = requests(), root = new Element();
  const cleanup = await mount(root);
  const first = pending.find((p) => p.url.includes('/summary'));
  const start = new URL(first.url, 'http://localhost').searchParams.get('start_date');
  assert.equal(new Date(start + 'T12:00:00Z').getUTCDay(), 1);
  assert.match(first.url, /narrative=false/);
  first.reject(new Error('network failure')); await settle();
  const retry = button(root, 'Try again'); assert.ok(retry);
  retry.handlers.click(); assert.equal(pending.at(-1).url, first.url);
  pending.at(-1).resolve({ narrative: 'Recovered' }); await settle();
  assert.match(root.textContent, /Recovered/);
  cleanup();
});
