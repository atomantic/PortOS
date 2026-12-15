/** Music Video publishing, making-of posts and festival delivery endpoints. */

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
