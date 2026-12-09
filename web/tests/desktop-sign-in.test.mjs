import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
  constructor(tag, text = '') {
    this.tag = tag;
    this.text = text;
    this.children = [];
    this.attrs = {};
    this.actions = {};
    this.classList = { add() {} };
  }
  append(...children) {
    children = children.map((child) => typeof child === 'string' ? new Element('', child) : child);
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }
  replaceWith(node) { this.parent.children.splice(this.parent.children.indexOf(this), 1, node); }
  setAttribute(key, value) { this.attrs[key] = value; }
  addEventListener(event, action) { this.actions[event] = action; }
}

async function testApproval(t, platform, options = {}, blocked = false) {
  const challenge = 'c'.repeat(43);
  const code = 'r'.repeat(43);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/time-tracker/tt/v1/desktop/authorize');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { platform, challenge, user_id: 100 });
    return new Response(JSON.stringify({ code }), { headers: { 'Content-Type': 'application/json' } });
  });
  const assigned = [];
  globalThis.window = { location: { assign(url) {
    assigned.push(url);
    if (blocked) throw new Error('Browser blocked app launch');
  } } };
  globalThis.Node = Element;
  globalThis.document = {
    createElement: (tag) => new Element(tag),
    createTextNode: (value) => new Element('', value),
    querySelector: () => ({ content: '/time-tracker' }),
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.Node;
    delete globalThis.document;
  });

  const { mount } = await import('../js/views/desktop-sign-in.js');
  const { state } = await import('../js/state.js');
  state.session = { user: { id: 100, email: 'work@example.com' } };
  const root = new Element('main');
  mount(root, { query: new URLSearchParams({ platform, challenge, ...options }) });
  const section = root.children[0];
  assert.match(section.children[1].children[0].text, /work@example\.com/);

  // An old tab submits the identity that was actually displayed for approval.
  state.session = { user: { id: 200, email: 'other@example.com' } };
  await section.children.find((node) => node.tag === 'button').actions.click();
  return { section, code, challenge, assigned };
}

test('desktop approval returns a one-time callback for the displayed account', async (t) => {
  const { section, code, challenge, assigned } = await testApproval(t, 'mac', { manual_code: '1' });
  assert.equal(section.children.some((node) => node.tag === 'details'), false);
  const callback = new URL(section.children.find((node) => node.tag === 'a').attrs.href);
  assert.deepEqual(assigned, [callback.href]);
  assert.equal(callback.protocol, 'timetracker:');
  assert.equal(callback.host, 'work-sign-in');
  assert.deepEqual([...callback.searchParams], [['code', code], ['challenge', challenge]]);
});

test('Windows approval offers a repeatable link for the same sign-in attempt', async (t) => {
  const { section, code, challenge, assigned } = await testApproval(t, 'windows');
  assert.equal(section.children.some((node) => node.tag === 'details'), false);
  const link = section.children.find((node) => node.tag === 'a');
  const status = section.children.find((node) => node.attrs.role === 'status');
  assert.match(status.children[0].text, /Opening Time Tracker/);
  const href = `timetracker://work-sign-in?code=${code}&challenge=${challenge}`;
  assert.equal(link.attrs.href, href);
  assert.deepEqual(assigned, [href]);
  link.actions.click();
  link.actions.click();
  assert.equal(link.attrs.href, href);
  assert.match(status.children[0].text, /click Open Time Tracker again/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Windows apps with manual code entry can use the grant from the link', async (t) => {
  const { section, code, challenge, assigned } = await testApproval(t, 'windows', { manual_code: '1' }, true);
  const callback = new URL(section.children.find((node) => node.tag === 'a').attrs.href);
  const details = section.children.find((node) => node.tag === 'details');
  assert.deepEqual(assigned, [callback.href]);
  assert.match(section.children.find((node) => node.attrs.role === 'status').children[0].text, /Click Open Time Tracker/);
  const field = details.children.find((node) => node.tag === 'label').children[1];
  assert.equal(details.attrs.open, undefined);
  assert.equal(field.attrs.readonly, '');
  assert.equal(field.value, code);
  assert.equal(callback.searchParams.get('code'), field.value);
  assert.equal(callback.searchParams.get('challenge'), challenge);
  assert.equal(fetch.mock.callCount(), 1);
});

