/**
 * Scheduled loops.
 */

import { request } from './apiCore.js';

// Loops
export const getLoops = (options = {}) => request('/loops', options);
export const getLoopProviders = (options) => request('/loops/providers', options);
export const createLoop = (data) => request('/loops', { method: 'POST', body: JSON.stringify(data) });
export const updateLoop = (id, patch, options = {}) => request(`/loops/${encodeURIComponent(id)}`, {
  ...options, method: 'PATCH', body: JSON.stringify(patch),
});
export const stopLoop = (id) => request(`/loops/${encodeURIComponent(id)}/stop`, { method: 'POST' });
export const resumeLoop = (id) => request(`/loops/${encodeURIComponent(id)}/resume`, { method: 'POST' });
export const triggerLoop = (id) => request(`/loops/${encodeURIComponent(id)}/trigger`, { method: 'POST' });
export const deleteLoop = (id) => request(`/loops/${encodeURIComponent(id)}`, { method: 'DELETE' });
