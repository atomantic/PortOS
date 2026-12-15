/** Music Video story development, research and pre-production endpoints. */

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
export const applyMusicVideoStory = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/apply`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const applyMusicVideoStoryBeats = (id, body, options = {}) => request(`/music-video/${encodeURIComponent(id)}/story/beats`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
