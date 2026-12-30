/** Fit music to cut on the Video Timeline: the plan, which writes nothing, and the apply that writes one library file. */

import { request } from './apiCore.js';

export const planMusicFit = (projectId, body, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(projectId)}/music-fit/plan`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const applyMusicFit = (projectId, body, options = {}) => request(`/video-timeline/projects/${encodeURIComponent(projectId)}/music-fit/apply`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
