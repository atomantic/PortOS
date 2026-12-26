/** Start, inspect and cancel collection-wide missing prompt analysis. */

import { request } from './apiCore.js';

export const getCollectionPromptAnalysis = (id, options = {}) =>
  request(`/media/collections/${encodeURIComponent(id)}/prompt-analysis`, options);

export const startCollectionPromptAnalysis = (id, selection, options = {}) =>
  request(`/media/collections/${encodeURIComponent(id)}/prompt-analysis`, {
    ...options, method: 'POST', body: JSON.stringify(selection),
  });

export const cancelCollectionPromptAnalysis = (id, options = {}) =>
  request(`/media/collections/${encodeURIComponent(id)}/prompt-analysis/cancel`, { ...options, method: 'POST' });
