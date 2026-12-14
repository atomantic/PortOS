/**
 * "Get Stuff Done" integration.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;

// GSD (Get Stuff Done) Integration
export const getGsdProjects = (options) => request('/cos/gsd/projects', options);
export const getGsdProject = (appId, options = {}) => request(`/cos/gsd/projects/${enc(appId)}`, options);
export const getGsdPhases = (appId, options) => request(`/cos/gsd/projects/${enc(appId)}/phases`, options);
export const createGsdConcernTasks = (appId, data, options = {}) => request(`/cos/gsd/projects/${enc(appId)}/concerns/tasks`, {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const triggerGsdPhaseAction = (appId, phaseId, action) => request(`/cos/gsd/projects/${enc(appId)}/phases/${enc(phaseId)}/action`, {
  method: 'POST',
  body: JSON.stringify({ action })
});
export const getGsdDocument = (appId, docName, options) => request(`/cos/gsd/projects/${enc(appId)}/documents/${enc(docName)}`, options);
export const saveGsdDocument = (appId, docName, content, commitMessage, options = {}) => request(`/cos/gsd/projects/${enc(appId)}/documents/${enc(docName)}`, {
  method: 'PUT',
  body: JSON.stringify({ content, ...(commitMessage && { commitMessage }) }),
  ...options
});
