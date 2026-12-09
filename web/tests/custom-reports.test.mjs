import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
  constructor(tag = '', text = '') {
    this.tag = tag; this.text = text; this.children = []; this.attrs = {}; this.handlers = {}; this.style = {};
    this.classList = { add() {} };
  }
  append(...items) { for (let item of items) { if (!(item instanceof Element)) item = new Element('', String(item)); this.children.push(item); } }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items); }
  addEventListener(name, handler) { this.handlers[name] = handler; }
  setAttribute(name, value) { this.attrs[name] = value; }
  removeAttribute(name) { delete this.attrs[name]; }
  remove() {}
  click() {}
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = String(v); }
  set value(v) { this._value = String(v); }
  get value() { return this._value ?? this.children.find((c) => c.selected)?.value ?? this.children[0]?.value ?? ''; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}
const reply = (value) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(value) });
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('pivot matrix preserves project rows, member columns and totals', async () => {
  const { pivotMatrix, sortGroupRows } = await import('../js/views/custom-reports.js');
  const matrix = pivotMatrix([
    { name: 'Client A', seconds: 10800, subs: [{ id: 1, label: 'Ana', seconds: 7200 }, { id: 2, label: 'Sam', seconds: 3600 }] },
    { name: 'Client B', seconds: 1800, subs: [{ id: 2, label: 'Sam', seconds: 1800 }] },
  ]);
  assert.deepEqual(matrix.columns.map((c) => c.label), ['Ana', 'Sam']);
  assert.deepEqual(matrix.rows.map((r) => r.values), [[7200, 3600], [0, 1800]]);
  assert.deepEqual(matrix.rows.map((r) => r.total), [10800, 1800]);
  const sorted = sortGroupRows([
    { name: 'Beta', seconds: 1800, subs: [{ label: 'Ana', seconds: 600 }, { label: 'Zoë', seconds: 1200 }] },
    { name: 'Alpha', seconds: 3600, subs: [{ label: 'Zoë', seconds: 2400 }, { label: 'Ana', seconds: 1200 }] },
  ], 'duration', 'desc');
  assert.deepEqual(sorted.map((g) => g.name), ['Alpha', 'Beta']);
  assert.deepEqual(sorted.map((g) => g.subs.map((s) => s.label)), [['Zoë', 'Ana'], ['Zoë', 'Ana']]);
});

test('custom report mount edits chart collection, saves and renders server duration', async () => {
  const old = Object.fromEntries(['Node', 'document', 'navigator', 'fetch', 'history', 'setTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  globalThis.Node = Element;
  globalThis.document = { body: new Element('body'), createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createTextNode: (text) => new Element('', String(text)), getElementById: () => new Element('div'), dispatchEvent() {} };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, clipboard: { writeText: async () => {} } }, configurable: true });
  globalThis.history = { replaceState() {} };
  globalThis.setTimeout = () => 1;
  let created;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, method: options.method });
    if (url.endsWith('/share')) return reply({ share_token: 'shared', url: 'https://example.test/shared' });
    if (url.includes('/export?')) return { ...reply(''), blob: async () => new Blob(['ok']), headers: new Headers({ 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="chart.csv"' }) };
    if (options.method === 'POST') {
      created = JSON.parse(options.body);
      return reply({ ...created, id: 42, user_id: 10, kind: 'custom' });
    }
    if (options.method === 'PUT') {
      created = JSON.parse(options.body);
      return reply({ ...created, id: 42, user_id: 10, kind: 'custom' });
    }
    assert.equal(url.includes('/custom_reports/42/run'), true);
    return reply({ charts: [{ chart: { ...created.charts[0], type: 'total' }, start_date: '2026-09-14', end_date: '2026-09-20',
      stats: { total_seconds: 7200, billable_seconds: 3600, active_days: 1, average_daily_seconds: 7200 },
      data: { groups: [{ id: 2, sub_groups: [{ id: 10, seconds: 7200 }] }] } },
      { chart: { ...created.charts[1], type: 'entries' }, start_date: '2026-09-14', end_date: '2026-09-20',
        data: [{ start: '2026-09-14T09:00:00', stop: '2026-09-14T10:00:00', user: 'Owner', client: '', project: 'Project',
          task: '', description: 'Work', tags: [], billable: true, seconds: 3600 }] }] });
  };
  try {
    const { state } = await import('../js/state.js');
    const { mount } = await import('../js/views/custom-reports.js');
    Object.assign(state, { wid: 1, user: { id: 10, fullname: 'Owner' }, members: [{ id: 10, fullname: 'Owner' }],
      projects: [{ id: 2, name: 'Project' }], clients: [], tasks: [], tags: [] });
    const el = new Element('section');
    const cleanup = await mount(el, { query: new URLSearchParams() });
    assert.ok(el.textContent.includes('Chart 1'));
    const button = (text) => el.all().find((x) => x.tag === 'button' && x.textContent === text);
    button('Add chart').handlers.click();
    assert.ok(el.textContent.includes('Chart 2'));
    button('Save and run').handlers.click();
    await settle();
    assert.equal(created.charts.length, 2);
    assert.ok(el.textContent.includes('2:00:00'));
    assert.doesNotMatch(el.textContent, /billable/i);
    assert.ok(el.textContent.includes('Average per tracked day'));
    assert.ok(el.textContent.includes('Stop'));
    assert.ok(el.textContent.includes('2026-09-14T10:00:00'));
    button('Edit').handlers.click();
    const heading = el.all().find((x) => x.attrs['aria-label'] === 'Chart 1 title');
    heading.value = 'Edited chart'; heading.handlers.input({ target: heading });
    button('Save and run').handlers.click();
    await settle();
    assert.equal(created.charts[0].title, 'Edited chart');
    assert.ok(requests.some((r) => r.method === 'PUT' && r.url.endsWith('/custom_reports/42')));
    button('Share link').handlers.click();
    await settle();
    assert.ok(requests.some((r) => r.url.endsWith('/custom_reports/42/share')));
    const projects = el.all().find((x) => x.attrs['aria-label'] === 'Run projects');
    projects.selectedOptions = [{ value: '2' }]; projects.handlers.change();
    await settle();
    assert.ok(requests.some((r) => r.url.includes('/custom_reports/42/run?project_ids=2')));
    button('CSV').handlers.click();
    await settle();
    assert.ok(requests.some((r) => r.url.includes('/custom_reports/42/charts/') && r.url.includes('format=csv') && r.url.includes('project_ids=2')));
    cleanup();
  } finally {
    for (const [key, descriptor] of Object.entries(old)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
});
