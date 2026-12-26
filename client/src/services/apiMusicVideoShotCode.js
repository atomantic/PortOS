/** Music Video code files behind the shots: list, read, write, upload, delete and the download address. */

import { request } from './apiCore.js';

// → { files: [{ path, bytes, mtime, revision }], truncated }, paths relative to the project's code folder. `truncated`: there are more than PortOS lists.
export const listMusicVideoShotCode = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/shot-code`, options);
// → one of those with `content`, or `content: null` and `unreadable: 'binary' | 'large'`.
export const getMusicVideoShotCodeFile = (id, path, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shot-code/file?${new URLSearchParams({ path })}`, options);
// body: { path, content, baseRevision? }. 409 when the file is no longer the one at `baseRevision` (left out or null: it must be new).
export const saveMusicVideoShotCodeFile = (id, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shot-code/file`, { method: 'PUT', body: JSON.stringify(body), ...options });
// Any file type. `baseRevision` as above.
export const uploadMusicVideoShotCodeFile = (id, { path, file, baseRevision = null }, options = {}) => {
  const body = new FormData();
  body.append('path', path);
  if (baseRevision) body.append('baseRevision', baseRevision);
  body.append('file', file, file.name || 'file');
  return request(`/music-video/${encodeURIComponent(id)}/shot-code/files`, { method: 'POST', body, ...options });
};
// A path ending in `/` deletes the listed files of that folder. → { deleted, keptUnlisted }: true when hidden files or caches are still in it.
export const deleteMusicVideoShotCode = (id, path, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/shot-code?${new URLSearchParams({ path })}`, { method: 'DELETE', ...options });
export const musicVideoShotCodeDownloadUrl = (id, path) =>
  `/api/music-video/${encodeURIComponent(id)}/shot-code/download?${new URLSearchParams({ path })}`;
