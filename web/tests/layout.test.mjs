import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutColumns, computeOverlaps, overlapIds, dragResult } from '../js/layout.js';

test('non-overlapping items use one column', () => {
  const m = layoutColumns([{ id: 1, start: 0, end: 60 }, { id: 2, start: 60, end: 120 }]);
  assert.deepEqual(m.get(1), { col: 0, cols: 1 });
  assert.deepEqual(m.get(2), { col: 0, cols: 1 });
});
test('overlapping items get side by side columns', () => {
  const m = layoutColumns([{ id: 1, start: 0, end: 120 }, { id: 2, start: 60, end: 180 }, { id: 3, start: 130, end: 200 }]);
  assert.equal(m.get(1).col, 0); assert.equal(m.get(2).col, 1); assert.equal(m.get(3).col, 0);
  assert.equal(m.get(1).cols, 2); assert.equal(m.get(3).cols, 2);
});
test('clusters are independent', () => {
  const m = layoutColumns([{ id: 1, start: 0, end: 60 }, { id: 2, start: 30, end: 90 }, { id: 3, start: 200, end: 260 }]);
  assert.equal(m.get(3).cols, 1);
});
test('computeOverlaps', () => {
  const pairs = computeOverlaps([
    { id: 'a', start: 0, end: 3600000 }, { id: 'b', start: 1800000, end: 5400000 }, { id: 'c', start: 7200000, end: 8000000 },
  ]);
  assert.deepEqual(pairs, [{ a: 'a', b: 'b', seconds: 1800 }]);
  assert.deepEqual([...overlapIds(pairs)].sort(), ['a', 'b']);
  assert.deepEqual(computeOverlaps([{ id: 1, start: 0, end: 10 }, { id: 2, start: 10, end: 20 }]), []);
});
test('computeOverlaps handles a long entry covering several', () => {
  const pairs = computeOverlaps([{ id: 1, start: 0, end: 100000000 }, { id: 2, start: 1000, end: 2000 }, { id: 3, start: 5000, end: 6000 }]);
  assert.equal(pairs.length, 2);
});
test('dragResult snaps to 15 minutes', () => {
  assert.deepEqual(dragResult('move', 540, 600, 22), { startMin: 555, endMin: 615 });
  assert.deepEqual(dragResult('move', 540, 600, -200), { startMin: 345, endMin: 405 });
  assert.deepEqual(dragResult('resize-end', 540, 600, 40), { startMin: 540, endMin: 645 });
  assert.deepEqual(dragResult('resize-end', 540, 600, -100), { startMin: 540, endMin: 555 });
  assert.deepEqual(dragResult('resize-start', 540, 600, -20), { startMin: 525, endMin: 600 });
  assert.deepEqual(dragResult('resize-start', 540, 600, 100), { startMin: 585, endMin: 600 });
  assert.deepEqual(dragResult('create', 541, 0, 70), { startMin: 540, endMin: 615 });
  assert.deepEqual(dragResult('create', 540, 0, -60), { startMin: 480, endMin: 540 });
  assert.deepEqual(dragResult('create', 540, 0, 2), { startMin: 540, endMin: 555 });
});
