import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../js/admin/logic.js';

test('sortRows is stable, handles nulls last and strings', () => {
  const rows = [{ n: 'b', v: 2 }, { n: 'a', v: null }, { n: 'C', v: 5 }, { n: 'd', v: 2 }];
  assert.deepEqual(L.sortRows(rows, 'v', 'asc').map((r) => r.n), ['b', 'd', 'C', 'a']);
  assert.deepEqual(L.sortRows(rows, 'v', 'desc').map((r) => r.n), ['C', 'b', 'd', 'a']);
  assert.deepEqual(L.sortRows(rows, 'n', 'asc').map((r) => r.n), ['a', 'b', 'C', 'd']);
  assert.deepEqual(L.sortRows(rows, 'x', 'asc', (r) => r.v).map((r) => r.n), ['b', 'd', 'C', 'a']);
});

test('presetRange', () => {
  assert.deepEqual(L.presetRange('this_month', '2026-10-22'), { start: '2026-10-01', end: '2026-10-22' });
  assert.deepEqual(L.presetRange('last_month', '2026-10-22'), { start: '2026-09-01', end: '2026-09-30' });
  assert.deepEqual(L.presetRange('last_month', '2026-01-10'), { start: '2025-12-01', end: '2025-12-31' });
  assert.deepEqual(L.presetRange('last_30', '2026-03-01'), { start: '2026-01-31', end: '2026-03-01' });
  assert.deepEqual(L.presetRange('this_year', '2026-10-22'), { start: '2026-01-01', end: '2026-10-22' });
  assert.deepEqual(L.presetRange('last_year', '2026-10-22'), { start: '2025-01-01', end: '2025-12-31' });
  assert.deepEqual(L.presetRange('last_month', '2026-03-05'), { start: '2026-02-01', end: '2026-02-28' });
});

test('profitTotals and barShare', () => {
  const rows = [
    { revenue: 1000, labor_cost: 400, profit: 600, hours: 10, billable_hours: 8 },
    { revenue: 100, labor_cost: 300, profit: -200, hours: 5, billable_hours: 0 },
  ];
  const t = L.profitTotals(rows);
  assert.deepEqual([t.revenue, t.labor_cost, t.profit, t.hours, t.billable_hours], [1100, 700, 400, 15, 8]);
  assert.equal(t.margin_pct, 36.4);
  assert.equal(t.revenue_per_hour, 73.33);
  assert.equal(L.profitTotals([]).margin_pct, null);
  assert.deepEqual(L.barShare(600, rows, 'profit'), { widthPct: 100, negative: false });
  assert.deepEqual(L.barShare(-200, rows, 'profit'), { widthPct: 33.3, negative: true });
  assert.deepEqual(L.barShare(0, rows, 'profit'), { widthPct: 0, negative: false });
});

test('reminder helpers', () => {
  assert.equal(L.reminderBadge('overdue').cls, 'badge-danger');
  assert.equal(L.reminderBadge('on_leave').label, 'On leave');
  assert.deepEqual(L.reminderCounts([{ state: 'ok' }, { state: 'ok' }, { state: 'due' }, { state: '??' }]), { ok: 2, due: 1, overdue: 0, on_leave: 0 });
});

test('diffRecords for update, create and delete', () => {
  const upd = L.diffRecords({ id: 1, name: 'A', rate: 5, at: 'x' }, { id: 1, name: 'B', rate: 5, at: 'y', color: '#fff' });
  assert.deepEqual(upd, [{ field: 'color', before: '(empty)', after: '#fff' }, { field: 'name', before: 'A', after: 'B' }]);
  const created = L.diffRecords(null, { id: 1, name: 'A', tags: [1, 2], ok: true });
  assert.deepEqual(created.map((c) => [c.field, c.before, c.after]), [['id', '', '1'], ['name', '', 'A'], ['ok', '', 'yes'], ['tags', '', '[1,2]']]);
  const del = L.diffRecords({ id: 1, name: 'A' }, null);
  assert.deepEqual(del.map((c) => c.field), ['id', 'name']);
  assert.equal(L.formatValue(null), '(empty)');
  assert.ok(L.formatValue({ a: 'x'.repeat(500) }).endsWith('...'));
});

test('formatAudit builds a readable row', () => {
  const r = L.formatAudit({ id: 9, action: 'updated', entity: 'project', entity_id: 3, user_id: 7, user_email: 'a@b.co',
    at: '2026-09-14T10:30:00+00:00', before: { id: 3, name: 'Old' }, after: { id: 3, name: 'New' } }, 'Europe/Madrid', (u) => (u === 7 ? 'Ada' : null));
  assert.equal(r.who, 'Ada');
  assert.equal(r.entity, 'Project');
  assert.equal(r.summary, 'Updated project "New"');
  assert.equal(r.changeCount, 1);
  assert.match(r.time, /14 Sep.* 2026/);
  assert.match(r.time, /12:30/);
  const sys = L.formatAudit({ id: 1, action: 'created', entity: 'workspace_user', entity_id: 1, user_id: null, at: 'bad', after: { id: 1 } });
  assert.equal(sys.who, 'System');
  assert.equal(sys.entity, 'Member');
  assert.equal(L.formatDateTime('', 'UTC'), '');
});

test('csv template is parseable and passes the header check', () => {
  const csv = L.csvTemplate('2026-10-22', 'ada@x.com', 'Ada');
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(L.parseCsvLine(lines[0]), L.CSV_COLUMNS);
  const row = L.parseCsvLine(lines[1]);
  assert.equal(row.length, L.CSV_COLUMNS.length);
  assert.equal(row[12], 'design, review');
  assert.equal(row[7], '2026-10-20');
  assert.ok(L.checkCsvHeader(csv).ok);
  assert.equal(L.checkCsvHeader(csv).rows, 2);
});

test('csvEscape and parseCsvLine round trip', () => {
  const vals = ['a,b', 'say "hi"', 'plain', ''];
  assert.deepEqual(L.parseCsvLine(vals.map(L.csvEscape).join(',')), vals);
});

test('checkCsvHeader reports problems', () => {
  assert.equal(L.checkCsvHeader('').ok, false);
  const missing = L.checkCsvHeader('Project,Description\nA,B\n');
  assert.equal(missing.ok, false);
  assert.equal(missing.problems.length, 3);
  assert.equal(L.checkCsvHeader('Start date,Start time,Duration\n').ok, false);
  assert.ok(L.checkCsvHeader('﻿Start date,Start time,Duration\n2026-01-01,09:00:00,01:00:00\n').ok);
  assert.ok(L.checkCsvHeader('Start date,Start time,End date,End time\n2026-01-01,09:00:00,2026-01-01,10:00:00').ok);
});
