// Hand-written SVG charts (DOM). Colours come from CSS variables so dark mode works.
import { niceScale, barGeometry, labelStride, donutSegments } from './charts.js';

const NS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/**
 * Wrap a width-dependent drawing function in a container that redraws when its width changes.
 * draw(width) -> SVGElement. Returns {el, destroy}.
 */
export function responsive(draw, { minWidth = 240 } = {}) {
  const el = document.createElement('div');
  el.className = 'chart-host';
  let last = 0, ro = null;
  const paint = () => {
    const w = Math.max(minWidth, Math.floor(el.clientWidth || 0));
    if (Math.abs(w - last) < 1 && el.firstChild) return;
    last = w;
    el.replaceChildren(draw(w));
  };
  if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(paint); ro.observe(el); }
  // First paint after layout (also covers browsers without ResizeObserver).
  requestAnimationFrame(paint);
  return { el, destroy: () => ro && ro.disconnect() };
}

/**
 * Vertical bar chart. series: [{label, sub, seconds, title, billableSeconds?, segments?}]. Axis in hours.
 * opts: {ariaLabel, valueLabel(seconds) -> string, height}
 */
export function barChart(width, series, { ariaLabel, valueLabel = (v) => (v / 3600).toFixed(1), height = 220 } = {}) {
  const left = 40, right = 8, top = 16, bottom = 36;
  const pw = width - left - right, ph = height - top - bottom;
  const maxH = Math.max(0, ...series.map((x) => x.seconds / 3600));
  const scale = niceScale(maxH, 4);
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': ariaLabel || 'Bar chart', class: 'chart chart-bars' });
  for (const t of scale.ticks) {
    const y = top + ph - (t / scale.max) * ph;
    svg.append(s('line', { x1: left, x2: width - right, y1: y, y2: y, class: t === 0 ? 'axis' : 'grid' }));
    svg.append(s('text', { x: left - 6, y: y + 4, 'text-anchor': 'end', class: 'tick' }, `${+t.toFixed(2)}h`));
  }
  const geo = barGeometry(series.map((x) => x.seconds / 3600), { left, top, width: pw, height: ph, max: scale.max });
  const stride = labelStride(series.length, pw, series.some((x) => x.sub) ? 40 : 28);
  const showValues = series.length <= 10 && pw / Math.max(1, series.length) >= 38;
  series.forEach((it, i) => {
    const g = geo[i];
    const bar = s('g', { class: 'bar' },
      s('title', {}, it.title || `${it.label}: ${valueLabel(it.seconds)}`),
      s('rect', { x: g.x, y: top, width: g.w, height: ph, class: 'bar-hit' }),
      g.h > 0 && (it.segments ? stackedBar(it, g) : it.billableSeconds == null
        ? s('rect', { x: g.x, y: g.y, width: g.w, height: g.h, rx: 2, class: 'bar-fill' })
        : s('g', {},
          s('rect', { x: g.x, y: g.y, width: g.w, height: g.h, rx: 2, class: 'bar-nonbillable' }),
          s('rect', { x: g.x, y: g.y + g.h * (1 - Math.min(it.seconds, Math.max(0, it.billableSeconds)) / it.seconds),
            width: g.w, height: g.h * Math.min(it.seconds, Math.max(0, it.billableSeconds)) / it.seconds, class: 'bar-fill bar-billable' }))));
    svg.append(bar);
    if (showValues && it.seconds > 0) svg.append(s('text', { x: g.x + g.w / 2, y: g.y - 4, 'text-anchor': 'middle', class: 'val' }, valueLabel(it.seconds)));
    if (i % stride === 0) {
      svg.append(s('text', { x: g.x + g.w / 2, y: top + ph + 14, 'text-anchor': 'middle', class: 'tick' }, it.label));
      if (it.sub) svg.append(s('text', { x: g.x + g.w / 2, y: top + ph + 27, 'text-anchor': 'middle', class: 'tick sub' }, it.sub));
    }
  });
  return svg;
}

function stackedBar(item, geometry) {
  let bottom = geometry.y + geometry.h;
  return s('g', {}, item.segments.map(({ seconds, color, title }) => {
    const height = geometry.h * seconds / item.seconds;
    bottom -= height;
    return s('rect', { x: geometry.x, y: bottom, width: geometry.w, height, fill: color },
      s('title', {}, title));
  }));
}

/**
 * Donut chart. items: [{label, value, color, title}] ; centre: [bigText, smallText].
 * Colours may be CSS colours or var(--chart-N).
 */
export function donutChart(items, { ariaLabel, centre = [] } = {}) {
  const svg = s('svg', { viewBox: '0 0 200 200', role: 'img', 'aria-label': ariaLabel || 'Donut chart', class: 'chart chart-donut' });
  const segs = donutSegments(items.map((x) => x.value));
  if (!segs.length) {
    svg.append(s('circle', { cx: 100, cy: 100, r: 74, class: 'donut-empty' }));
  }
  for (const sg of segs) {
    const it = items[sg.index];
    svg.append(s('path', { d: sg.d, fill: it.color, class: 'seg', 'fill-rule': 'evenodd' }, s('title', {}, it.title || it.label)));
  }
  if (centre[0]) svg.append(s('text', { x: 100, y: centre[1] ? 100 : 106, 'text-anchor': 'middle', class: 'centre-big' }, centre[0]));
  if (centre[1]) svg.append(s('text', { x: 100, y: 120, 'text-anchor': 'middle', class: 'centre-small' }, centre[1]));
  return svg;
}
