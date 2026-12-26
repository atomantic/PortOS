/** Music Video code behind the shots: its files, the versions of one shot's code, and drawing a shot from it. */

import { request } from './apiCore.js';

// → { files: [{ path, bytes, mtime, revision }], truncated, jobs, changed }, paths relative to the project's code folder.
// `truncated`: there are more than PortOS lists. `jobs`: shots being drawn, waiting, or drawn since PortOS started, oldest first.
// `changed`: { [sceneId]: { [version id]: 'own' | 'shared' } }, the versions whose code changed after their clip was drawn.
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

const codeOf = (id, sceneId) => `/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/code`;
const versionOf = (id, sceneId, version) => `${codeOf(id, sceneId)}/versions/${encodeURIComponent(version)}`;
// The next four answer { scene, edit }: the shot as saved, with the edit result.
export const forkMusicVideoShotCode = (id, sceneId, options = {}) => request(`${codeOf(id, sceneId)}/versions`, { method: 'POST', ...options });
export const switchMusicVideoShotCode = (id, sceneId, version, options = {}) => request(`${versionOf(id, sceneId, version)}/use`, { method: 'POST', ...options });
// `path`: the project's file or folder that the version gets its own copies of. Also → copied, the paths of the new ones.
export const copyIntoMusicVideoShotCode = (id, sceneId, version, path, options = {}) =>
  request(`${versionOf(id, sceneId, version)}/files`, { method: 'POST', body: JSON.stringify({ path }), ...options });
export const deleteMusicVideoShotCodeVersion = (id, sceneId, version, options = {}) => request(versionOf(id, sceneId, version), { method: 'DELETE', ...options });

// `run` is the command as shown: PortOS runs no other. → { job }, which then advances through `music-video:shot-code-render`.
export const renderMusicVideoShotCode = (id, sceneId, run, options = {}) =>
  request(`${codeOf(id, sceneId)}/render`, { method: 'POST', body: JSON.stringify({ run }), ...options });
const jobOf = (id, jobId) => `/music-video/${encodeURIComponent(id)}/shot-code/jobs/${encodeURIComponent(jobId)}`;
// → { ok }: false when the job was over, or its movie was on its way to the shot.
export const cancelMusicVideoShotCodeRender = (id, jobId, options = {}) => request(`${jobOf(id, jobId)}/cancel`, { method: 'POST', ...options });
// → the text the command printed
export const getMusicVideoShotCodeLog = (id, jobId, options = {}) => request(`${jobOf(id, jobId)}/log`, { responseType: 'text', ...options });
