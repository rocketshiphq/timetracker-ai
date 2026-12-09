import test from 'node:test';
import assert from 'node:assert/strict';
import { findTitleElement, readTitle, readContextNames } from '../lib/clickup-dom.js';

// Minimal DOM shim: elements are { sel: [selectors it matches], text, value }.
function fakeDoc(elements) {
  return {
    querySelectorAll(sel) {
      if (sel.includes('{')) throw new Error('bad selector');
      return elements.filter((e) => e.sel.includes(sel));
    },
  };
}

test('findTitleElement uses the first selector that yields a non-empty element', () => {
  const empty = { sel: ['[data-test="task-title__input"]'], value: '', textContent: '' };
  const real = { sel: ['cu-task-title textarea'], value: '  Fix   login bug ', textContent: '' };
  const el = findTitleElement(fakeDoc([empty, real]));
  assert.equal(el, real);
  assert.equal(readTitle(el), 'Fix login bug');
});

test('findTitleElement falls back to textContent and returns null when nothing matches', () => {
  const h = { sel: ['.cu-task-title__name'], textContent: 'Plan sprint' };
  assert.equal(readTitle(findTitleElement(fakeDoc([h]))), 'Plan sprint');
  assert.equal(findTitleElement(fakeDoc([])), null);
});

test('readContextNames returns breadcrumbs most specific first', () => {
  const crumbs = ['Acme Apps', 'Folder A', 'Sprint 12'].map((t) => ({ sel: ['[data-test*="breadcrumb"] a'], textContent: t }));
  assert.deepEqual(readContextNames(fakeDoc(crumbs)), ['Sprint 12', 'Folder A', 'Acme Apps']);
  assert.deepEqual(readContextNames(fakeDoc([])), []);
});
