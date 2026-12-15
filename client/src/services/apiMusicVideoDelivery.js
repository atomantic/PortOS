/** Music Video post preparation, festival delivery and editorial exports. */

import { request } from './apiCore.js';

export const getMusicVideoMakingOfCatalog = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/catalog`, options);
export const previewMusicVideoMakingOf = (selection, options = {}) => request('/music-video/making-of/preview', {
  method: 'POST', body: JSON.stringify(selection), ...options,
});
export const exportMusicVideoMakingOf = (selection, options = {}) => request('/music-video/making-of/export', {
  method: 'POST', body: JSON.stringify(selection), responseType: 'arraybuffer', ...options,
});
export const captureMusicVideoMakingOfItem = (id, item, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items`, {
  method: 'POST', body: JSON.stringify(item), ...options,
});
export const updateMusicVideoMakingOfItem = (id, itemId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items/${encodeURIComponent(itemId)}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const deleteMusicVideoMakingOfItem = (id, itemId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/items/${encodeURIComponent(itemId)}`, {
  method: 'DELETE', ...options,
});
export const createMusicVideoMakingOfPost = (id, post, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts`, {
  method: 'POST', body: JSON.stringify(post), ...options,
});
export const updateMusicVideoMakingOfPost = (id, postId, patch, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});
export const deleteMusicVideoMakingOfPost = (id, postId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}`, {
  method: 'DELETE', ...options,
});
export const getMusicVideoMakingOfXDrafts = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/x-drafts`, options);
export const prepareMusicVideoMakingOfXDraft = (id, postId, body = {}, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/posts/${encodeURIComponent(postId)}/x-draft`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const discardMusicVideoMakingOfXDraft = (id, draftId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/making-of/x-drafts/${encodeURIComponent(draftId)}`, {
  method: 'DELETE', ...options,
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
