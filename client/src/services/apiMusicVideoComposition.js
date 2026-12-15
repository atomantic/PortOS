/** Music Video composition documents and additional production endpoints. */

import { request } from './apiCore.js';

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

export const getMusicVideoDependencyImpact = (id, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-impact`, options);
export const startMusicVideoDependencyRepair = (id, basis, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/dependency-repairs`, { method: 'POST', body: JSON.stringify({ basis }), ...options });

export const repairMusicVideoPerformance = (id, sceneId, input, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/performance-repair`, {
    method: 'POST', body: JSON.stringify(input), ...options,
  });

export const previewMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/preview`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});
export const applyMusicVideoAudioTiming = (id, data, options = {}) => request(`/music-video/${encodeURIComponent(id)}/audio-timing/apply`, {
  method: 'POST', body: JSON.stringify(data), ...options,
});

// Human-reviewed production planning and proof. These never accept approval state in a project PATCH.
export const getMusicVideoProductionReview = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review`, options);
// `{ readiness }` alone, for a board holding the project without it.
export const getMusicVideoProductionReadiness = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/readiness`, options);
export const checkMusicVideoOverlayText = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/text-check`, { method: 'POST', ...options });
export const reverifyMusicVideoAlignment = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/alignment`, { method: 'POST', body: JSON.stringify(body), ...options });
export const saveMusicVideoProductionDraft = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review`, { method: 'PUT', body: JSON.stringify(body), ...options });
export const prepareMusicVideoProductionReview = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/prepare`, { method: 'POST', body: JSON.stringify(body), ...options });
export const approveMusicVideoProductionReview = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/approve`, { method: 'POST', body: JSON.stringify(body), ...options });
export const renderMusicVideoProductionProof = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/proof`, { method: 'POST', body: JSON.stringify(body), ...options });
export const importMusicVideoProductionPlanning = (id, source, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/import`, { method: 'POST', body: JSON.stringify({ source }), ...options });
export const bindMusicVideoProductionShot = (id, shotId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/shots/${encodeURIComponent(shotId)}/bind`, { method: 'POST', ...options });

export const addMusicVideoProductionFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/feedback`, { method: 'POST', body: JSON.stringify(body), ...options });
// Write one changed input of a stale approval back to its approved value (#10241). `stage` is art | storyboard | proof | castAndSets.
export const revertMusicVideoProductionInput = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/revert`, { method: 'POST', body: JSON.stringify(body), ...options });
export const reviseMusicVideoProductionFromFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/revise`, { method: 'POST', body: JSON.stringify(body), ...options });
export const syncMusicVideoLyricAnchors = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/lyric-anchors`, { method: 'POST', body: JSON.stringify(body), ...options });
// Remove the storyboard rows left from deleted shots.
export const removeMusicVideoStaleStoryboardRows = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/stale-rows`, { method: 'DELETE', ...options });
export const resolveMusicVideoProductionFeedback = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/feedback/resolve`, { method: 'POST', body: JSON.stringify(body), ...options });
// Drafting is free; generation and candidate selection are separate explicit actions.
export const saveMusicVideoSongRevision = (id, fields, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision`, { method: 'POST', body: JSON.stringify(fields), ...options });
export const actOnMusicVideoSongRevision = (id, action, data, options = {}) => {
  const config = { method: 'POST', body: JSON.stringify(data), ...options };
  if (action === 'generate') return request(`/music-video/${encodeURIComponent(id)}/song-revision/generate`, config);
  if (action === 'cancel') return request(`/music-video/${encodeURIComponent(id)}/song-revision/cancel`, config);
  if (action === 'select') return request(`/music-video/${encodeURIComponent(id)}/song-revision/select`, config);
  return Promise.reject(new Error('Unknown song revision action'));
};

// Revise the song from a library track (an imported Suno link): forks a new version on it and starts its re-time job.
export const reviseMusicVideoSongFromTrack = (id, trackId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/track`, { method: 'POST', body: JSON.stringify({ trackId }), ...options });
// Act on the shots a song revision flagged: `replan` (LLM), `remove` (cut shots) or `dismiss`.
export const actOnMusicVideoSongRevisionScenes = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/song-revision/scenes`, { method: 'POST', body: JSON.stringify(body), ...options });

export const importMusicVideoDocumentShots = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/production-review/document-shots`, { method: 'POST', body: JSON.stringify(body), ...options });

// Source-bound private sharing export; the server rejects stale download URLs.
export const getMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, options);
export const prepareMusicVideoSharingCopy = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/sharing-copy`, { method: 'POST', ...options });
export const musicVideoSharingCopyDownloadUrl = (id) => `/api/music-video/${encodeURIComponent(id)}/sharing-copy/download`;
