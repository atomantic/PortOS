/** Music Video project listing, record management and project-level settings. */

import { request } from './apiCore.js';

// Music Video production mode (#1760). Director scene-board project CRUD + the
// offline beat/tempo/section analysis. `options` lets a caller suppress
// request()'s auto-toast with `{ silent: true }` when it owns its own error UI.

// Bounded summary page (#10169), newest-created first unless `sort` is 'updated' or
// 'name': `{ items, total, nextCursor }`
// for the index and header picker, never the full project records.
export const listMusicVideoProjectSummaries = ({ cursor, limit, statusFilter, q, sort } = {}, options = {}) => {
  const query = new URLSearchParams({ summary: '1' });
  if (limit != null) query.set('limit', String(limit));
  if (cursor != null) query.set('cursor', String(cursor));
  if (statusFilter) query.set('statusFilter', statusFilter);
  if (q) query.set('q', q);
  if (sort) query.set('sort', sort);
  return request(`/music-video?${query}`, options);
};
/** Newest-first project identities for pickers that do not render card state. */
export const listMusicVideoProjectPicker = ({ cursor, limit } = {}, options = {}) => {
  const query = new URLSearchParams();
  if (limit != null) query.set('limit', String(limit));
  if (cursor != null) query.set('cursor', String(cursor));
  return request(`/music-video/picker?${query}`, options);
};
/** Version picker reads only the selected lineage, including siblings outside the project picker page. */
export async function listMusicVideoProjectVersions(rootId, options = {}) {
  const versions = new Map();
  const query = new URLSearchParams({ summary: '1', versionRoot: rootId, limit: '100' });
  let cursor;
  do {
    if (cursor != null) query.set('cursor', cursor);
    const page = await request(`/music-video?${query}`, options);
    for (const version of page.items) versions.set(version.id, version);
    if (cursor != null && page.nextCursor === cursor) throw new Error('Version list did not advance');
    cursor = page.nextCursor;
  } while (cursor != null);
  return [...versions.values()];
}
export const getMusicVideoCatalogCompletion = (ingredientIds, options = {}) => {
  const query = new URLSearchParams(ingredientIds.map(id => ['ingredientId', id]));
  return request(`/music-video/catalog-completion?${query}`, options);
};
// Live `{ id, name }` rows for the sidebar's Music Video sub-nav.
export { listMusicVideoProjectNames } from './apiNavNames.js';
// Built-in character styles a project loads through `concept.characterStyleId`,
// each with this install's character sheet (`referenceImageId`, or null).
export const listMusicVideoCharacterStyles = (options = {}) => request('/music-video/character-styles', options);
export const setMusicVideoCharacterStyleReference = (id, imageId, options = {}) => request(`/music-video/character-styles/${encodeURIComponent(id)}/reference`, {
  method: 'PUT', body: JSON.stringify({ imageId }), ...options,
});

// Named cuts of a project's edit. A restore answers the project with the cut on the board, and the cut
// (`before`) it saved of the edit that was there.
export const listMusicVideoCuts = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cuts`, options);
export const saveMusicVideoCut = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cuts`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const saveMusicVideoCutBeforeSongChange = (id, options = {}) => saveMusicVideoCut(id, { label: 'Before changing the song' }, options);
export const restoreMusicVideoCut = (id, cutId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cuts/${encodeURIComponent(cutId)}/restore`, { method: 'POST', ...options });
export const deleteMusicVideoCut = (id, cutId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cuts/${encodeURIComponent(cutId)}`, { method: 'DELETE', ...options });

export const createMusicVideoProject = (data, options = {}) => request('/music-video', {
  method: 'POST', body: JSON.stringify(data), ...options,
});
// A project seeded with the track's cached analysis, aligned lyrics, vocal stem and MIDI → { project, seeded }.
export const createMusicVideoFromTrack = (data, options = {}) => request('/music-video/from-track', {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const cloneMusicVideoProject = (id, data = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/clone`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
// `edit: true` asks for the board edit result (`{ edit }`) where the patch allows it; the reply
// is otherwise the whole project, so check `reply.edit` before relying on either.
export const updateMusicVideoProject = (id, patch, { edit = false, ...options } = {}) => request(`/music-video/${encodeURIComponent(id)}${edit ? '?edit=1' : ''}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const measureMusicVideoColorMatch = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/color-match/measure`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

export const setMusicVideoColorMatchReference = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/color-match/reference`, {
  method: 'PUT', body: JSON.stringify(body), ...options,
});
export const labelMusicVideoReferencesFromCatalog = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/references/catalog-labels`, {
  method: 'POST', ...options,
});

// Mark the project finished outside PortOS (or clear it); returns the presented project.
export const setMusicVideoFinishedOutside = (id, { finished, note } = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/finished-outside`, {
  method: 'PUT', body: JSON.stringify({ finished, ...(note ? { note } : {}) }), ...options,
});
/** `state`: 'complete' | 'in-progress' marks the project; 'auto' lets its final render decide again. */
export const setMusicVideoCompletion = (id, state, options = {}) => request(`/music-video/${encodeURIComponent(id)}/completion`, {
  method: 'PUT', body: JSON.stringify({ state }), ...options,
});
export const setMusicVideoLibraryArchive = (id, archived, options = {}) => request(`/music-video/${encodeURIComponent(id)}/library-archive`, {
  method: 'PUT', body: JSON.stringify({ archived }), ...options,
});
export const deleteMusicVideoProject = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}`, {
  method: 'DELETE', ...options,
});
