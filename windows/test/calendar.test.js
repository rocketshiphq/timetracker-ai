'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { calendarBlocks, splitBounds } = require('../src/core/calendar');
const iso = (minute) => new Date(minute * 60000).toISOString();
const entry = (start, stop) => ({ start: iso(start), stop: stop === null ? null : iso(stop) });

test('clips to the selected day and gives concurrent entries separate columns', () => {
  const blocks = calendarBlocks([entry(-5, 5), entry(3, null), entry(11, 14), entry(-8, -1)], 0, 12 * 60000, 8 * 60000);
  assert.deepEqual(blocks.map((b) => [b.start / 60000, b.end / 60000, b.column, b.columns]),
    [[0, 5, 0, 2], [3, 8, 1, 2], [11, 12, 0, 1]]);
});
test('split points are whole minutes strictly inside the elapsed interval', () => {
  assert.deepEqual(splitBounds(entry(1.5, null), 4 * 60000), { first: 120000, last: 180000 });
  assert.equal(splitBounds(entry(1, 2), 0), null);
});
