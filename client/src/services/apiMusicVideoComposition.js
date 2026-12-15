/** Music Video composition documents and Blender film endpoints. */

import { createBlenderFilmApi } from './apiBlenderFilm.js';
import { request } from './apiCore.js';

export const getMusicVideoCodeDocument = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/document`, options);
export const generateMusicVideoCode = (id, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/generate`, { method: 'POST', body: JSON.stringify(body), ...options });
export const regenerateMusicVideoCodeSection = (id, sectionId, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/code/sections/${encodeURIComponent(sectionId)}/regenerate`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });

// ---- Composition document (render style `document`) ----
// A project-owned HTML composition document rendered over the song. Imports
// resolve to `{ project, document }`; the manifest to `{ document, available,
// files, totalBytes }`; the preview to `{ html, assets, width, height, fps, durationSec }`.
const compositionDocumentPath = (id) => `/music-video/${encodeURIComponent(id)}/composition/document`;
export const uploadMusicVideoMark = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks`, { method: 'POST', body: JSON.stringify(body), ...options });
export const authorMusicVideoMark = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/author`, { method: 'POST', body: JSON.stringify(body), ...options });
export const musicVideoMarkPreviewUrl = (id, markId) => `/api${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}/preview`;
export const renameMusicVideoMark = (id, markId, name, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}`, { method: 'PATCH', body: JSON.stringify({ name }), ...options });
export const deleteMusicVideoMark = (id, markId, options = {}) =>
  request(`${compositionDocumentPath(id)}/marks/${encodeURIComponent(markId)}`, { method: 'DELETE', ...options });
export const getMusicVideoCompositionDocument = (id, options = {}) => request(compositionDocumentPath(id), options);
export const importMusicVideoCompositionZip = (id, file, options = {}) => {
  const body = new FormData();
  body.append('file', file, file.name || 'composition.zip');
  return request(`${compositionDocumentPath(id)}/zip`, { method: 'POST', body, ...options });
};
export const importMusicVideoCompositionDirectory = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/directory`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const startMusicVideoCompositionTemplate = (id, template = 'layered', options = {}) =>
  request(`${compositionDocumentPath(id)}/template`, { method: 'POST', body: JSON.stringify({ template }), ...options });
/** `{ native, reason? }`: whether the document is the unmodified shipped template, whose scenes may play in the page. */
export const getMusicVideoCompositionPlayback = (id, options = {}) => request(`${compositionDocumentPath(id)}/playback`, options);
export const upgradeMusicVideoCompositionEngine = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/engine/upgrade`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const getMusicVideoCompositionExport = (id, options = {}) =>
  request(`${compositionDocumentPath(id)}/export`, { responseType: 'arraybuffer', ...options });
export const generateMusicVideoMixedMediaDocument = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/generate`, { method: 'POST', body: JSON.stringify(body || {}), ...options });
export const getMusicVideoMixedMediaCandidate = (id, options = {}) => request(`${compositionDocumentPath(id)}/candidate`, options);
export const reviseMusicVideoMixedMediaEvents = (id, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/events/revise`, { method: 'POST', body: JSON.stringify(body), ...options });
export const regenerateMusicVideoMixedMediaSection = (id, sectionId, body, options = {}) =>
  request(`${compositionDocumentPath(id)}/sections/${encodeURIComponent(sectionId)}/regenerate`, { method: 'POST', body: JSON.stringify(body), ...options });
export const acceptMusicVideoMixedMediaDocument = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/accept`, { method: 'POST', body: JSON.stringify({ directory }), ...options });
export const discardMusicVideoMixedMediaDocument = (id, directory, options = {}) =>
  request(`${compositionDocumentPath(id)}/candidate`, { method: 'DELETE', body: JSON.stringify({ directory }), ...options });
export const detachMusicVideoCompositionDocument = (id, options = {}) =>
  request(compositionDocumentPath(id), { method: 'DELETE', ...options });

export const musicVideoFilmApi = createBlenderFilmApi(id => `/music-video/${encodeURIComponent(id)}/blender`);
export const { musicVideoBlenderMediaUrl } = musicVideoFilmApi;
