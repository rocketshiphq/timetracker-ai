// Chart maths (pure, no DOM): scales, bar geometry, donut arcs, percentage rounding.

/** Round up to a "nice" number for axis maxima. Returns {max, step, ticks:[0..max]}. */
export function niceScale(maxValue, targetTicks = 4) {
  if (!(maxValue > 0)) return { max: 1, step: 1, ticks: [0, 1] };
  const raw = maxValue / targetTicks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const max = Math.ceil(maxValue / step - 1e-9) * step;
  const ticks = [];
  for (let i = 0, n = Math.round(max / step); i <= n; i++) ticks.push(Math.round(i * step * 1e6) / 1e6);
  return { max, step, ticks };
}

/** Bars laid out in a plot box. Returns [{x, y, w, h, value}] (SVG coordinates, y grows downwards). */
export function barGeometry(values, { left, top, width, height, max, gap = 0.3, maxBarWidth = 56 }) {
  const n = values.length;
  if (!n) return [];
  const slot = width / n;
  const w = Math.min(maxBarWidth, slot * (1 - gap));
  return values.map((v, i) => {
    const h = max > 0 ? Math.max(v > 0 ? 1 : 0, (v / max) * height) : 0;
    return { x: left + slot * i + (slot - w) / 2, y: top + height - h, w, h, value: v };
  });
}

/** Show every k-th x label so that labels do not collide. */
export function labelStride(count, plotWidth, minPx = 34) {
  const fit = Math.max(1, Math.floor(plotWidth / minPx));
  return Math.max(1, Math.ceil(count / fit));
}

/** Largest-remainder rounding so the displayed percentages add up to 100. Zero total gives zeros. */
export function roundPercents(values) {
  const total = values.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return values.map(() => 0);
  const raw = values.map((v) => (v / total) * 100);
  const floors = raw.map(Math.floor);
  let rest = 100 - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - floors[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) floors[order[k][1]]++;
  return floors;
}

const r2 = (n) => Math.round(n * 100) / 100;
const pt = (cx, cy, r, a) => [r2(cx + r * Math.sin(a)), r2(cy - r * Math.cos(a))];

/** Ring segment path (angles in radians, 0 = 12 o'clock, clockwise). */
export function arcPath(cx, cy, rOuter, rInner, a0, a1) {
  const sweep = a1 - a0;
  if (sweep >= Math.PI * 2 - 1e-6) { // full ring: two halves
    const mid = a0 + Math.PI;
    return `${arcPath(cx, cy, rOuter, rInner, a0, mid)} ${arcPath(cx, cy, rOuter, rInner, mid, a0 + Math.PI * 2 - 1e-4)}`;
  }
  const large = sweep > Math.PI ? 1 : 0;
  const [x0, y0] = pt(cx, cy, rOuter, a0), [x1, y1] = pt(cx, cy, rOuter, a1);
  const [x2, y2] = pt(cx, cy, rInner, a1), [x3, y3] = pt(cx, cy, rInner, a0);
  return `M${x0} ${y0}A${rOuter} ${rOuter} 0 ${large} 1 ${x1} ${y1}L${x2} ${y2}A${rInner} ${rInner} 0 ${large} 0 ${x3} ${y3}Z`;
}

/** Donut segments for values (zeros skipped). Returns [{index, value, fraction, d}]. */
export function donutSegments(values, { cx = 100, cy = 100, r = 90, inner = 58 } = {}) {
  const total = values.reduce((a, b) => a + (b > 0 ? b : 0), 0);
  if (!(total > 0)) return [];
  const out = [];
  let a = 0;
  values.forEach((v, index) => {
    if (!(v > 0)) return;
    const frac = v / total;
    const a1 = a + frac * Math.PI * 2;
    out.push({ index, value: v, fraction: frac, d: arcPath(cx, cy, r, inner, a, a1) });
    a = a1;
  });
  return out;
}

/** Keep the largest `max` items and merge the rest into one "Other" item. */
export function collapseTail(items, max = 8, otherLabel = 'Other') {
  if (items.length <= max) return items;
  const sorted = [...items].sort((a, b) => b.value - a.value);
  const head = sorted.slice(0, max - 1);
  const tail = sorted.slice(max - 1);
  return [...head, { label: otherLabel, value: tail.reduce((s, x) => s + x.value, 0), color: null, other: true }];
}
