'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { canRestartUpdate, UPDATE_CHECK_INTERVAL_MS } = require('../src/core/update-policy');

test('update restart is allowed only when every timer is stopped', () => {
  assert.equal(canRestartUpdate([]), true);
  assert.equal(canRestartUpdate([{ stop: '2026-11-30T10:00:00Z' }]), true);
  assert.equal(canRestartUpdate([{ stop: '2026-11-30T10:00:00Z' }, { stop: null }]), false);
});

test('automatic Windows update checks repeat hourly', () => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 60 * 60 * 1000);
});
