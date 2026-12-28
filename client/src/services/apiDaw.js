/** Client requests for DAW sessions, track imports, and bounce jobs. */
import { request, uploadBody } from './apiCore.js';

export const listDawProjects = (options = {}) => request('/daw/projects', options);
export const listDawSessions = (options) => request('/daw/sessions', options);
export const importDawBundle = (file, options) => request('/daw/sessions/import-bundle', { ...options, method: 'POST', body: uploadBody(file, file.name) });
export const getDawSession = (id, options) => request(`/daw/sessions/${encodeURIComponent(id)}`, options);
export const openDawTrackProject = (trackId, options = {}) => {
  const { renderId, ...requestOptions } = options;
  return request('/daw/projects/open-track', {
    ...requestOptions, method: 'POST', body: JSON.stringify({ trackId, ...(renderId ? { renderId } : {}) }),
  });
};
export const createDawSession = (body, options) => request('/daw/sessions', {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const patchDawSession = (id, body, options) => request(`/daw/sessions/${encodeURIComponent(id)}`, {
  ...options, method: 'PATCH', body: JSON.stringify(body),
});
export const applyDawEdits = (id, body, options) => request(`/daw/sessions/${encodeURIComponent(id)}/edits`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const trustImportedDawSource = (id, options) => request(`/daw/sessions/${encodeURIComponent(id)}/trust-imported-source`, {
  ...options, method: 'POST', body: JSON.stringify({ acknowledgeLocalExecution: true }),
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
