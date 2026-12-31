/**
 * Agent run history.
 */

import { request, queryString } from './apiCore.js';

// Runs
export const getRuns = (limit = 50, offset = 0, source = 'all', { status, ...options } = {}) => {
  const query = `limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}&source=${encodeURIComponent(source)}`;
  const statusParam = status && status !== 'all' ? `&status=${encodeURIComponent(status)}` : '';
  return request(`/runs?${query}${statusParam}`, options);
};
export const createRun = (data, options) => request('/runs', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
// These endpoints deliberately return text/plain. A model response can itself
// be valid JSON; forcing the shared request helper's default JSON parser turns
// it into an object that React cannot render inside <pre>.
export const getRunOutput = (id, options) => request(`/runs/${encodeURIComponent(id)}/output`, { ...options, responseType: 'text' });
export const getRunPrompt = (id, options) => request(`/runs/${encodeURIComponent(id)}/prompt`, { ...options, responseType: 'text' });
// The exact prompt a new run would send, including what PortOS adds to it.
export const previewRunPrompt = (data, options) => request('/runs/prompt-preview', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
// The exact prompt a run with `continueFromRunId: id` would send, from the server's builder.
export const previewRunContinuation = (id, data, options) => request(`/runs/${encodeURIComponent(id)}/continuation-preview`, {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const stopRun = (id, options) => request(`/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', ...options });
export const deleteRun = (id) => request(`/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const deleteFailedRuns = () => request('/runs?filter=failed', { method: 'DELETE' });
export const getRun = (id, options) => request(`/runs/${encodeURIComponent(id)}`, options);

// Operator history across actions and agent runs.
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
