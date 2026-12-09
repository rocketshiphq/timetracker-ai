// A tiny HTML parser + selector engine, just enough for the integration fixtures (no dependencies).
const VOID = new Set(['input', 'br', 'meta', 'img', 'link', 'hr']);

class El {
  constructor(tag, attrs) { this.tagName = tag; this.attrs = attrs; this.children = []; this.parent = null; this.text = ''; }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  get textContent() { return this.text + this.children.map((c) => (c instanceof El ? c.textContent : c)).join(''); }
  get value() {
    if (this.tagName === 'input') return this.attrs.value ?? '';
    if (this.tagName === 'textarea') return this.textContent;
    return undefined;
  }
  all() { return this.children.filter((c) => c instanceof El).flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(sel) { return queryAll(this, sel); }
}

function parseAttrs(s) {
  const out = {};
  for (const m of s.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

export function parseHTML(html) {
  const root = new El('#root', {});
  let cur = root, title = '';
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[5] !== undefined) { cur.children.push(m[5]); continue; }
    if (m[2] === undefined) continue; // comment
    const tag = m[2].toLowerCase();
    if (m[1]) {
      let n = cur;
      while (n && n.tagName !== tag) n = n.parent;
      if (n && n.parent) { if (tag === 'title') title = n.textContent; cur = n.parent; }
    } else {
      const el = new El(tag, parseAttrs(m[3]));
      el.parent = cur; cur.children.push(el);
      if (!VOID.has(tag) && !m[4]) cur = el;
    }
  }
  const doc = root;
  doc.title = title.replace(/\s+/g, ' ').trim();
  return doc;
}

function parseCompound(s) {
  const c = { tag: null, id: null, classes: [], attrs: [] };
  const re = /^([\w-]+)|#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:([*^$]?=)"?([^"\]]*)"?)?\]/y;
  let m, i = 0;
  while (i < s.length) {
    re.lastIndex = i;
    m = re.exec(s);
    if (!m) throw new Error('unsupported selector: ' + s);
    if (m[1]) c.tag = m[1].toLowerCase();
    else if (m[2]) c.id = m[2];
    else if (m[3]) c.classes.push(m[3]);
    else c.attrs.push({ name: m[4], op: m[5] || null, val: m[6] });
    i = re.lastIndex;
  }
  return c;
}

function matches(el, c) {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.attrs.id !== c.id) return false;
  const cls = (el.attrs.class || '').split(/\s+/);
  if (!c.classes.every((k) => cls.includes(k))) return false;
  return c.attrs.every(({ name, op, val }) => {
    if (!(name in el.attrs)) return false;
    const v = el.attrs[name];
    if (!op) return true;
    if (op === '=') return v === val;
    if (op === '*=') return v.includes(val);
    if (op === '^=') return v.startsWith(val);
    if (op === '$=') return v.endsWith(val);
    return false;
  });
}

function queryAll(root, selector) {
  const out = new Set();
  for (const part of selector.split(',')) {
    const chain = part.trim().split(/\s+/).map(parseCompound);
    for (const el of root.all()) {
      if (!matches(el, chain[chain.length - 1])) continue;
      let ok = true, p = el.parent, i = chain.length - 2;
      while (i >= 0) {
        while (p && !matches(p, chain[i])) p = p.parent;
        if (!p) { ok = false; break; }
        p = p.parent; i--;
      }
      if (ok) out.add(el);
    }
  }
  return [...out];
}
