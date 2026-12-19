// Reads and updates the active provider and its default model selection.

import { request } from './apiCore.js';
import { invalidateAfter } from './apiProviderListCache.js';

export const getActiveProvider = (options) => request('/providers/active', options);
export const setActiveProvider = (id, options = {}) => request('/providers/active', {
  method: 'PUT',
  body: JSON.stringify({ id }),
  ...options,
}).then(invalidateAfter);
export const updateProvider = (id, data, options = {}) => request(`/providers/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options,
}).then(invalidateAfter);
