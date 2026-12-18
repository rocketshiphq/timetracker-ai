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
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
    };
  }
  append(...children) { children.forEach((child) => { child.parent = this; }); this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  scrollIntoView() {}
  addEventListener(event, listener) { this.listeners[event] = listener; }
  removeEventListener(event) { delete this.listeners[event]; }
  setPointerCapture() {}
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

async function withCalendar(t, run, showEvents = false) {
  globalThis.Node = Element;
  globalThis.document = {
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    createTextNode: (text) => new Element(text),
    body: new Element(),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} };
  t.after(() => {
    delete globalThis.Node;
    delete globalThis.document;
    delete globalThis.window;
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
  const previousFeeds = state.prefs.calendar_ics_urls;
  const previousGcal = state.gcal;
  if (showEvents) { state.prefs.calendar_ics_urls = ['demo']; state.gcal = { connected: false }; }
  const cal = createCalendarView(container, { getDays: () => days, showEvents: () => showEvents });
  try {
    await run({ container, cache, refreshCurrent, createListView, state, render: cal.render, tick, selectDays: (value) => { days = value; cal.render(); } });
  } finally {
    cal.destroy();
    state.prefs.calendar_ics_urls = previousFeeds;
    state.gcal = previousGcal;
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
    stop.value = '1';
    stop.listeners.input();
    stop.listeners.blur({ currentTarget: stop });
    assert.equal(stop.value, '01:00');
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
    const oldFormat = state.prefs.time_format;
    t.after(() => { state.prefs.time_format = oldFormat; });
    const [start, stop] = fields.slice(1);
    for (const [field, format, typed, shown] of [
      [start, 'H:mm', '16', '16:00'], [stop, 'H:mm', '9', '09:00'],
      [start, 'H:mm', '24', '24'], [start, 'H:mm', '9:30pm', '9:30pm'],
      [start, 'h:mm A', '16', '16'],
    ]) {
      state.prefs.time_format = format;
      field.value = typed;
      field.listeners.blur({ currentTarget: field });
      assert.equal(field.value, shown);
    }
    state.prefs.time_format = oldFormat;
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
    if (method === 'POST') return Response.json(entry(nextId++, data.project_id, data.start, null, { description: data.description, workspace_id: 1, user_id: 9 }));
    if (method === 'PUT') return Response.json({ ...cache.get(1), description: data.description });
    return Response.json({ ...cache.get(1), stop: new Date().toISOString(), duration: 1 });
  });
  const bar = createTimerBar();
  const runningInputs = () => bar.el.querySelectorAll('.tb-running-name');
  const submit = (form) => form.listeners.submit({ preventDefault() {} });
  const chooseProject = () => {
    const chip = bar.el.querySelector('.tb-slot').querySelector('.proj-chip');
    chip.listeners.click({ currentTarget: chip });
    document.body.querySelector('.picker-row').listeners.click();
  };
  try {
    const form = bar.el.querySelector('.timerbar');
    bar.el.querySelector('.tb-desc').value = 'First draft';
    await submit(form);
    assert.match(bar.el.querySelector('.tb-err').textContent, /Not recorded/);
    assert.equal(bar.el.querySelector('.tb-desc').value, 'First draft');
    assert.deepEqual(writes, []);
    chooseProject();
    bar.el.querySelector('.tb-desc').value = '';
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
    chooseProject();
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
      ['POST', '/api/v9/workspaces/1/offline-replay/v1', ''], ['PUT', entries + '/1', 'Planning'], ['POST', '/api/v9/workspaces/1/offline-replay/v1', 'Newer'],
      ['PUT', entries + '/1', 'Final description'], ['PATCH', entries + '/1/stop', undefined],
    ]);
    assert.deepEqual(runningInputs().map((input) => input.value), ['Newer']);
  } finally {
    bar.destroy();
    Object.assign(state, prior);
  }
}));

test('Running project drafts survive refresh and save or stop only the selected timer', async (t) => withCalendar(t, async ({ cache, refreshCurrent, state }) => {
  const { createTimerBar } = await import('../js/timerbar.js');
  const prior = { session: state.session, online: state.online, wid: state.wid, user: state.user, tasks: state.tasks };
  Object.assign(state, { session: { workspaces: [] }, online: true, wid: 1, user: { id: 19 },
    tasks: [{ id: 3, project_id: 1, name: 'Design' }] });
  document.body = new Element();
  document.addEventListener = document.removeEventListener = () => {};
  globalThis.window = { innerWidth: 900, innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  const fields = { description: 'Call', user_id: 19, workspace_id: 1, task_id: null };
  cache.set(1, entry(1, null, '2026-11-16T09:00:00Z', null, fields));
  cache.set(2, entry(2, 2, '2026-11-16T10:00:00Z', null, fields));
  refreshCurrent();
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const data = body && JSON.parse(body);
    writes.push({ method, url, data });
    const current = cache.get(1);
    const stop = new URL(url, 'http://localhost').searchParams.get('at');
    return Response.json(method === 'PUT' ? { ...current, ...data } : { ...current, stop, duration: 60 });
  });
  const bar = createTimerBar();
  try {
    const [newer, older] = bar.el.querySelectorAll('.tb-running-row');
    const pick = older.querySelector('.tb-running-pick');
    const save = older.children[older.children.indexOf(pick) + 1];
    assert.equal(save.textContent, 'Save');
    assert.equal(save.disabled, true);
    pick.listeners.click();
    document.body.children.at(-1).querySelector('.picker-task').listeners.click();
    cache.set(1, { ...cache.get(1) });
    refreshCurrent();
    assert.equal(older.querySelector('.tb-running-project').textContent, 'Studio / Design');
    assert.equal(newer.querySelector('.tb-running-project').textContent, 'Planning');
    assert.equal(save.disabled, false);
    assert.equal(writes.length, 0);
    await older.listeners.submit({ preventDefault() {} });
    assert.equal(save.disabled, true);
    assert.equal(writes[0].data.project_id, 1);
    assert.equal(writes[0].data.task_id, 3);
    assert.equal(writes[0].data._billable_on_assignment, true);
    assert.equal('description' in writes[0].data, false);
    assert.equal(state.running.length, 2);
    pick.listeners.click();
    const options = document.body.children.at(-1).querySelectorAll('.picker-row');
    options.find((option) => option.textContent === 'Planning').listeners.click();
    const input = older.querySelector('.tb-running-name');
    input.value = 'New description'; input.listeners.input();
    await older.querySelector('.btn-danger').listeners.click();
    assert.deepEqual(writes.map((w) => [w.method, w.url.split('/time_entries/')[1].split('?')[0]]),
      [['PUT', '1'], ['PUT', '1'], ['PATCH', '1/stop']]);
    assert.equal(writes[1].data.project_id, 2);
    assert.equal(writes[1].data.task_id, null);
    assert.equal(writes[1].data.description, 'New description');
    assert.deepEqual(state.running.map((e) => e.id), [2]);
    newer.querySelector('.tb-running-pick').listeners.click();
    const picker = document.body.children.at(-1);
    const remove = t.mock.method(picker, 'remove');
    cache.delete(2);
    refreshCurrent();
    assert.equal(remove.mock.callCount(), 1);
  } finally {
    bar.destroy();
    Object.assign(state, prior);
    delete globalThis.window;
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

test('duplicating an unassigned historical entry prompts first and preserves the original', async (t) => withCalendar(t, async ({ cache, state }) => {
  const { duplicateWithProject } = await import('../js/editors.js');
  const previous = { wid: state.wid, user: state.user };
  Object.assign(state, { wid: 42, user: { id: 9 } });
  Element.prototype.showModal = function () { this.open = true; };
  Element.prototype.close = function () { this.open = false; };
  t.after(() => { delete Element.prototype.showModal; delete Element.prototype.close; Object.assign(state, previous); });
  const historical = entry(70, null, '2026-11-17T09:00:00Z', '2026-11-17T09:45:00Z', { workspace_id: 42 });
  cache.set(70, historical);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { project_id } = JSON.parse(body);
    calls.push([url.split('?')[0], project_id]);
    return Response.json({ ...historical, id: 71, project_id });
  });
  const cancelled = duplicateWithProject(historical);
  document.body.querySelector('.btn-ghost').listeners.click();
  assert.equal(await cancelled, null);
  const confirmed = duplicateWithProject(historical);
  assert.deepEqual(calls, []);
  document.body.querySelector('.input').value = '2';
  document.body.querySelector('.btn-primary').listeners.click();
  assert.equal((await confirmed).project_id, 2);
  assert.deepEqual(calls, [['/tt/v1/workspaces/42/time_entries/70/duplicate', 2]]);
  assert.equal(cache.get(70).project_id, null);

  // The viewed entry may belong to another workspace than the selected one.
  state.wid = 43;
  globalThis.fetch = async (url, { method, body }) => {
    if (method === 'GET') return Response.json([
      { id: 8, workspace_id: 43, name: 'Other project' },
      { id: 9, workspace_id: 42, name: 'Original project' },
    ]);
    assert.equal(url.split('?')[0], '/tt/v1/workspaces/42/time_entries/70/duplicate');
    return Response.json({ ...historical, id: 72, project_id: JSON.parse(body).project_id });
  };
  const foreign = duplicateWithProject(historical);
  await new Promise((resolve) => setImmediate(resolve));
  const select = document.body.querySelector('.input');
  assert.match(select.textContent, /Original project/);
  assert.doesNotMatch(select.textContent, /Other project/);
  select.value = '9';
  document.body.querySelector('.btn-primary').listeners.click();
  assert.equal((await foreign).project_id, 9);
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

test('calendar deduplicates loads, recovers after a failed fetch, and refreshes an open week', async (t) => {
  let finish;
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise((resolve, reject) => { finish = {resolve, reject}; }));
  const clock = t.mock.method(Date, 'now', () => Date.parse('2026-11-16T10:00:00Z'));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await withCalendar(t, async ({ render, tick, container, selectDays }) => {
    render();
    render();
    assert.equal(fetch.mock.callCount(), 1);
    finish.reject(new Error('offline'));
    await flush();
    render();
    assert.equal(fetch.mock.callCount(), 1);
    clock.mock.mockImplementation(() => Date.parse('2026-11-16T10:01:01Z'));
    tick();
    assert.equal(fetch.mock.callCount(), 2);
    const recovered = { id: 'm', title: 'Meeting', start: '2026-11-16T09:00:00Z', end: '2026-11-16T10:00:00Z' };
    finish.resolve(Response.json([recovered]));
    await flush();
    assert.equal(container.querySelectorAll('.cal-event').length, 1);
    clock.mock.mockImplementation(() => Date.parse('2026-11-16T10:07:00Z'));
    tick();
    assert.equal(fetch.mock.callCount(), 3);
    const firstWeek = finish;
    selectDays(['2026-11-23']);
    finish.resolve(Response.json([]));
    firstWeek.resolve(Response.json([recovered]));
    await flush();
    assert.equal(fetch.mock.callCount(), 4);
    assert.equal(container.querySelectorAll('.cal-event').length, 0);
  }, true);
});

test('entry description autocomplete selects only matching history from the same user and workspace', async (t) => withCalendar(t, async ({ cache, state }) => {
  const { descriptionAutocomplete } = await import('../js/description-autocomplete.js');
  const prior = state.user;
  state.user = { id: 9 };
  try {
    const target = { id: 1, workspace_id: 7, user_id: 9, description: 'Design target', start: '2026-11-16T10:00:00Z' };
    for (const row of [target,
      { ...target, id: 2, description: 'Design review' },
      { ...target, id: 3, description: 'DESIGN REVIEW', project_id: 8 },
      { ...target, id: 4, description: 'Design in another workspace', workspace_id: 8 },
      { ...target, id: 5, description: 'Design by another person', user_id: 10 },
    ]) cache.set(row.id, row);
    const input = new Element();
    const picked = [];
    const wrap = descriptionAutocomplete(input, { entry: () => target, onPick: () => picked.push(input.value) });
    input.value = 'des';
    input.listeners.input({});
    assert.deepEqual(wrap.querySelectorAll('.tb-sug').map((option) => option.textContent), ['Design review']);
    assert.equal(input.attrs['aria-expanded'], 'true');
    let prevented = false;
    const key = (key) => input.listeners.keydown({ key, preventDefault() { prevented = true; }, stopPropagation() {} });
    key('ArrowDown');
    assert.equal(input.attrs['aria-activedescendant'], input.attrs['aria-controls'] + '-0');
    key('Enter');
    assert.equal(prevented, true);
    assert.equal(input.attrs['aria-expanded'], 'false');
    assert.deepEqual(picked, ['Design review']);
  } finally { state.user = prior; }
}));


test('an event response waits for the calendar pointer interaction to finish', async (t) => {
  let finish;
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { finish = resolve; }));
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  await withCalendar(t, async ({ render, container, cache }) => {
    cache.set(1, entry(1, 1, '2026-11-16T08:00:00Z', '2026-11-16T09:00:00Z'));
    render();
    const block = container.querySelector('.cal-block');
    const columns = () => container.querySelectorAll('.cal-col');
    const col = columns()[1];
    block.parentElement = col;
    block.listeners.pointerdown({ target: block, button: 0, pointerType: 'mouse', pointerId: 1, stopPropagation() {} });
    finish(Response.json([{ id: 'm', title: 'Meeting', start: '2026-11-16T09:00:00Z', end: '2026-11-16T10:00:00Z' }]));
    await flush();
    assert.equal(columns()[1], col);
    assert.equal(container.querySelector('.cal-event'), null);
    await block.listeners.pointerup({ type: 'pointerup' });
    await flush();
    assert.notEqual(columns()[1], col);
    assert.ok(container.querySelector('.cal-event'));

    const empty = columns()[0];
    empty.listeners.pointerdown({ target: empty, button: 0, pointerType: 'mouse', pointerId: 1, clientY: 0 });
    render();
    assert.equal(columns()[0], empty);
    await empty.listeners.lostpointercapture({ type: 'lostpointercapture' });
    assert.notEqual(columns()[0], empty);
  }, true);
});

test('successful multi-source calendar reads are kept until the range changes', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const clock = t.mock.method(Date, 'now', () => Date.parse('2026-11-16T10:00:00Z'));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await withCalendar(t, async ({ render, tick, selectDays, state }) => {
    state.gcal = { connected: true };
    render();
    await flush();
    clock.mock.mockImplementation(() => Date.parse('2026-11-16T10:07:00Z'));
    tick();
    render();
    assert.equal(fetch.mock.callCount(), 1);
    selectDays(['2026-11-23']);
    await flush();
    assert.equal(fetch.mock.callCount(), 2);
  }, true);
});
