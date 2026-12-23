/**
 * Memory CRUD.
 */

import { request } from './apiCore.js';

// Memory
export const getMemories = (options = {}, requestOptions = {}) => {
  const params = new URLSearchParams();
  if (options.types) params.set('types', options.types.join(','));
  if (options.categories) params.set('categories', options.categories.join(','));
  if (options.tags) params.set('tags', options.tags.join(','));
  if (options.status) params.set('status', options.status);
  if (options.appId) params.set('appId', options.appId);
  if (options.sourceAgentId) params.set('sourceAgentId', options.sourceAgentId);
  if (options.limit) params.set('limit', options.limit);
  if (options.offset) params.set('offset', options.offset);
  if (options.sortBy) params.set('sortBy', options.sortBy);
  if (options.sortOrder) params.set('sortOrder', options.sortOrder);
  return request(`/memory?${params}`, requestOptions);
};
export const getMemory = (id, options) => request(`/memory/${encodeURIComponent(id)}`, options);
export const getMemoryVersion = (id, version, options) => request(`/memory/${encodeURIComponent(id)}?${new URLSearchParams({ version })}`, options);
export const getMemoryVersions = (id, offset = 0, options) => request(`/memory/${encodeURIComponent(id)}/versions?${new URLSearchParams({ limit: 20, offset })}`, options);
export const getMemoryRuns = (id, options) => request(`/memory/${encodeURIComponent(id)}/runs`, options);
export const updateMemory = (id, data, options = {}) => request(`/memory/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteMemory = (id, hard = false, options = {}) => request(`/memory/${encodeURIComponent(id)}?${new URLSearchParams({ hard })}`, { method: 'DELETE', ...options });
export const searchMemories = (query, options = {}, requestOptions = {}) => request('/memory/search', {
  method: 'POST',
  body: JSON.stringify({ query, ...options }),
  ...requestOptions
});
export const getMemoryGraph = (options = {}, requestOptions = {}) => {
  const { limit, types, categories, ...rest } = options;
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', String(limit));
  if (Array.isArray(types) && types.length > 0) params.set('types', types.join(','));
  if (Array.isArray(categories) && categories.length > 0) params.set('categories', categories.join(','));
  const qs = params.toString();
  return request(qs ? `/memory/graph?${qs}` : '/memory/graph', { ...rest, ...requestOptions });
};
export const getMemoryStats = (options) => request('/memory/stats', options);
export const getEmbeddingStatus = (options) => request('/memory/embeddings/status', options);
// The resolved embedding backend (settings.embeddings, else the legacy CoS
// pair) without probing it — safe for read-only summaries.
export const getEmbeddingConfig = (options = {}) => request('/memory/embeddings/config', options);
export const getMemoryBackendStatus = (options) => request('/memory/backend/status', { silent: true, ...options });
export const approveMemory = (id, options = {}) => request(`/memory/${encodeURIComponent(id)}/approve`, { method: 'POST', ...options });
export const rejectMemory = (id, options = {}) => request(`/memory/${encodeURIComponent(id)}/reject`, { method: 'POST', ...options });
