import test from 'node:test';
import assert from 'node:assert/strict';
import { niceScale, barGeometry, labelStride, roundPercents, donutSegments, arcPath, collapseTail } from '../js/reports/charts.js';

test('niceScale', () => {
  assert.deepEqual(niceScale(0).ticks, [0, 1]);
  const s = niceScale(37, 4);
  assert.equal(s.step, 10); assert.equal(s.max, 40); assert.deepEqual(s.ticks, [0, 10, 20, 30, 40]);
  const t = niceScale(7.3, 4);
  assert.ok(t.max >= 7.3 && t.ticks[0] === 0 && t.ticks.at(-1) === t.max);
  assert.equal(niceScale(0.9, 4).max >= 0.9, true);
  assert.deepEqual(niceScale(5, 5).ticks, [0, 1, 2, 3, 4, 5]);
});
test('barGeometry', () => {
  const g = barGeometry([0, 5, 10], { left: 10, top: 0, width: 300, height: 100, max: 10 });
  assert.equal(g.length, 3);
  assert.equal(g[0].h, 0); assert.equal(g[1].h, 50); assert.equal(g[2].h, 100);
  assert.equal(g[2].y, 0);
  assert.ok(g[1].x > g[0].x);
  assert.equal(barGeometry([], { left: 0, top: 0, width: 1, height: 1, max: 1 }).length, 0);
  assert.equal(barGeometry([0.0001], { left: 0, top: 0, width: 100, height: 100, max: 10 })[0].h, 1); // tiny but visible
});
test('labelStride', () => {
  assert.equal(labelStride(7, 600), 1);
  assert.equal(labelStride(31, 340), 4);
});
test('roundPercents sums to 100', () => {
  assert.deepEqual(roundPercents([1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(roundPercents([0, 0]), [0, 0]);
  assert.equal(roundPercents([5, 3, 2, 7, 11, 13]).reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(roundPercents([10]), [100]);
});
test('donut segments', () => {
  const segs = donutSegments([50, 0, 50]);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs.map((s) => s.index), [0, 2]);
  assert.ok(segs[0].d.startsWith('M'));
  assert.equal(donutSegments([0, 0]).length, 0);
  const one = donutSegments([10]);
  assert.equal(one.length, 1);
  assert.equal((one[0].d.match(/M/g) || []).length, 2); // full ring drawn as two halves
  assert.ok(!/NaN/.test(arcPath(100, 100, 90, 58, 0, 1)));
});
test('collapseTail', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ label: 'x' + i, value: i + 1 }));
  const c = collapseTail(items, 5);
  assert.equal(c.length, 5);
  assert.equal(c.at(-1).other, true);
  assert.equal(c.reduce((a, b) => a + b.value, 0), 78);
  assert.equal(collapseTail(items.slice(0, 3), 5).length, 3);
});
