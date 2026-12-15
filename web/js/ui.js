import { appPath } from './base.js';
// Small DOM helpers and shared UI primitives (no framework).

/** h('div.card#id', {class, onclick, aria-label:..}, ...children) -> HTMLElement. */
export function h(spec, attrs, ...children) {
  const m = /^([a-z0-9-]*)((?:[.#][\w-]+)*)$/i.exec(spec);
  const tag = (m && m[1]) || 'div';
  const el = document.createElement(tag);
  if (m && m[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g)) {
      if (part[0] === '.') el.classList.add(part.slice(1)); else el.id = part.slice(1);
    }
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.classList.add(...String(v).split(' ').filter(Boolean));
    else if (k === 'style' && typeof v === 'object') {
      for (const [property, value] of Object.entries(v)) {
        if (property.startsWith('--')) el.style.setProperty(property, value);
        else el.style[property] = value;
      }
    }
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden') el[k] = v;
    else if (k === 'href' || k === 'src') el.setAttribute(k, appPath(v));
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const ICONS = {
  play: 'M8 5v14l11-7z', stop: 'M6 6h12v12H6z', plus: 'M12 5v14M5 12h14', trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  edit: 'M4 20h4L19 9l-4-4L4 16z', copy: 'M9 9h10v11H9zM5 15V4h10', check: 'M5 12l5 5 9-10', x: 'M6 6l12 12M18 6L6 18',
  chevL: 'M15 5l-7 7 7 7', chevR: 'M9 5l7 7-7 7', chevD: 'M6 9l6 6 6-6', dollar: 'M12 3v18M16 7.5c0-1.7-1.8-3-4-3s-4 1.1-4 3 1.8 2.5 4 3 4 1.3 4 3.2-1.8 3-4 3-4-1.3-4-3',
  tag: 'M3 12V4h8l10 10-8 8z', star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  cal: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4', list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  more: 'M6 12h.01M12 12h.01M18 12h.01', split: 'M12 3v18M5 8l-2 4 2 4M19 8l2 4-2 4', bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4',
  folder: 'M3 6h6l2 2h10v11H3z', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5', gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM4 12h2M18 12h2M12 4v2M12 18v2',
  chart: 'M4 20h16M7 17v-5M12 17V5M17 17V9', grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  people: 'M15 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m16 0v-2a4 4 0 0 0-3-4M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0zm6 0a4 4 0 0 1-3 4',
  briefcase: 'M3 7h18v13H3zM8 7V4h8v3M3 12a18 18 0 0 0 18 0', menu: 'M4 6h16M4 12h16M4 18h16',
  clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4l3 2', warn: 'M12 4l9 16H3zM12 10v4M12 17v.01', pause: 'M8 5v14M16 5v14',
};
export function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size); s.setAttribute('height', size);
  s.setAttribute('fill', name === 'play' || name === 'stop' ? 'currentColor' : 'none');
  s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true'); s.classList.add('icon');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.more);
  s.append(p);
  return s;
}

export function iconButton(name, label, onclick, extra = {}) {
  return h('button.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick, ...extra }, icon(name));
}

/** Coloured project dot. */
export function dot(color) { return h('span.dot', { style: { background: color || 'var(--muted)' } }); }

/** Remove all children and append new ones. */
export function setChildren(el, ...children) { el.replaceChildren(); append(el, children); return el; }

// ---------------------------------------------------------------------------------- toasts
export function toast(message, opts = {}) {
  const host = document.getElementById('toasts');
  const t = h('div.toast', { class: opts.kind === 'error' ? 'toast-error' : '', role: opts.kind === 'error' ? 'alert' : 'status' },
    h('span.toast-msg', String(message)));
  let timer;
  const close = () => { clearTimeout(timer); t.remove(); };
  if (opts.actionLabel) {
    t.append(h('button.btn.btn-link', { type: 'button', onclick: () => { close(); opts.onAction && opts.onAction(); } }, opts.actionLabel));
  }
  t.append(iconButton('x', 'Dismiss', close));
  host.append(t);
  const ms = opts.timeout ?? (opts.kind === 'error' ? 8000 : 5000);
  if (ms > 0) timer = setTimeout(close, ms);
  return close;
}
export const toastError = (e) => toast(e && e.message ? e.message : String(e), { kind: 'error' });

// ---------------------------------------------------------------------------------- dialogs
let openDialogs = 0;
export const isDialogOpen = () => openDialogs > 0;

/**
 * Modal dialog using <dialog>. body: Node. actions: [{label, value, primary, danger, validate?}]
 * Resolves with the chosen action value (or undefined when dismissed). Never uses window.alert/confirm.
 */
export function openDialog({ title, body, actions = [{ label: 'Close', value: true, primary: true }], wide = false, onOpen }) {
  return new Promise((resolve) => {
    const dlg = h('dialog.dialog', { class: wide ? 'dialog-wide' : '', 'aria-labelledby': 'dlg-title' });
    const form = h('div.dialog-body', body);
    const foot = h('div.dialog-actions');
    const close = (v) => { if (dlg.open) dlg.close(); dlg.remove(); openDialogs--; resolve(v); };
    for (const a of actions) {
      foot.append(h('button.btn', {
        type: 'button', class: a.primary ? 'btn-primary' : a.danger ? 'btn-danger' : 'btn-ghost',
        onclick: () => { if (a.validate && !a.validate()) return; close(a.value); },
      }, a.label));
    }
    dlg.append(h('h2#dlg-title.dialog-title', title), form, foot);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(undefined); });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) close(undefined); });
    document.body.append(dlg);
    openDialogs++;
    dlg.showModal();
    if (onOpen) onOpen(dlg, close);
    const first = dlg.querySelector('[autofocus], input, select, textarea') || foot.querySelector('.btn-primary, .btn-danger');
    if (first) first.focus();
  });
}

/** Non-blocking confirm built on a modal <dialog>. Resolves true / false. */
export async function confirmDialog(message, { title = 'Please confirm', confirmLabel = 'Confirm', danger = false } = {}) {
  const v = await openDialog({
    title, body: h('p', message),
    actions: [{ label: 'Cancel', value: false }, { label: confirmLabel, value: true, primary: !danger, danger }],
  });
  return v === true;
}

/** Prompt-like dialog for a single text value. Resolves string or null. */
export async function textDialog(title, { label = '', value = '', placeholder = '', confirmLabel = 'Save' } = {}) {
  const input = h('input.input', { type: 'text', value, placeholder, 'aria-label': label || title });
  const v = await openDialog({
    title, body: h('label.field', label && h('span.label', label), input),
    actions: [{ label: 'Cancel', value: null }, { label: confirmLabel, value: 'ok', primary: true }],
    onOpen: (dlg, close) => input.addEventListener('keydown', (e) => { if (e.key === 'Enter') close('ok'); }),
  });
  return v === 'ok' ? input.value.trim() : null;
}

// ---------------------------------------------------------------------------------- popovers
/**
 * Anchor a floating panel under an element. Returns {close, panel}. Closes on outside click / Escape.
 */
export function popover(anchor, content, { align = 'left', onClose, width } = {}) {
  closePopovers();
  const panel = h('div.popover', { role: 'dialog' }, content);
  if (width) panel.style.minWidth = width + 'px';
  // A modal dialog makes everything outside it inert, including body-level pickers.
  const dialog = anchor.closest?.('dialog[open]');
  (dialog || document.body).append(panel);
  const place = () => {
    const r = anchor.getBoundingClientRect();
    const pw = panel.offsetWidth, ph = panel.offsetHeight;
    let left = align === 'right' ? r.right - pw : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
    let top = r.bottom + 4;
    if (top + ph > window.innerHeight - 8 && r.top - ph - 4 > 8) top = r.top - ph - 4;
    panel.style.left = left + 'px';
    panel.style.top = Math.max(8, Math.min(top, window.innerHeight - ph - 8)) + 'px';
  };
  place();
  const close = () => {
    clearTimeout(listen);
    panel.remove();
    dialog?.removeEventListener('close', close);
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', esc, true);
    window.removeEventListener('resize', place);
    activePopover = null;
    onClose && onClose();
  };
  const outside = (e) => { if (!panel.contains(e.target) && !anchor.contains(e.target)) close(); };
  const esc = (e) => {
    if (e.key !== 'Escape' || (dialog && !dialog.contains(e.target))) return;
    e.preventDefault();
    e.stopPropagation();
    close();
    anchor.focus?.();
  };
  const listen = setTimeout(() => document.addEventListener('mousedown', outside, true));
  dialog?.addEventListener('close', close);
  document.addEventListener('keydown', esc, true);
  window.addEventListener('resize', place);
  activePopover = { close };
  return { close, panel, place };
}
let activePopover = null;
export function closePopovers() { if (activePopover) activePopover.close(); }

/** Simple actions menu. items: [{label, onclick, danger, icon, checked}] */
export function menu(anchor, items, { align = 'right', onClose } = {}) {
  const list = h('div.menu', { role: 'menu' }, items.filter(Boolean).map((it) =>
    it.separator ? h('hr') : h('button.menu-item', {
      type: 'button', role: it.checked === undefined ? 'menuitem' : 'menuitemradio',
      'aria-checked': it.checked === undefined ? undefined : String(it.checked),
      class: it.danger ? 'danger' : '',
      onclick: () => { p.close(); it.onclick(); },
    }, it.icon && icon(it.icon), it.label)));
  const p = popover(anchor, list, { align, onClose });
  (list.querySelector('[aria-checked="true"]') || list.querySelector('button'))?.focus();
  list.addEventListener('keydown', (e) => {
    const btns = [...list.querySelectorAll('button')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
  });
  return p;
}

export function debounce(fn, ms = 200) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function emptyState(title, text) { return h('div.empty', h('strong', title), text && h('p.muted', text)); }
export function spinner() { return h('div.loading', { role: 'status' }, 'Loading...'); }
/** Download text as a file client-side. */
export function saveText(name, text, type = 'text/plain') {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Copy failed. Select the text and copy it manually.', { kind: 'error' }); }
}
