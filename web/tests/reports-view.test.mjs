import test from 'node:test';
import assert from 'node:assert/strict';

// Small DOM surface for mounting the actual view and dispatching its edit/bulk controls.
class Element {
  constructor(tag = '', text = '') {
    this.tag = tag; this.text = text; this.checked = false; this.children = []; this.attrs = {}; this.handlers = {}; this.dataset = {}; this.style = {};
    const classes = new Set();
    this.classList = { add: (...values) => values.forEach((v) => classes.add(v)), toggle: (value, on) => on ? classes.add(value) : classes.delete(value), contains: (v) => classes.has(v) };
  }
  append(...children) { children.forEach((c) => { if (!(c instanceof Element)) c = new Element('', String(c)); c.parent = this; this.children.push(c); }); }
  replaceChildren(...children) { this.children = []; this.text = ''; this.append(...children); }
  setAttribute(key, value) { this.attrs[key] = value; if (key.startsWith('data-')) this.dataset[key.slice(5)] = value; }
  getAttribute(key) { return this.attrs[key]; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(key, handler) { this.handlers[key] = handler; }
  removeEventListener() {}
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(text) { this.children = []; this.text = String(text); }
  get value() { return this._value ?? (this.tag === 'select' ? (this.children.find((c) => c.selected) || this.children[0])?.value : '') ?? ''; }
  set value(value) { this._value = String(value); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  querySelectorAll(selector) {
    return this.all().slice(1).filter((el) => selector.split(',').some((part) => {
      part = part.trim();
      if (part === 'input[data-entries]') return el.tag === 'input' && el.dataset.entries;
      if (part === 'input:checked') return el.tag === 'input' && el.checked;
      if (part.startsWith('.')) return el.classList.contains(part.slice(1));
      return el.tag === part;
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) {
    if (selector === 'dialog[open]' && this.tag === 'dialog' && this.open) return this;
    if (selector === '.popover' && this.classList.contains('popover')) return this;
    return this.parent?.closest(selector) || null;
  }
  getBoundingClientRect() { return { left: 0, right: 100, bottom: 30, top: 0 }; }
  focus() {} select() {} showModal() { this.open = true; } close() { this.open = false; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
}
const reply = (value) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => value, text: async () => JSON.stringify(value) });
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
const button = (root, label) => root.all().find((el) => el.tag === 'button' && el.textContent === label);
const control = (root, label) => root.all().find((el) => el.attrs['aria-label'] === label);
const click = (el) => { assert.ok(el, 'control exists'); el.handlers.click({ currentTarget: el, target: el }); };
const change = (el, value) => { el.value = value; el.handlers.change({ currentTarget: el, target: el }); };

async function surface(run) {
  const keys = ['Node', 'document', 'navigator', 'fetch', 'requestAnimationFrame', 'history', 'location', 'localStorage', 'window'];
  const originals = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.Node = Element;
  globalThis.document = { body: new Element('body'), createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: (text) => new Element('', String(text)), getElementById: () => new Element('div'), addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  globalThis.window = { innerWidth: 1200, innerHeight: 900, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.history = { replaceState() {} };
  globalThis.location = { origin: 'http://localhost', pathname: '/app/reports/summary', search: '' };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  try {
    const { state } = await import('../js/state.js');
    const { mount } = await import('../js/views/reports.js');
    Object.assign(state, { wid: 1, user: { id: 10, fullname: 'Owner' }, admin: true, tz: 'UTC', members: [{ id: 10, fullname: 'Owner' }],
      projects: [{ id: 2, name: 'Project', active: true }, { id: 4, name: 'Billable project', active: true, billable: true }], tasks: [{ id: 3, project_id: 2, name: 'Task' }], clients: [], tags: [],
      session: { workspaces: [{ id: 1 }], web_base_url: 'http://localhost' } });
    const entry = { id: 90, workspace_id: 1, user_id: 10, project_id: 2, task_id: 3, description: 'Actual entry', billable: false, duration: 61, start: '2026-09-14T09:00:17Z', stop: '2026-09-14T09:01:18Z', tag_ids: [] };
    const row = { user_id: 10, username: 'Owner', project_id: 2, task_id: 3, description: 'Actual entry', billable: false, tag_ids: [], time_entries: [{ id: 90, seconds: 300, start: entry.start, stop: entry.stop }] };
    const requests = [];
    let pinned = false;
    globalThis.fetch = async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push({ url, method: options.method, body });
      if (url.endsWith('/groups')) return reply([{ id: 11, name: 'Campaign Execution' }]);
      if (url.endsWith('/summary/time_entries')) return reply({
        groups: [{ id: body.grouping === 'users' ? 10 : 2, sub_groups: [{
          id: null, title: 'Actual entry', seconds: 7200, rates: [],
          ...(body.slice_by || body.include_billable_seconds ? { billable_seconds: 900 } : {}),
        }] }],
        metrics: {
          total_seconds: 7200, billable_seconds: 900, tracked_days: 1,
          by_day: { '2026-09-14': { seconds: 7200, billable_seconds: 900 } },
          distribution: [{ id: body.slice_by === 'users' ? 10 : 2, seconds: 7200 }],
        },
      });
      if (url.endsWith('/search/time_entries')) return reply([row]);
      if (url.endsWith('/weekly/time_entries')) return reply([{ user_id: 10, project_id: 2, seconds: [61, 0, 0, 0, 0, 0, 0] }]);
      if (url.endsWith('/saved_reports/4/pin')) { pinned = options.method === 'PUT'; return reply({ pinned }); }
      if (url.includes('/saved_reports')) return reply([{ id: 4, user_id: 10, name: 'Saved test', kind: 'weekly', pinned, params: { start_date: '2026-09-14', end_date: '2026-09-20' }, schedule: { frequency: 'weekly' } },
        { id: 5, user_id: 11, name: 'Team report', kind: 'summary', pinned: false, team_visible: true, params: { period: 'this_week' } },
        { id: 6, user_id: 11, name: 'Custom team', kind: 'custom', pinned: false, team_visible: true, params: {} }]);
      if (url.endsWith('/time_entries/90')) {
        if (options.method === 'PATCH') return reply({ success: [90], failure: [] });
        return reply(options.method === 'PUT' ? { ...entry, ...body } : entry);
      }
      throw new Error(`Unexpected request ${url}`);
    };
    await run({ state, mount, entry, row, requests });
  } finally {
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
}
const info = (sub) => ({ sub, query: new URLSearchParams('from=2026-09-14&to=2026-09-20&rounding=1&rounding_minutes=5') });

test('real Reports mount renders Summary, task/rounding filters, Weekly seconds and Saved creator/schedule controls', async () => surface(async ({ mount, requests }) => {
  for (const tab of ['summary', 'weekly', 'saved']) {
    const root = new Element('main');
    const cleanup = await mount(root, info(tab)); await settle();
    assert.doesNotMatch(root.textContent, /Could not load/);
    assert.ok(root.all().some((el) => el.tag === 'a' && el.attrs.href === '/app/admin/profitability'));
    if (tab === 'summary') {
      assert.ok(control(root, 'Tasks: all'));
      assert.equal(control(root, 'Clients: all'), undefined);
      assert.equal(control(root, 'Tags: all'), undefined);
      assert.ok(control(root, 'Teams: all')); assert.ok(control(root, 'Members: all'));
      assert.doesNotMatch(root.textContent, /billable|Amount/i);
      assert.equal(root.querySelector('.rp-chart-legend'), null);
      assert.match(root.textContent, /2:00:00Total hours2 hAverage daily hours1 tracked day/);
      assert.match(root.textContent, /Breakdown total2:00:00100%/);
      assert.match(root.textContent, /Member distribution/);
      change(control(root, 'Slice by'), 'projects'); await settle();
      assert.match(root.textContent, /Project distribution/);
      assert.equal(requests.filter((r) => r.url.endsWith('/summary/time_entries')).at(-1).body.slice_by, 'projects');
      change(control(root, 'Group by'), 'users'); await settle();
      assert.match(root.textContent, /Project distribution/);
      assert.match(root.textContent, /Member and description breakdown/);
      assert.match(control(root, 'View detailed entries for Owner').attrs.href, /users=10/);
      change(control(root, 'Stack by'), 'projects'); await settle();
      assert.equal(requests.filter((r) => r.url.endsWith('/summary/time_entries')).at(-1).body.stack_by, 'projects');
      change(control(root, 'Rounding'), '0'); await settle();
      assert.equal(requests.filter((r) => r.url.endsWith('/summary/time_entries')).at(-1).body.rounding, 0);
    } else if (tab === 'weekly') {
      assert.match(root.textContent, /0:01:01/);
      change(control(root, 'Weekly group by'), 'projects'); await settle();
      assert.equal(requests.filter((r) => r.url.endsWith('/weekly/time_entries')).at(-1).body.grouping, 'projects');
    } else {
      assert.match(root.textContent, /Saved test/); assert.match(root.textContent, /Creator/); assert.match(root.textContent, /weekly/);
      assert.ok(button(root, 'Share')); assert.ok(button(root, 'Scheduled: weekly'));
      assert.ok(control(root, 'Pin Team report'));
      assert.ok(root.all().some((el) => el.tag === 'a' && el.attrs.href === '/app/reports/custom?id=6'));
      click(control(root, 'Pin Saved test')); await settle();
      assert.equal(requests.at(-2).method, 'PUT');
      assert.equal(requests.at(-2).url.endsWith('/saved_reports/4/pin'), true);
      assert.equal(control(root, 'Unpin Saved test').attrs['aria-pressed'], 'true');
      click(control(root, 'Unpin Saved test')); await settle();
      assert.equal(control(root, 'Pin Saved test').attrs['aria-pressed'], 'false');
    }
    cleanup();
  }
}));

test('Detailed selection submits bulk edits and editor fetches unrounded duration, preserving seconds', async () => surface(async ({ mount, requests }) => {
  const root = new Element('main');
  const cleanup = await mount(root, info('detailed')); await settle();
  assert.doesNotMatch(root.textContent, /Could not load/);
  assert.match(root.textContent, /2:00:00Total hours/);
  assert.doesNotMatch(root.textContent, /billable|Amount/i);
  const select = control(root, 'Select all loaded editable entries'); select.checked = true; select.handlers.change();
  assert.match(root.textContent, /1 selected/);
  click(button(root, 'Description')); await settle();
  const bulkDialog = document.body.all().find((el) => el.tag === 'dialog');
  control(bulkDialog, 'Description for selected entries').value = 'Bulk edit';
  click(button(bulkDialog, 'Apply')); await settle();
  assert.deepEqual(requests.find((r) => r.method === 'PATCH').body, [{ op: 'replace', path: '/description', value: 'Bulk edit' }]);
  click(button(root, 'Edit')); await settle();
  const dialog = document.body.all().find((el) => el.tag === 'dialog'); assert.ok(dialog);
  assert.equal(control(dialog, 'Duration').value, '0:01:01');
  control(dialog, 'Description').value = 'Edited safely';
  click(button(dialog, 'Save')); await settle();
  const write = requests.find((r) => r.method === 'PUT');
  assert.equal(write.body.description, 'Edited safely');
  assert.equal('duration' in write.body, false); assert.equal('start' in write.body, false);
  cleanup();
}));


test('A member can assign a project inside the Detailed edit dialog without changing recorded time', async () => surface(async ({ state, mount, entry, row, requests }) => {
  state.admin = false;
  entry.project_id = row.project_id = null;
  entry.task_id = row.task_id = null;
  const root = new Element('main');
  const cleanup = await mount(root, info('detailed')); await settle();
  click(button(root, 'Edit')); await settle();
  const dialog = document.body.querySelector('dialog');
  const project = button(dialog, 'Choose project');
  assert.equal(project.parent.querySelector('.label').textContent, 'Project');
  click(project);
  // The browser makes any picker outside the modal inert.
  const search = control(dialog, 'Search projects');
  assert.ok(search);
  dialog.handlers.keydown({ key: 'Enter', target: search, defaultPrevented: true });
  click(button(dialog, 'Billable project'));
  assert.equal(requests.some((r) => r.method === 'PUT'), false);
  assert.equal(project.textContent, 'Billable project');
  click(button(dialog, 'Save')); await settle();
  const writes = requests.filter((r) => r.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { project_id: 4, _billable_on_assignment: true, _base: { project_id: null } });
  cleanup();
}));

test('Individual and bulk report edits request the project billing default on first assignment', async () => surface(async ({ mount, requests }) => {
  const root = new Element('main');
  const cleanup = await mount(root, info('detailed')); await settle();
  click(button(root, 'Edit')); await settle();
  const dialog = document.body.all().find((el) => el.tag === 'dialog');
  click(button(dialog, 'Project / Task')); await new Promise((resolve) => setTimeout(resolve, 1));
  click(button(document.body, 'Billable project'));
  click(button(dialog, 'Save')); await settle();
  const write = requests.find((r) => r.method === 'PUT');
  assert.equal(write.body.project_id, 4);
  assert.equal(write.body._billable_on_assignment, true);
  assert.equal('billable' in write.body, false);
  const select = control(root, 'Select all loaded editable entries'); select.checked = true; select.handlers.change();
  click(button(root, 'Project')); await new Promise((resolve) => setTimeout(resolve, 1));
  click(button(document.body, 'Billable project')); await settle();
  const patch = requests.find((r) => r.method === 'PATCH');
  assert.ok(patch.body.some((op) => op.path === '/project_id' && op.value === 4));
  assert.ok(patch.body.some((op) => op.path === '/_billable_on_assignment' && op.value === true));
  assert.ok(patch.body.every((op) => op.path !== '/billable'));
  cleanup();
}));


test('Detailed UI hides edits and disables selection for another member’s rows', async () => surface(async ({ state, mount }) => {
  state.admin = false; state.user = { id: 20, fullname: 'Different member' };
  const root = new Element('main');
  const cleanup = await mount(root, info('detailed')); await settle();
  assert.equal(button(root, 'Edit'), undefined);
  assert.equal(control(root, 'Select all loaded editable entries').disabled, true);
  cleanup();
}));

test('Grouped Detailed selection counts distinct entry IDs and saved schedule submits existing endpoint', async () => surface(async ({ mount, row, requests }) => {
  row.time_entries.push({ ...row.time_entries[0], id: 91 });
  const root = new Element('main');
  let cleanup = await mount(root, info('detailed')); await settle();
  const select = control(root, 'Select all loaded editable entries'); select.checked = true; select.handlers.change();
  assert.match(root.textContent, /2 selected/); cleanup();
  cleanup = await mount(root, info('saved')); await settle();
  click(button(root, 'Scheduled: weekly')); await settle();
  const dialog = document.body.all().find((el) => el.tag === 'dialog');
  control(dialog, 'Frequency').value = 'daily';
  click(button(dialog, 'Save schedule')); await settle();
  const write = requests.find((r) => r.method === 'PUT' && r.url.endsWith('/schedule'));
  assert.equal(write.body.frequency, 'daily');
  cleanup();
}));

test('a legacy report filter is visible and removable without clearing other report filters', async () => surface(async ({ mount, requests }) => {
  const root = new Element('main');
  const report = info('summary');
  report.query.set('billable', 'yes');
  report.query.set('projects', '2');
  report.query.set('advanced', JSON.stringify({ match: 'all', rules: [
    { field: 'billable', op: 'is', value: true },
    { field: 'description', op: 'contains', value: 'Actual' },
  ] }));
  const cleanup = await mount(root, report); await settle();
  const latest = () => requests.filter((r) => r.url.endsWith('/summary/time_entries')).at(-1).body;
  const remove = button(root, 'Remove legacy filters');
  assert.equal(remove.parent.hidden, false);
  assert.equal(latest().billable, true);
  assert.equal(latest().advanced_filters.rules.length, 2);
  click(remove); await settle();
  assert.equal(remove.parent.hidden, true);
  assert.equal('billable' in latest(), false);
  assert.deepEqual(latest().project_ids, [2]);
  assert.deepEqual(latest().advanced_filters.rules, [{ field: 'description', op: 'contains', value: 'Actual' }]);
  cleanup();
}));
