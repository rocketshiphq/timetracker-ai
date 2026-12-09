// DOM helpers for the ClickUp task view. Written against a minimal DOM surface
// (querySelectorAll, textContent, value, getAttribute) so they can be unit tested with a shim.
// ClickUp's markup changes often, so every lookup tries several selectors in order.

export const TITLE_SELECTORS = [
  '[data-test="task-title__input"]',
  '[data-test="task-title"] textarea',
  '[data-test="task-title__title-overlay"]',
  '[data-test*="task-title"] textarea',
  '[data-test*="task-title"]',
  'cu-task-title textarea',
  'cu-task-title [contenteditable]',
  'cu-task-title',
  '.cu-task-title__name',
  '[class*="task-title"] textarea',
  '[class*="task-title__"]',
  '[data-tt-clickup-title]', // test fixtures / explicit hook
];

export const BREADCRUMB_SELECTORS = [
  '[data-test*="breadcrumb"] a',
  '[data-test*="breadcrumb"] [data-test*="item"]',
  'cu-task-view-breadcrumb a',
  'cu-breadcrumbs a',
  'nav[aria-label*="readcrumb"] a',
  '[class*="breadcrumb"] a',
  '[data-tt-clickup-crumb]',
];

function textOf(el) {
  if (!el) return '';
  const v = typeof el.value === 'string' && el.value ? el.value : el.textContent;
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function isVisible(el) {
  if (!el) return false;
  if (typeof el.getClientRects === 'function') {
    return el.getClientRects().length > 0 || el.offsetParent !== undefined && el.offsetParent !== null;
  }
  return true;
}

/** First non-empty, visible title element. */
export function findTitleElement(doc) {
  for (const sel of TITLE_SELECTORS) {
    let nodes;
    try { nodes = doc.querySelectorAll(sel); } catch { continue; }
    for (const el of nodes) {
      if (textOf(el) && isVisible(el)) return el;
    }
  }
  return null;
}

export function readTitle(el) {
  return textOf(el);
}

/** Context names, most specific first (list, folder, space). */
export function readContextNames(doc) {
  for (const sel of BREADCRUMB_SELECTORS) {
    let nodes;
    try { nodes = [...doc.querySelectorAll(sel)]; } catch { continue; }
    const names = nodes.map(textOf).filter(Boolean);
    if (names.length) return names.reverse();
  }
  return [];
}
