import test from 'node:test';
import assert from 'node:assert/strict';

// CSS custom properties become declarations only through setProperty.
class Style {
  #properties = new Map();
  setProperty(name, value) { this.#properties.set(name, String(value)); }
  getPropertyValue(name) { return this.#properties.get(name) || ''; }
}

class Element {
  constructor(text = '') {
    this.text = text;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.dataset = {};
    this.style = new Style();
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
    };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(event, listener) { this.listeners[event] = listener; }
  focus() { document.activeElement = this; }
  select() {}
  getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0 }; }
  insertBefore(node, before) {
    node.remove();
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
    node.parent = this;
  }
  remove() {
    if (this.parent) {
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    }
  }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.text = value; this.replaceChildren(); }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(child.classes.has(selector.slice(1)) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

async function withCalendar(t, run) {
  globalThis.Node = Element;
  globalThis.document = {
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    createTextNode: (text) => new Element(text),
  };
  t.after(() => {
    delete globalThis.Node;
    delete globalThis.document;
  });
  const { state } = await import('../js/state.js');
  const { cache, refreshCurrent } = await import('../js/data.js');
  const { createCalendarView } = await import('../js/calendar.js');
  const { createListView } = await import('../js/listview.js');
  state.projects = [
    { id: 1, name: 'Studio', color: '#d23155' },
    { id: 2, name: 'Planning', color: '#3553e7' },
  ];
  const container = new Element();
  // A Friday-start calendar can have the weekend between visible working days.
  let days = ['2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19'];
  let tick;
  t.mock.method(globalThis, 'setInterval', (fn) => { tick = fn; });
  const cal = createCalendarView(container, { getDays: () => days, showEvents: () => false });
  try {
    await run({ container, cache, refreshCurrent, createListView, state, render: cal.render, tick, selectDays: (value) => { days = value; cal.render(); } });
  } finally {
    cal.destroy();
    cache.clear();
    refreshCurrent();
  }
}

function entry(id, project_id, start, stop, extras = {}) {
  return { id, project_id, start, stop, duration: stop ? (Date.parse(stop) - Date.parse(start)) / 1000 : -1, ...extras };
}

test('calendar sets each project colour as a CSS declaration and preserves layout styles', async (t) => withCalendar(t, ({ container, cache, render }) => {
  cache.set(1, entry(1, 1, '2026-11-13T09:00:00Z', '2026-11-13T10:00:00Z'));
  cache.set(2, entry(2, 2, '2026-11-16T09:00:00Z', '2026-11-16T10:00:00Z'));
  cache.set(3, entry(3, 3, '2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z', { project_color: '#a95b38' }));
  render();
  const blocks = container.querySelectorAll('.cal-block');
  assert.deepEqual(blocks.map((block) => block.style.getPropertyValue('--c')), ['#d23155', '#3553e7', '#a95b38']);
  assert.deepEqual(blocks.map((block) => block.style.height), ['48px', '48px', '48px']);
}));

test('weekly project summaries count visible time only and refresh on a running tick', async (t) => withCalendar(t, ({ container, cache, refreshCurrent, render, tick, selectDays }) => {
  const now = t.mock.method(Date, 'now', () => Date.parse('2026-11-16T10:30:00Z'));
  cache.set(1, entry(1, 1, '2026-11-13T23:30:00Z', '2026-11-14T01:00:00Z'));
  cache.set(2, entry(2, 1, '2026-11-16T10:00:00Z', null));
  cache.set(3, entry(3, 2, '2026-11-15T10:00:00Z', '2026-11-15T12:00:00Z'));
  cache.set(4, entry(4, null, '2026-11-16T09:00:00Z', '2026-11-16T09:05:00Z'));
  refreshCurrent();
  render();
  const items = () => container.querySelectorAll('.cal-project-total').map((row) => [row.querySelector('.dot').style.background, row.textContent]);
  assert.deepEqual(items(), [['#d23155', 'Studio1:00:00'], ['#7a8699', 'No project0:05:00']]);
  now.mock.mockImplementation(() => Date.parse('2026-11-16T10:30:30Z'));
  tick();
  assert.deepEqual(items(), [['#d23155', 'Studio1:00:30'], ['#7a8699', 'No project0:05:00']]);
  selectDays(['2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19']);
  assert.deepEqual(items(), [['#d23155', 'Studio2:00:30'], ['#3553e7', 'Planning2:00:00'], ['#7a8699', 'No project0:05:00']]);
  selectDays(['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']);
  assert.deepEqual(items(), []);
  selectDays(['2026-11-16']);
  assert.deepEqual(items(), []);
}));

test('List and Week count the same overnight slices and both List rows select the original entry', async (t) => withCalendar(t, ({ container, cache, createListView, state, selectDays }) => {
  state.tz = 'Asia/Kolkata';
  state.session = { workspaces: [] };
  const listHost = new Element();
  const list = createListView(listHost, () => ({ startKey: '2026-11-16', endKey: '2026-11-22' }));
  try {
    cache.set(1, entry(1, 1, '2026-11-15T17:30:00Z', '2026-11-15T19:00:00Z'));
    cache.set(2, entry(2, 2, '2026-11-16T18:00:00Z', '2026-11-16T20:00:00Z'));
    selectDays(['2026-11-16', '2026-11-17']);
    list.render();
    const week = container.querySelectorAll('.cal-tot').map((node) => node.textContent);
    assert.deepEqual(week, ['1:00:00', '1:30:00']);
    assert.deepEqual(listHost.querySelectorAll('.day-total').map((node) => node.textContent), [...week].reverse());
    assert.equal(listHost.querySelector('.week-total').textContent, '2:30:00');
    assert.match(listHost.querySelector('.week-head').textContent, /2 entries/);
    const rows = listHost.querySelectorAll('.entry').filter((row) => row.attrs['data-id'] === '2');
    assert.deepEqual(rows.map((row) => row.querySelector('.dur').textContent), ['1:30:00', '0:30:00']);
    rows[0].querySelector('.sel').listeners.change({ target: { checked: true } });
    assert.equal(listHost.querySelectorAll('.sel').filter((box) => box.checked).length, 2);
    assert.match(listHost.querySelector('.bulk-bar').textContent, /1 selected/);
  } finally {
    list.destroy();
    state.tz = 'UTC';
    state.session = null;
  }
}));

test('both List editors shorten one overnight entry to an exact duration', async (t) => withCalendar(t, async ({ cache, createListView, state }) => {
  const original = entry(1, 1, '2026-11-16T20:00:37Z', '2026-11-17T18:00:37Z', { workspace_id: 1 });
  const patches = [];
  const listHost = new Element();
  document.body = new Element();
  document.addEventListener = document.removeEventListener = () => {};
  globalThis.window = { innerWidth: 900, innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  const prior = { session: state.session, online: state.online };
  Object.assign(state, { session: { workspaces: [] }, online: true });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { start, stop } = JSON.parse(options.body);
    patches.push({ start, stop });
    return Response.json(entry(1, 1, start, stop, { workspace_id: 1 }));
  });
  const list = createListView(listHost, () => ({ startKey: '2026-11-16', endKey: '2026-11-22' }));
  const open = (selector) => {
    cache.set(1, original);
    list.render();
    const button = listHost.querySelector(selector);
    button.listeners.click({ currentTarget: button });
    return document.body.children.at(-1).children[0];
  };
  const submit = async (form) => {
    form.listeners.submit({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const expected = { start: original.start, stop: '2026-11-16T23:00:37Z' };
  try {
    const quick = open('.dur');
    const input = quick.querySelector('.input');
    assert.equal(input.value, '22:00:00');
    assert.equal(quick.querySelector('.btn-primary').textContent, 'Save');
    input.value = '3h';
    await submit(quick);
    assert.deepEqual(patches.pop(), expected);
    assert.equal(listHost.querySelectorAll('.entry').length, 1);
    assert.equal(listHost.querySelector('.dur').textContent, '3:00:00');

    const full = open('.range');
    const duration = full.querySelectorAll('.input').find((field) => field.attrs['aria-label'] === 'Duration');
    duration.value = 'invalid';
    duration.listeners.input();
    await submit(full);
    assert.equal(patches.length, 0);
    assert.match(full.querySelector('.err-text').textContent, /duration/);
    duration.value = '3h';
    duration.listeners.input();
    await submit(full);
    assert.deepEqual(patches.pop(), expected);

    await submit(open('.range'));
    assert.deepEqual(patches.pop(), { start: original.start, stop: original.stop });

    const manual = open('.range');
    const stop = manual.querySelectorAll('.input').find((field) => field.attrs['aria-label'] === 'Stop time');
    stop.value = '01:00';
    stop.listeners.input();
    await submit(manual);
    assert.deepEqual(patches.pop(), { start: original.start, stop: '2026-11-17T01:00:00Z' });
  } finally {
    list.destroy();
    Object.assign(state, prior);
    delete globalThis.window;
  }
}));

test('Manual uses the displayed date and List can open it for a specific day', async (t) => withCalendar(t, async ({ cache, createListView, state }) => {
  const { createTimerBar } = await import('../js/timerbar.js');
  state.session = { workspaces: [] };
  const bar = createTimerBar({ getDate: () => '2026-11-16' });
  const listHost = new Element();
  const list = createListView(listHost, () => ({ startKey: '2026-11-16', endKey: '2026-11-22' }), bar.openManual);
  try {
    const fields = bar.el.querySelectorAll('.tb-field').map((field) => field.children[1]);
    const [timerMode, manualMode] = bar.el.querySelector('.tb-modes').children;
    manualMode.listeners.click();
    assert.equal(fields[0].value, '2026-11-16');
    assert.equal(manualMode.attrs['aria-pressed'], 'true');
    assert.equal(document.activeElement, fields[1]);
    timerMode.listeners.click();
    assert.equal(bar.el.querySelector('.tb-manual').hidden, true);

    cache.set(1, entry(1, 1, '2026-11-18T09:00:00Z', '2026-11-18T10:00:00Z'));
    list.render();
    listHost.querySelector('.day-add').listeners.click();
    assert.equal(fields[0].value, '2026-11-18');
    assert.equal(bar.el.querySelector('.tb-go').attrs['aria-label'], 'Add time entry');
    assert.equal(listHost.querySelector('.cont').attrs['aria-label'], 'Continue this entry');
  } finally {
    list.destroy();
    bar.destroy();
    state.session = null;
  }
}));

test('Play, describe, start another timer and stop the chosen older timer', async (t) => withCalendar(t, async ({ cache, refreshCurrent, state }) => {
  const { createTimerBar } = await import('../js/timerbar.js');
  const prior = { session: state.session, online: state.online, wid: state.wid, user: state.user };
  Object.assign(state, { session: { workspaces: [] }, online: true, wid: 1, user: { id: 9 } });
  const writes = [];
  let nextId = 1;
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const path = url.split('?')[0];
    const data = body && JSON.parse(body);
    writes.push([method, path, data?.description]);
    if (method === 'POST') return Response.json(entry(nextId++, null, data.start, null, { description: data.description, workspace_id: 1, user_id: 9 }));
    if (method === 'PUT') return Response.json({ ...cache.get(1), description: data.description });
    return Response.json({ ...cache.get(1), stop: new Date().toISOString(), duration: 1 });
  });
  const bar = createTimerBar();
  const runningInputs = () => bar.el.querySelectorAll('.tb-running-name');
  const submit = (form) => form.listeners.submit({ preventDefault() {} });
  try {
    const form = bar.el.querySelector('.timerbar');
    await submit(form);
    const [first] = runningInputs();
    assert.equal(form.hidden, true);
    assert.equal(document.activeElement, first);
    first.value = 'Planning';
    first.listeners.input();
    cache.set(1, { ...cache.get(1) });
    refreshCurrent();
    assert.equal(runningInputs()[0], first);
    assert.equal(first.value, 'Planning');
    await submit(bar.el.querySelector('.tb-running-row'));
    assert.equal(state.running[0].description, 'Planning');
    assert.deepEqual(writes.map(([method]) => method), ['POST', 'PUT']);

    bar.el.querySelector('.tb-new').listeners.click();
    assert.equal(form.hidden, false);
    bar.el.querySelector('.tb-desc').value = 'Newer';
    await submit(form);
    assert.deepEqual(runningInputs().map((input) => input.value), ['Newer', 'Planning']);
    first.value = 'Final description';
    first.listeners.input();
    const [, olderStop] = bar.el.querySelectorAll('.btn-danger');
    assert.equal(olderStop.attrs['aria-label'], 'Stop timer: Planning');
    await olderStop.listeners.click();
    const entries = '/api/v9/workspaces/1/time_entries';
    assert.deepEqual(writes, [
      ['POST', entries, ''], ['PUT', entries + '/1', 'Planning'], ['POST', entries, 'Newer'],
      ['PUT', entries + '/1', 'Final description'], ['PATCH', entries + '/1/stop', undefined],
    ]);
    assert.deepEqual(runningInputs().map((input) => input.value), ['Newer']);
  } finally {
    bar.destroy();
    Object.assign(state, prior);
  }
}));

test('zoom scales a short entry, hour lines and scroll position together', async (t) => withCalendar(t, ({ container, cache, selectDays }) => {
  cache.set(1, entry(1, 1, '2026-11-16T10:00:00Z', '2026-11-16T10:20:00Z'));
  selectDays(['2026-11-16']);
  const [out, into] = container.querySelector('.cal-controls').children;
  container.querySelector('.cal-scroll').scrollTop = 420;
  into.listeners.click();
  assert.equal(container.querySelector('.cal-block').style.height, '32px');
  assert.equal(container.querySelector('.cal-body').style.getPropertyValue('--hour-height'), '96px');
  assert.equal(container.querySelector('.cal-scroll').scrollTop, 840);
  out.listeners.click();
  assert.equal(container.querySelector('.cal-block').style.height, '16px');
  assert.equal(container.querySelector('.cal-scroll').scrollTop, 420);
}));

test('clicking a calendar split uses the selected minute on the visible day and preserves running status', async (t) => withCalendar(t, async ({ container, cache, refreshCurrent, state, selectDays }) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-17T00:20:00Z'));
  t.mock.method(Element.prototype, 'getBoundingClientRect', () => ({ top: 0, height: 16 }));
  Element.prototype.showModal = function () { this.open = true; };
  Element.prototype.close = function () { this.open = false; };
  t.after(() => { delete Element.prototype.showModal; delete Element.prototype.close; });
  document.body = new Element();
  const toasts = new Element();
  document.getElementById = () => toasts;
  const original = entry(1, 1, '2026-11-16T23:45:00Z', null, { workspace_id: 1 });
  cache.set(1, original);
  refreshCurrent();
  selectDays(['2026-11-17']);
  const before = container.querySelector('.cal-tot').textContent;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { at } = JSON.parse(opts.body);
    requests.push([url, at]);
    return Response.json([entry(1, 1, original.start, at), entry(2, 1, at, null)]);
  });
  container.querySelector('.cal-controls').children[2].listeners.click();
  const action = container.querySelector('.cal-block').listeners.click({ detail: 1, clientY: 4, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  const dialog = document.body.querySelector('.dialog');
  const field = dialog.querySelectorAll('.input').find((input) => input.attrs['aria-label'] === 'Split at');
  assert.match(field.value, /(?:00|12):05/i);
  const confirm = dialog.querySelector('.btn-primary');
  const selected = field.value;
  field.value = '18:00';
  confirm.listeners.click();
  assert.equal(requests.length, 0);
  assert.match(dialog.querySelector('.err-text').textContent, /inside the entry/);
  field.value = selected;
  confirm.listeners.click();
  await action;
  assert.deepEqual(requests, [['/tt/v1/workspaces/1/time_entries/1/split', '2026-11-17T00:05:00Z']]);
  assert.equal(container.querySelector('.cal-tot').textContent, before);
  assert.equal(state.current.id, 2);
  toasts.children[0].children.at(-1).listeners.click();
}));
