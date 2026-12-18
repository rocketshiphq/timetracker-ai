import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
  constructor(tag = '', text = '') {
    this.tag = tag; this.text = text; this.children = []; this.attrs = {}; this.handlers = {}; this.style = {}; this.open = false;
    const classes = new Set(); this.classList = { add: (...xs) => xs.forEach((x) => classes.add(x)), contains: (x) => classes.has(x) };
  }
  append(...xs) { for (let x of xs) { if (!(x instanceof Element)) x = new Element('', String(x)); x.parent = this; this.children.push(x); } }
  replaceChildren(...xs) { this.children = []; this.text = ''; this.append(...xs); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(k, fn) { this.handlers[k] = fn; }
  removeEventListener() {}
  get textContent() { return this.text + this.children.map((x) => x.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = String(v); }
  get value() { return this._value ?? this.children.find((x) => x.selected)?.value ?? this.children[0]?.value ?? ''; }
  set value(v) { this._value = String(v); }
  all() { return [this, ...this.children.flatMap((x) => x.all())]; }
  querySelector(s) { return this.all().slice(1).find((x) => s.split(',').some((p) => p.trim() === x.tag || (p.trim().startsWith('.') && x.classList.contains(p.trim().slice(1))))) || null; }
  querySelectorAll(s) { return this.all().slice(1).filter((x) => s.split(',').some((p) => p.trim() === x.tag || (p.trim().startsWith('.') && x.classList.contains(p.trim().slice(1))))); }
  getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0 }; }
  focus() {} showModal() { this.open = true; } close() { this.open = false; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); }
}
const response = (data) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(data) });
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const click = (root, label) => { const el = root.all().find((x) => x.tag === 'button' && x.textContent === label); assert.ok(el, `${label} button`); el.handlers.click({ target: el, currentTarget: el }); };

test('mounted admin forms preserve rate privacy and offer safe invitation drafts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keys = ['Node', 'document', 'navigator', 'fetch', 'location', 'localStorage', 'window'];
  const original = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.Node = Element;
  const body = new Element('body');
  globalThis.document = { body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: (t) => new Element('', String(t)), getElementById: () => new Element('div'), addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  globalThis.window = { innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
  globalThis.location = { origin: 'http://localhost' };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const writes = [];
  const pending = [
    'guest+tag@example.com',
    'gate?keeper&desk@example.org',
    'one@example.com,two@example.com',
    'guest@example.com?bcc=other.example',
    'guest%0D%0ABcc@example.com',
    'guest@example.com\r\n',
    'guest\n@example.com',
    'guest@example\n.com',
    'guest@-example.com',
    'guest..tag@example.com',
  ].map((email, id) => ({ email, id: id + 1 }));
  let accountActive = true;
  const project = { id: 2, name: 'Budgeted project', estimated_hours: 8 };
  let finishStaleActuals, staleSignal;
  let actualsCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method !== 'GET') {
      const body = JSON.parse(opts.body || '{}');
      writes.push({ url, body });
      if (url === '/api/v9/organizations/2/invitations') return response({ data: body.emails });
      if (url.endsWith('/workspace_users/22') && body.reactivate === true) accountActive = true;
      return response({ name: 'Test', default_currency: 'USD' });
    }
    if (url.endsWith('/workspace_users')) return response([{ id: 22, uid: 11, name: 'Ada', email: 'ada@example.com', admin: false, active: true, account_active: accountActive, rate: 100, labor_cost: 30 }]);
    if (url.endsWith('/project_users?project_ids=2') || url.endsWith('/projects/2/tasks')) return response([]);
    if (url.endsWith('/projects/2/dashboard')) return response({ tracked_hours: 0, estimated_hours: null, by_user: [], by_task: [], by_week: [] });
    if (url.endsWith('/projects/2')) return response({ id: 2, name: 'Project', client_id: null, billable: true, rate: 100 });
    if (url.endsWith('/invitations')) return response(pending);
    if (url.endsWith('/groups') || url.startsWith('/api/v9/me/') || url.endsWith('/users')) return response([]);
    if (url.endsWith('/projects?active=both&per_page=500')) return response([project]);
    if (url.includes('/projects?') && new URL(url, 'http://localhost').searchParams.get('with_actual') === 'true') {
      if (++actualsCalls === 1) return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
      });
      if (actualsCalls === 3) {
        staleSignal = opts.signal;
        return new Promise((resolve) => { finishStaleActuals = () => resolve(response([{ ...project, actual_seconds: 7200 }])); });
      }
      return response([{ ...project, actual_seconds: 1800 }]);
    }
    if (url.endsWith('/tt/v1/session')) return response({ workspaces: [{ id: 1 }] });
    if (url.endsWith('/workspaces/1')) return response({ id: 1, name: 'Test', default_currency: 'USD', default_hourly_rate: 100, rounding: 1, rounding_minutes: 0 });
    throw new Error(`Unexpected ${url}`);
  };
  try {
    const { state } = await import('../js/state.js');
    const members = await import('../js/admin/members.js');
    const projects = await import('../js/admin/projects.js');
    const workspace = await import('../js/admin/workspace.js');
    const signInBase = 'https://time.example.com/portal&teams';
    Object.assign(state, { wid: 1, user: { id: 10 }, session: { web_base_url: signInBase, workspaces: [{ id: 1, organization_id: 2 }] }, clients: [], projects: [], members: [] });
    const m = new Element('main'); await members.mount(m); await settle();
    assert.match(m.textContent, /Recording an invitation does not send an email/);
    const drafts = m.all().filter((node) => String(node.attrs.href).startsWith('mailto:'));
    assert.deepEqual(drafts.map((node) => [node.tag, node.textContent, node.attrs['aria-label']]), [
      ['a', 'Draft email', 'Draft email for guest+tag@example.com'],
      ['a', 'Draft email', 'Draft email for gate?keeper&desk@example.org'],
    ]);
    assert.deepEqual(drafts.map((node) => new URL(node.attrs.href).pathname), [
      'guest%2Btag@example.com', 'gate%3Fkeeper%26desk@example.org',
    ]);
    for (const [index, node] of drafts.entries()) {
      const { searchParams } = new URL(node.attrs.href);
      assert.deepEqual([...searchParams.keys()], ['subject', 'body']);
      assert.equal(searchParams.get('subject'), 'Your TimeTracker invitation');
      assert.equal(searchParams.get('body'),
        `Hi [First name],\r\n\r\nYou’re invited to TimeTracker. Open the link below and sign in with ${pending[index].email}.\r\n\r\n${signInBase}/app/`);
    }
    assert.deepEqual(writes, []);
    m.all().find((node) => node.tag === 'textarea').value = 'new@example.com';
    click(m, 'Record invitations'); await settle();
    assert.deepEqual(writes, [{
      url: '/api/v9/organizations/2/invitations',
      body: { emails: ['new@example.com'], workspaces: [{ workspace_id: 1, admin: false }] },
    }]);
    assert.doesNotMatch(m.textContent, /Billable rate|Labour cost/);
    click(m, 'Edit'); await settle();
    assert.doesNotMatch(body.textContent, /Billable rate|Labour cost/);
    click(body, 'Save'); await settle();
    assert.deepEqual(writes.find((w) => w.url.endsWith('/workspace_users/22')).body, { role: 'user', inactive: false });
    accountActive = false;
    const disabled = new Element('main'); const disposeDisabled = await members.mount(disabled); await settle();
    assert.match(disabled.textContent, /Deactivated/);
    const actions = disabled.all().find((node) => node.attrs['aria-label'] === 'More actions for Ada');
    actions.handlers.click({ target: actions, currentTarget: actions });
    t.mock.timers.tick(1);
    click(body, 'Reactivate'); await settle();
    assert.deepEqual(writes.filter((w) => w.url.endsWith('/workspace_users/22')).at(-1).body, { reactivate: true });
    assert.doesNotMatch(disabled.textContent, /Deactivated/);
    disposeDisabled();
    const p = new Element('main'); const disposeProjects = await projects.mount(p, { rest: [] }); await settle();
    assert.doesNotMatch(p.textContent, /Hourly rate|Rate override|Labour cost/);
    assert.match(p.textContent, /Budgeted project/);
    assert.doesNotMatch(p.textContent, /0\.0 \/ 8 h/);
    const openLink = () => p.all().find((node) => node.tag === 'a' && node.textContent === 'Open');
    const linkBeforeActuals = openLink();
    assert.ok(linkBeforeActuals);
    t.mock.timers.tick(25000);
    await settle();
    assert.match(p.textContent, /Budgeted project/);
    click(p, 'Retry'); await settle();
    assert.match(p.textContent, /0\.5 \/ 8 h/);
    assert.equal(openLink() === linkBeforeActuals, true, 'tracked hours keep the original Open link');
    click(p, 'New project'); await settle();
    assert.doesNotMatch(body.textContent, /Hourly rate|Labour cost/);
    body.all().find((x) => x.attrs['aria-label'] === 'Project name').value = 'Private rate project';
    click(body, 'Create project'); await settle();
    const projectWrite = writes.find((x) => x.url.endsWith('/projects'));
    assert.ok(projectWrite);
    assert.equal('rate' in projectWrite.body, false);
    assert.equal('fixed_fee' in projectWrite.body, true);
    disposeProjects();
    assert.ok(staleSignal.aborted);
    finishStaleActuals(); await settle();
    assert.doesNotMatch(p.textContent, /2\.0 \/ 8 h/);
    const detail = new Element('main'); await projects.mount(detail, { rest: ['2'] }); await settle();
    assert.doesNotMatch(detail.textContent, /Rate override|Labour cost override|Workspace rate/);
    click(detail, 'Add member'); await settle();
    assert.doesNotMatch(body.textContent, /Billable rate|Labour cost/);
    click(body, 'Save'); await settle();
    const memberWrite = writes.find((x) => x.url.endsWith('/project_users'));
    assert.ok(memberWrite);
    assert.equal('rate' in memberWrite.body, false);
    assert.equal('labor_cost' in memberWrite.body, false);
    const w = new Element('main'); await workspace.mount(w); await settle();
    assert.doesNotMatch(w.textContent, /Hourly rate|Billable rate/);
    click(w, 'Save settings'); await settle();
    assert.equal('default_hourly_rate' in writes.find((x) => x.url === '/api/v9/workspaces/1').body, false);
  } finally {
    for (const [key, desc] of Object.entries(original)) if (desc) Object.defineProperty(globalThis, key, desc); else delete globalThis[key];
  }
});
