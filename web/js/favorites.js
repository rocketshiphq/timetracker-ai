// Favourites (GET/POST/PUT/DELETE /api/v9/me/favorites).
import { post, put, del, get } from './api.js';
import { state, emit } from './state.js';
import { toast, toastError } from './ui.js';

export async function reloadFavorites() {
  const f = await get('/api/v9/me/favorites');
  state.favorites = (f || []).filter((x) => x.workspace_id === state.wid);
  emit('favorites');
}
export async function addFavorite(entry) {
  try {
    if (!entry.description && !entry.project_id) { toast('A favourite needs a description or a project', { kind: 'error' }); return; }
    await post('/api/v9/me/favorites', {
      workspace_id: state.wid, description: entry.description || '', project_id: entry.project_id, task_id: entry.task_id,
      tag_ids: entry.tag_ids || [], billable: true, rank: state.favorites.length + 1,
    });
    await reloadFavorites(); toast('Added to favourites');
  } catch (e) { toastError(e); }
}
export async function removeFavorite(id) {
  try { await del(`/api/v9/me/favorites/${id}`); await reloadFavorites(); } catch (e) { toastError(e); }
}
export async function moveFavorite(id, dir) {
  const list = [...state.favorites].sort((a, b) => (a.rank || 0) - (b.rank || 0));
  const i = list.findIndex((f) => f.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  try {
    for (let k = 0; k < list.length; k++) if (list[k].rank !== k + 1) await put('/api/v9/me/favorites', { favorite_id: list[k].id, rank: k + 1 });
    await reloadFavorites();
  } catch (e) { toastError(e); }
}
