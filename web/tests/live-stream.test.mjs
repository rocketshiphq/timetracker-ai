import test from 'node:test';
import assert from 'node:assert/strict';
import { startStream } from '../js/services.js';
import { state } from '../js/state.js';

function tab(hidden) {
  const sources = [];
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { hidden });
  globalThis.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url = url; sources.push(this); }
    close() { this.closed = true; }
  };
  state.online = true;
  state.streamOpen = false;
  startStream();
  return { sources, page: window, visibility(value) {
    document.hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  } };
}

test('a hidden tab opens no stream and resumes from the prior cursor without stopping a timer', () => {
  const { sources, visibility, page } = tab(true);
  page.dispatchEvent(new Event('online'));
  assert.equal(sources.length, 0);
  visibility(false);
  const [original] = sources;
  original.dispatchEvent(new Event('open'));
  assert.equal(state.streamOpen, true);
  const entry = { id: 1, duration: -1, start: '2026-12-01T01:00:00Z', stop: null };
  original.dispatchEvent(new MessageEvent('time_entries', { lastEventId: '123.45', data: JSON.stringify([entry]) }));
  assert.equal(state.current.id, 1);
  visibility(true);
  assert.equal(original.closed, true);
  assert.equal(state.streamOpen, false);
  assert.equal(state.current.stop, null);
  visibility(false);
  page.dispatchEvent(new Event('pageshow'));
  page.dispatchEvent(new Event('online'));
  assert.equal(sources.length, 2);
  assert.equal(sources[1].url, '/tt/v1/stream?since=123.45');
  sources[1].dispatchEvent(new Event('open'));
  original.dispatchEvent(new Event('error'));
  assert.equal(state.streamOpen, true);
  assert.ok(!sources[1].closed);
  sources[1].dispatchEvent(new MessageEvent('time_entries', {
    data: JSON.stringify([{ ...entry, duration: 60, stop: '2026-12-01T01:01:00Z' }]),
  }));
  assert.equal(state.current, null);
  visibility(true);
});

test('hide cancels retries and a late callback cannot reopen a hidden or offline page', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { sources, visibility, page } = tab(false);
  sources[0].dispatchEvent(new Event('error'));
  visibility(true);
  t.mock.timers.tick(60000);
  sources[0].dispatchEvent(new Event('open'));
  assert.equal(state.streamOpen, false);
  assert.equal(sources.length, 1);
  visibility(false);
  assert.equal(sources[1].url, sources[0].url);
  page.dispatchEvent(new Event('offline'));
  assert.equal(sources[1].closed, true);
  page.dispatchEvent(new Event('online'));
  sources[2].dispatchEvent(new Event('error'));
  t.mock.timers.tick(5000);
  assert.equal(sources.length, 4);
  page.dispatchEvent(new Event('pagehide'));
  assert.equal(sources[3].closed, true);
  page.dispatchEvent(new Event('pageshow'));
  assert.equal(sources.length, 5);
  visibility(true);
});
