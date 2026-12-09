// Tiny command bus: shortcuts and quick search publish commands, the active view handles them.
const handlers = new Set();
export const bus = {
  on(fn) { handlers.add(fn); return () => handlers.delete(fn); },
  emit(cmd) { for (const h of handlers) h(cmd); return handlers.size > 0; },
};
