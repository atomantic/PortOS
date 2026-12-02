/** Private continuity ledger reads, entity authoring and per-shot binding mutations. */

import { request } from './apiCore.js';

const scopePath = ({ kind, id }) => `/continuity/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`;
const entityPath = (scope, entityId) => `${scopePath(scope)}/entities${entityId ? `/${encodeURIComponent(entityId)}` : ''}`;
const bindingPath = (scope, shotId, entityId) =>
  `${scopePath(scope)}/shots/${encodeURIComponent(shotId)}/bindings/${encodeURIComponent(entityId)}`;

export const getContinuityLedger = (scope, options = {}) => request(scopePath(scope), options);
export const saveContinuityEntity = (scope, entityId, input, options = {}) => request(entityPath(scope, entityId), {
  method: entityId ? 'PUT' : 'POST', body: JSON.stringify(input), ...options,
});
export const deleteContinuityEntity = (scope, entityId, options = {}) => request(entityPath(scope, entityId), {
  method: 'DELETE', ...options,
});
export const saveContinuityBinding = (scope, shotId, entityId, input, options = {}) => request(bindingPath(scope, shotId, entityId), {
  method: 'PUT', body: JSON.stringify(input), ...options,
});
export const removeContinuityBinding = (scope, shotId, entityId, options = {}) => request(bindingPath(scope, shotId, entityId), {
  method: 'DELETE', ...options,
});

const shotPath = (scope, shotId) => `${scopePath(scope)}/shots/${encodeURIComponent(shotId)}`;
export const getContinuityShot = (scope, shotId, options = {}) => request(shotPath(scope, shotId), options);
export const saveContinuitySettings = (scope, shotId, settings, options = {}) => request(`${shotPath(scope, shotId)}/settings`, {
  method: 'PUT', body: JSON.stringify({ settings }), ...options,
});
export const getContinuityReport = (assetId, options = {}) => request(`/continuity/assets/${encodeURIComponent(assetId)}`, options);
export const annotateContinuityFrame = (jobId, filename, options = {}) =>
  request(`/continuity/reports/${encodeURIComponent(jobId)}/frames/${encodeURIComponent(filename)}/annotate`, { method: 'POST', ...options });
