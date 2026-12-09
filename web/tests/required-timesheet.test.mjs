import test from 'node:test';
import assert from 'node:assert/strict';
import { missingRequired, requiredMessage } from '../js/required.js';
import { buildGrid, newEntryStart, cellAction, rowKey } from '../js/timesheet.js';

test('required fields', () => {
  assert.deepEqual(missingRequired([], { description: '' }), []);
  assert.deepEqual(missingRequired(['project', 'description'], { description: '  ', project_id: null }), ['project', 'description']);
  assert.deepEqual(missingRequired(['project', 'tags', 'task'], { project_id: 3, tag_ids: [1], task_id: 9 }), []);
  assert.deepEqual(missingRequired(['tags', 'task'], { tag_ids: [] }), ['tags', 'task']);
  assert.equal(requiredMessage([]), null);
  assert.equal(requiredMessage(['project', 'tags']), 'Fill out the required fields: project, tags');
});

const E = (id, start, stop, extra = {}) => ({ id, start, stop, duration: stop ? (Date.parse(stop) - Date.parse(start)) / 1000 : -1, description: '', project_id: null, ...extra });
const days = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18', '2026-09-19', '2026-09-20'];

test('grid groups by project + description and totals', () => {
  const es = [
    E(1, '2026-09-14T07:00:00Z', '2026-09-14T09:00:00Z', { project_id: 5, description: 'Brief' }),
    E(2, '2026-09-15T07:00:00Z', '2026-09-15T08:00:00Z', { project_id: 5, description: 'brief ' }),
    E(3, '2026-09-15T09:00:00Z', '2026-09-15T09:30:00Z', { project_id: 5, description: 'Other' }),
    E(4, '2026-09-15T10:00:00Z', '2026-09-15T10:30:00Z'),
  ];
  const g = buildGrid(es, days, 'Europe/Madrid');
  assert.equal(g.rows.length, 3);
  const brief = g.rows.find((r) => r.description === 'Brief');
  assert.equal(brief.total, 3 * 3600); assert.equal(brief.cells[0].seconds, 7200); assert.equal(brief.cells[1].entries.length, 1);
  assert.equal(g.dayTotals[1], 3600 + 1800 + 1800); assert.equal(g.grand, 7200 + 3600 + 1800 + 1800);
  assert.equal(rowKey(es[0]), rowKey(es[1]));
});
test('extra rows appear empty and entries outside the week are ignored', () => {
  const g = buildGrid([E(1, '2026-09-21T07:00:00Z', '2026-09-21T08:00:00Z')], days, 'UTC', [{ project_id: 7, description: 'New' }]);
  assert.equal(g.rows.length, 1); assert.equal(g.grand, 0);
});
test('new entry start: 09:00 or after the last stop of the day', () => {
  assert.equal(newEntryStart('2026-09-14', [], 'Europe/Madrid'), Date.parse('2026-09-14T07:00:00Z'));
  const day = [E(1, '2026-09-14T07:00:00Z', '2026-09-14T10:00:00Z'), E(2, '2026-09-14T11:00:00Z', '2026-09-14T11:30:00Z')];
  assert.equal(newEntryStart('2026-09-14', day, 'Europe/Madrid'), Date.parse('2026-09-14T11:30:00Z'));
});
test('cell actions', () => {
  const one = [E(1, '2026-09-14T07:00:00Z', '2026-09-14T08:00:00Z')];
  assert.deepEqual(cellAction([], 5400), { op: 'create', seconds: 5400 });
  assert.deepEqual(cellAction([], 0), { op: 'none' });
  assert.deepEqual(cellAction(one, 7200), { op: 'update', seconds: 7200 });
  assert.deepEqual(cellAction(one, 3600), { op: 'none' });
  assert.deepEqual(cellAction(one, 0), { op: 'delete' });
  assert.deepEqual(cellAction([...one, ...one], 60), { op: 'locked' });
  assert.deepEqual(cellAction([E(2, '2026-09-14T07:00:00Z', null)], 60), { op: 'locked' });
  assert.deepEqual(cellAction(one, null), { op: 'invalid' });
});
