/** Music Video story, research and cameo endpoints. */

import { request } from './apiCore.js';

export const getMusicVideoStoryContext = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/context`, options);
export const saveMusicVideoStorySummary = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/summary`, {
  method: 'PUT', body: JSON.stringify(body), ...options,
});
export const proposeMusicVideoStory = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Ask AI about a batch of shots, in either direction. Body: { providerId, model?, effort?, executionOptions?, direction, sceneIds, instruction?, preview? }. Nothing is saved.
export const proposeMusicVideoShotSheet = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/shot-sheet/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// A previz edit proposal (world, timeline, vehicles, cuts, colors, camera styles); nothing is saved.
export const proposeMusicVideoPrevizEdit = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/previz/propose`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Draft the Cast guide, Environment guide and Visual language from the story summary.
// Body: { providerId, model?, effort?, executionOptions?, instruction?, preview? }. Nothing is saved.
export const proposeMusicVideoArtGuides = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/art-guides`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Research and seed (#14822): 202 { status: 'running' }; the result arrives as `music-video:research-seed`.
export const startMusicVideoSceneResearch = (id, sceneId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/scenes/${encodeURIComponent(sceneId)}/research-seed`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const startMusicVideoCameoResearch = (id, cameoId, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/cameos/${encodeURIComponent(cameoId)}/research-seed`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Active research runs `{ runs: [{ runId, sceneId?, cameoId?, status }] }`, for reattaching after a reload.
export const getMusicVideoResearchRuns = (id, options = {}) => request(`/music-video/${encodeURIComponent(id)}/research`, options);
// 202 when requested; `runId` is required (409) when several runs are active.
export const cancelMusicVideoResearch = (id, runId, options = {}) => request(`/music-video/${encodeURIComponent(id)}/research/cancel`, {
  method: 'POST', body: JSON.stringify(runId ? { runId } : {}), ...options,
});
export const applyMusicVideoStory = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/apply`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const applyMusicVideoStoryBeats = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/beats`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});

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
