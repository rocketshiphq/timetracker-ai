// Name / colour lookups from the app state, shared by the reports and dashboard views.
import { state, projectById, clientById, tagById, taskById } from '../state.js';
import { noneLabel } from './model.js';

export const chartVar = (i) => `var(--chart-${(i % 8) + 1})`;

export function memberLabel(uid) {
  const m = state.members.find((x) => x.id === uid);
  return m ? (m.fullname || m.email) : null;
}
export function projectName(id) { const p = projectById(id); return id ? (p ? p.name : `Project ${id}`) : noneLabel('projects'); }
export function projectColor(id) { const p = projectById(id); return id ? ((p && p.color) || 'var(--chart-8)') : 'var(--muted)'; }
export function clientNameOfProject(pid) { const p = projectById(pid); const c = p && clientById(p.client_id); return c ? c.name : ''; }
export function tagNames(ids) { return (ids || []).map((t) => (tagById(t) || {}).name).filter(Boolean); }

/** Lookup object for model.summaryRows. */
export const summaryLookup = {
  name(by, id) {
    if (id == null) return null;
    switch (by) {
      case 'projects': return projectName(id);
      case 'users': return memberLabel(id) || (state.user && state.user.id === id ? state.user.fullname : null) || `User ${id}`;
      case 'clients': return (clientById(id) || {}).name || `Client ${id}`;
      case 'tasks': return (taskById(id) || {}).name || `Task ${id}`;
      case 'tags': return (tagById(id) || {}).name || `Tag ${id}`;
      default: return null;
    }
  },
  color(by, id, i, hex) {
    if (by === 'projects') return id == null ? 'var(--muted)' : (hex || projectColor(id));
    return id == null ? 'var(--muted)' : chartVar(i);
  },
};
