/** Client requests for DAW sessions, track imports, and bounce jobs. */
import { rawFetch, request, throwApiError } from './apiCore.js';

export const listDawSessions = (options) => request('/daw/sessions', options);
export const getDawSession = (id, options) => request(`/daw/sessions/${encodeURIComponent(id)}`, options);
export const createDawSession = (body, options) => request('/daw/sessions', {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const patchDawSession = (id, body, options) => request(`/daw/sessions/${encodeURIComponent(id)}`, {
  ...options, method: 'PATCH', body: JSON.stringify(body),
});
export const deleteDawSession = (id, options) => request(`/daw/sessions/${encodeURIComponent(id)}`, {
  ...options, method: 'DELETE',
});
export const importDawTrack = (id, body, options) => request(`/daw/sessions/${encodeURIComponent(id)}/import-track`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const bounceDawSession = (id, body, options) => request(`/daw/sessions/${encodeURIComponent(id)}/bounce`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const dawBounceEventsUrl = (jobId) => `/api/daw/bounces/${encodeURIComponent(jobId)}/events`;
export const cancelDawBounce = (jobId, options) => request(`/daw/bounces/${encodeURIComponent(jobId)}/cancel`, {
  ...options, method: 'POST',
});
/** WAV bytes of one Synth lane, rendered by the same restricted renderer a bounce uses. */
export async function renderDawSynth(source, { signal } = {}) {
  const response = await rawFetch('/daw/synth-render', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source }), signal,
  });
  if (!response.ok) await throwApiError(response);
  return response.arrayBuffer();
}
