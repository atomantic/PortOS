/**
 * X account diagnostics, public post metrics, review-gated drafts, manual browser handoffs, and the saved-post (likes and bookmarks) watch.
 */

import { queryString, request } from './apiCore.js';

export const getXAccounts = (options = {}) => request('/x/accounts', options);
export const createXAccount = (data, options = {}) => request('/x/accounts', { method: 'POST', body: JSON.stringify(data), ...options });
export const updateXAccount = (id, data, options = {}) => request(`/x/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data), ...options });
export const deleteXAccount = (id, options = {}) => request(`/x/accounts/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const syncXAccount = (id, options = {}) => request(`/x/accounts/${encodeURIComponent(id)}/sync`, { method: 'POST', ...options });
export const openXAccountDestination = (id, kind, options = {}) => request(`/x/accounts/${encodeURIComponent(id)}/open`, { method: 'POST', body: JSON.stringify({ kind }), ...options });
export const getXPosts = (accountId, options = {}) => request(`/x/accounts/${encodeURIComponent(accountId)}/posts`, options);
export const getXGrowth = (accountId, options = {}) => request(`/x/accounts/${encodeURIComponent(accountId)}/growth`, options);
export const addXObservation = (accountId, data, options = {}) => request(`/x/accounts/${encodeURIComponent(accountId)}/growth/observations`, { method: 'POST', body: JSON.stringify(data), ...options });
export const getXDrafts = (accountId, options = {}) => request(`/x/accounts/${encodeURIComponent(accountId)}/drafts`, options);
export const createXDraft = (data, options = {}) => request('/x/drafts', { method: 'POST', body: JSON.stringify(data), ...options });
export const updateXDraft = (id, data, options = {}) => request(`/x/drafts/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data), ...options });
export const linkXDraft = (id, publishedRemoteId, options = {}) => request(`/x/drafts/${encodeURIComponent(id)}/link`, { method: 'PATCH', body: JSON.stringify({ publishedRemoteId }), ...options });
export const deleteXDraft = (id, options = {}) => request(`/x/drafts/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const reviewXDraft = (id, data, options = {}) => request(`/x/drafts/${encodeURIComponent(id)}/review`, { method: 'POST', body: JSON.stringify(data), ...options });
export const openXDraft = (id, options = {}) => request(`/x/drafts/${encodeURIComponent(id)}/open`, { method: 'POST', ...options });

const savedPath = (accountId) => `/x/accounts/${encodeURIComponent(accountId)}/saved`;
export const getXSaved = (accountId, { state, before, q, media, source, reference, ageBand, minRatio } = {}, options = {}) => request(`${savedPath(accountId)}${queryString({ state, before, q, media, source, reference, ageBand, minRatio })}`, options);
export const updateXSavedWatch = (accountId, data, options = {}) => request(`${savedPath(accountId)}/watch`, { method: 'PUT', body: JSON.stringify(data), ...options });
export const checkXSaved = (accountId, options = {}) => request(`${savedPath(accountId)}/check`, { method: 'POST', ...options });
export const addXSaved = (accountId, url, options = {}) => request(savedPath(accountId), { method: 'POST', body: JSON.stringify({ url }), ...options });
export const updateXSavedPost = (accountId, remoteId, data, options = {}) => request(`${savedPath(accountId)}/${encodeURIComponent(remoteId)}`, { method: 'PATCH', body: JSON.stringify(data), ...options });
export const refreshXSavedPost = (accountId, remoteId, options = {}) => request(`${savedPath(accountId)}/${encodeURIComponent(remoteId)}/refresh`, { method: 'POST', ...options });
export const runXSavedAction = (accountId, remoteId, data, options = {}) => request(`${savedPath(accountId)}/${encodeURIComponent(remoteId)}/actions`, { method: 'POST', body: JSON.stringify(data), ...options });
