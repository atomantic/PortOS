/** Music Video private sharing, render cache cleanup and festival exports. */

import { createBlenderFilmApi } from './apiBlenderFilm.js';
import { request } from './apiCore.js';

export const getMusicVideoRenderCleanup = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/render-cleanup`, options);
export const cleanupMusicVideoRenders = (id, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/render-cleanup`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

export const getMusicVideoFestivalPacket = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet`, options);
export const previewMusicVideoFestivalPacket = (id, packet, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet/preview`, { ...options, method: 'POST', body: JSON.stringify(packet) });

export const saveMusicVideoFestivalPacket = (id, packet, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-packet`, { ...options, method: 'PUT', body: JSON.stringify(packet) });

export const inspectMusicVideoDcp = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/readiness`, { method: 'POST', ...options });
export const buildMusicVideoDcp = (id, input, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/build`, { method: 'POST', body: JSON.stringify(input), ...options });
export const musicVideoDcpEventsUrl = jobId => `/api/music-video/dcp/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoDcp = (jobId, options = {}) => request(`/music-video/dcp/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });
export const getMusicVideoDcpLocation = (id, artifactId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/dcp/${encodeURIComponent(artifactId)}/location`, options);
export const musicVideoDcpReportUrl = (id, artifactId) => `/api/music-video/${encodeURIComponent(id)}/dcp/${encodeURIComponent(artifactId)}/report`;

const otioPath = (id) => `/music-video/${encodeURIComponent(id)}/otio`;
const otioJobPath = (id, jobId) => `${otioPath(id)}/${encodeURIComponent(jobId)}`;
export const getMusicVideoOtioPreflight = (id, options = {}) => request(`${otioPath(id)}/preflight`, options);
export const exportMusicVideoOtio = (id, inspection, options = {}) => request(`${otioPath(id)}/export`, {
  ...options, method: 'POST', body: JSON.stringify({ inspection }),
});
export const cancelMusicVideoOtio = (id, jobId, options = {}) => request(`${otioJobPath(id, jobId)}/cancel`, { ...options, method: 'POST' });
export const musicVideoOtioEventsUrl = (id, jobId) => `/api${otioJobPath(id, jobId)}/events`;
export const musicVideoOtioDownloadUrl = (id, jobId) => `/api${otioJobPath(id, jobId)}/download`;

// Cameos (#14821): every call answers `{ cameos, scenes, updatedAt }` (plus the
// cameos a create made), since a still change refills the shots linked to it.
const cameoJson = (method, body, options) => ({ method, ...(body ? { body: JSON.stringify(body) } : {}), ...options });
export const createMusicVideoCameos = (id, cameos, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos`, cameoJson('POST', { cameos }, options));
export const updateMusicVideoCameo = (id, cameoId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}`, cameoJson('PATCH', patch, options));
export const deleteMusicVideoCameo = (id, cameoId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}`, cameoJson('DELETE', null, options));
export const addMusicVideoCameoReferences = (id, cameoId, references, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/references`, cameoJson('POST', { references }, options));
export const removeMusicVideoCameoReference = (id, cameoId, imageId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/references/remove`, cameoJson('POST', { imageId }, options));
export const addMusicVideoCameoVariant = (id, cameoId, variant, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants`, cameoJson('POST', variant, options));
export const updateMusicVideoCameoVariant = (id, cameoId, variantId, patch, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants/${encodeURIComponent(variantId)}`, cameoJson('PATCH', patch, options));
export const deleteMusicVideoCameoVariant = (id, cameoId, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/variants/${encodeURIComponent(variantId)}`, cameoJson('DELETE', null, options));
export const linkMusicVideoCameoShots = (id, cameoId, { sceneIds, variantId = null }, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/shots`, cameoJson('POST', { sceneIds, variantId }, options));
export const setMusicVideoCameoStillFromShot = (id, cameoId, { sceneId, variantId = null }, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/still-from-shot`, cameoJson('POST', { sceneId, variantId }, options));
export const unlinkMusicVideoCameoShots = (id, sceneIds, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/cameo-links/clear`, cameoJson('POST', { sceneIds }, options));

export const musicVideoFilmApi = createBlenderFilmApi(id => `/music-video/${encodeURIComponent(id)}/blender`);
export const { musicVideoBlenderMediaUrl } = musicVideoFilmApi;

export const verifyMusicVideoLyrics = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/lyrics/verify`, { method: 'POST', body: '{}', ...options });
export const musicVideoLyricVerifyEventsUrl = jobId => `/api/music-video/lyrics/verify/${encodeURIComponent(jobId)}/events`;
export const cancelMusicVideoLyricVerify = (jobId, options = {}) => request(`/music-video/lyrics/verify/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', ...options });

export const captureMusicVideoPublishFrame = (id, atSec, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/publish-kit/frame`, { method: 'POST', body: JSON.stringify({ atSec }), ...options });
// #16506: manual adjustments that true up a project's render spend (a project read carries the spend itself).
// An adjustment body is { lane, actualUsd } (what the lane really cost) or { lane, usd } (an amount to add), plus an optional note.
const spendPath = (id) => `/music-video/${encodeURIComponent(id)}/spend`;
export const addMusicVideoSpendAdjustment = (id, body, options = {}) => request(`${spendPath(id)}/adjustments`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const deleteMusicVideoSpendAdjustment = (id, adjustmentId, options = {}) => request(`${spendPath(id)}/adjustments/${encodeURIComponent(adjustmentId)}`, {
  method: 'DELETE', ...options,
});

// ---- Festival variants: per-festival title-card and credits lines, rendered beside the master and published for submission ----
export const getMusicVideoFestivalVariants = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-variants`, options);
export const createMusicVideoFestivalVariant = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/festival-variants`, { ...options, method: 'POST', body: JSON.stringify(body) });
export const updateMusicVideoFestivalVariant = (id, variantId, body, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}`, { ...options, method: 'PATCH', body: JSON.stringify(body) });
export const deleteMusicVideoFestivalVariant = (id, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}`, { ...options, method: 'DELETE' });
// Resolves { jobId }; progress streams on musicVideoRenderEventsUrl(jobId).
export const renderMusicVideoFestivalVariant = (id, variantId, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}/render`, { ...options, method: 'POST' });
export const publishMusicVideoFestivalVariant = (id, variantId, destination, body = {}, options = {}) =>
  request(`/music-video/${encodeURIComponent(id)}/festival-variants/${encodeURIComponent(variantId)}/publish/${encodeURIComponent(destination)}`, { ...options, method: 'POST', body: JSON.stringify(body) });
