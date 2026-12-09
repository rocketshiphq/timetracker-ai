import test from 'node:test';
import assert from 'node:assert/strict';
import { baseFor, parseKept, keptNotice, MERGE_FIELDS } from '../js/entries.js';

test('baseFor records the server values of the changed fields only', () => {
  const current = { description: 'old', project_id: 5, tag_ids: [1], start: 'S', stop: 'E', billable: false };
  assert.deepEqual(baseFor({ description: 'new', project_id: 6 }, null, current), { description: 'old', project_id: 5 });
  assert.deepEqual(baseFor({ unknown: 1, billable: true }, null, current), { billable: false });
});
test('baseFor prefers the original server snapshot over later optimistic values', () => {
  const snapshot = { description: 'server value' };
  const current = { description: 'first offline edit', project_id: 9 };
  assert.deepEqual(baseFor({ description: 'second edit', project_id: 4 }, snapshot, current), { description: 'server value', project_id: 9 });
});
test('missing values become null, fields are the documented ones', () => {
  assert.deepEqual(baseFor({ task_id: 3 }, null, {}), { task_id: null });
  assert.ok(MERGE_FIELDS.includes('tag_ids') && MERGE_FIELDS.includes('stop'));
});
test('merge header parsing and notice', () => {
  assert.deepEqual(parseKept(null), []);
  assert.deepEqual(parseKept(''), []);
  assert.deepEqual(parseKept('description, project_id'), ['description', 'project_id']);
  assert.equal(keptNotice([]), null);
  assert.match(keptNotice(['description', 'project_id']), /another device \(description, project\)/);
  assert.match(keptNotice(['tag_ids', 'tags']), /\(tags\)/);
});
