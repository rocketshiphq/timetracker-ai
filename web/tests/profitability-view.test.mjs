import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
  constructor(tag = '', text = '') {
    this.tag = tag; this.text = text; this.children = []; this.attrs = {}; this.handlers = {}; this.style = {};
    const classes = new Set();
    this.classList = { add: (...values) => values.forEach((value) => classes.add(value)),
      toggle: (value, on) => on ? classes.add(value) : classes.delete(value), contains: (value) => classes.has(value) };
  }
  append(...items) { for (let item of items) { if (!(item instanceof Element)) item = new Element('', String(item)); item.parent = this; this.children.push(item); } }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items); }
  setAttribute(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key]; }
  addEventListener(key, handler) { this.handlers[key] = handler; }
  removeEventListener() {}
  get textContent() { return this.text + this.children.map((item) => item.textContent).join(''); }
  set textContent(value) { this.children = []; this.text = String(value); }
  get value() { return this._value ?? this.children.find((child) => child.selected)?.value ?? this.children[0]?.value ?? ''; }
  set value(value) { this._value = String(value); }
  all() { return [this, ...this.children.flatMap((child) => child.all())]; }
  querySelector(selector) { return this.all().slice(1).find((item) => item.tag === selector) || null; }
  focus() {}
}
const reply = (value) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(value) });
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('profitability view only sends aggregate filters and explains suppressed financials', async () => {
  const keys = ['Node', 'document', 'navigator', 'fetch', 'history', 'location', 'localStorage', 'window'];
  const original = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.Node = Element;
  globalThis.document = { body: new Element('body'), createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: (text) => new Element('', String(text)) };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  globalThis.window = { innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
  globalThis.history = { replaceState() {} };
  globalThis.location = { origin: 'http://localhost' };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const requests = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (url.endsWith('/profitability/report')) {
      requests.push(JSON.parse(opts.body));
      return reply({ grouping: requests.at(-1).grouping, rows: [{ id: 2, name: 'Project', currency: 'USD', hours: 10,
        billable_hours: 10, uncosted_hours: 0, revenue: null, labor_cost: null, profit: null, margin_pct: null,
        financials_hidden: 'At least 3 people must have tracked time in this group' }],
      totals_by_currency: {}, hidden_groups_by_currency: { USD: 1 }, fixed_fee_note: 'Fixed fees counted once.' });
    }
    if (url.endsWith('/workspaces/1')) return reply({ default_currency: 'USD' });
    if (url.endsWith('/projects')) return reply([{ id: 2, workspace_id: 1, name: 'Project' }]);
    if (url.endsWith('/clients')) return reply([{ id: 3, workspace_id: 1, name: 'Client' }]);
    if (url.endsWith('/tags') || url.endsWith('/tasks') || url.endsWith('/favorites')) return reply([]);
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    const { state } = await import('../js/state.js');
    const { mount } = await import('../js/admin/profitability.js');
    Object.assign(state, { wid: 1, admin: true, prefs: { first_day_of_week: 1 }, projects: [], clients: [], tags: [], tasks: [] });
    const root = new Element('main');
    const cleanup = await mount(root, { query: new URLSearchParams('from=2026-09-14&to=2026-09-20&users=10&tasks=5&q=person') });
    await settle();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], { start_date: '2026-09-14', end_date: '2026-09-20', grouping: 'projects' });
    assert.match(root.textContent, /fewer than 3 people/);
    assert.doesNotMatch(root.textContent, /Revenue \/ hour|Hourly rate|\$0\.00/);
    assert.equal(root.all().some((item) => item.attrs['aria-label'] === 'Users'), false);
    const grouping = root.all().find((item) => item.attrs['aria-label'] === 'Group profitability by');
    grouping.value = 'clients'; grouping.handlers.change(); await settle();
    assert.equal(requests.at(-1).grouping, 'clients');
    cleanup();
  } finally {
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});
