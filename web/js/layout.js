// Calendar layout and overlap computation (pure).

/**
 * Assign side-by-side columns to overlapping blocks.
 * items: [{id, start, end}] (numbers). Returns Map id -> {col, cols}.
 */
export function layoutColumns(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const out = new Map();
  let cluster = [];
  let clusterEnd = -Infinity;
  const flush = () => {
    if (!cluster.length) return;
    const colEnds = [];
    for (const it of cluster) {
      let c = colEnds.findIndex((e) => e <= it.start);
      if (c === -1) { c = colEnds.length; colEnds.push(it.end); } else colEnds[c] = it.end;
      out.set(it.id, { col: c, cols: 0 });
    }
    for (const it of cluster) out.get(it.id).cols = colEnds.length;
    cluster = [];
  };
  for (const it of sorted) {
    if (it.start >= clusterEnd) { flush(); clusterEnd = -Infinity; }
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  flush();
  return out;
}

/** Overlapping pairs among entries ({id, start, end}); returns [{a, b, seconds}]. Times in ms. */
export function computeOverlaps(entries) {
  const rows = [...entries].sort((x, y) => x.start - y.start);
  const out = [];
  let latest = null;
  for (const r of rows) {
    if (latest && r.start < latest.end) {
      out.push({ a: latest.id, b: r.id, seconds: Math.round((Math.min(latest.end, r.end) - r.start) / 1000) });
    }
    if (!latest || r.end > latest.end) latest = r;
  }
  return out;
}

/** Set of entry ids that take part in any overlap. */
export function overlapIds(pairs) {
  const s = new Set();
  for (const p of pairs) { s.add(p.a); s.add(p.b); }
  return s;
}

/** Clamp and snap a drag. Returns {startMin, endMin} (minutes into day) with a minimum size. */
export function dragResult(mode, origStart, origEnd, deltaMin, step = 15, minLen = 15) {
  const sn = (v) => Math.round(v / step) * step;
  let s = origStart, e = origEnd;
  if (mode === 'move') {
    const len = origEnd - origStart;
    s = sn(origStart + deltaMin);
    e = s + len;
  } else if (mode === 'resize-end') {
    e = Math.max(sn(origEnd + deltaMin), origStart + minLen);
  } else if (mode === 'resize-start') {
    s = Math.min(sn(origStart + deltaMin), origEnd - minLen);
  } else if (mode === 'create') {
    s = sn(origStart); e = sn(origStart + deltaMin);
    if (e < s) [s, e] = [e, s];
    if (e - s < minLen) e = s + minLen;
  }
  return { startMin: s, endMin: e };
}
