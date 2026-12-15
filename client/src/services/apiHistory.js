/**
 * Historical logs / runs.
 */

import { queryString, request } from './apiCore.js';

// History
export const getHistory = ({ limit, offset, action, success, ...options } = {}) => {
  const params = new URLSearchParams();
  if (limit) params.set('limit', limit);
  if (offset) params.set('offset', offset);
  if (action) params.set('action', action);
  if (success !== undefined) params.set('success', success);
  return request(`/history?${params}`, options);
};
export const getHistoryStats = (options) => request('/history/stats', options);
export const getHistoryActions = (options = {}) => request('/history/actions', options);
export const clearHistory = (olderThanDays) => request(
  olderThanDays ? `/history?${new URLSearchParams({ olderThanDays })}` : '/history',
  { method: 'DELETE' }
);
export const deleteHistoryEntry = (id) => request(`/history/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const getUserActions = (params, options) => request(`/user-actions${queryString(params)}`, options);
