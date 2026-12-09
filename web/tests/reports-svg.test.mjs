import test from 'node:test';
import assert from 'node:assert/strict';
import { barChart } from '../js/reports/svg.js';

// A tiny SVG surface; no browser behavior is mocked by the geometry assertion.
class Element {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...children) { this.children.push(...children); }
}
function descendants(el) { return [el, ...el.children.flatMap(descendants)]; }

test('billable bars stack to the total height; legacy total-only callers keep one fill', () => {
  const originalDocument = globalThis.document, originalNode = globalThis.Node;
  globalThis.Node = Element;
  globalThis.document = { createElementNS: (_, tag) => new Element(tag), createTextNode: (text) => Object.assign(new Element('#text'), { text }) };
  try {
    const svg = barChart(400, [{ label: 'Monday', seconds: 3600, billableSeconds: 900 }]);
    const nodes = descendants(svg);
    const full = nodes.find((n) => n.attrs.class === 'bar-nonbillable');
    const billable = nodes.find((n) => n.attrs.class === 'bar-fill bar-billable');
    assert.ok(full.attrs.height > 0);
    assert.equal(billable.attrs.height / full.attrs.height, .25);
    assert.equal(billable.attrs.y + billable.attrs.height, full.attrs.y + full.attrs.height);
    const legacy = descendants(barChart(400, [{ label: 'Monday', seconds: 3600 }]));
    assert.equal(legacy.filter((n) => n.attrs.class === 'bar-fill').length, 1);
    assert.equal(legacy.some((n) => n.attrs.class === 'bar-nonbillable'), false);
  } finally { globalThis.document = originalDocument; globalThis.Node = originalNode; }
});
