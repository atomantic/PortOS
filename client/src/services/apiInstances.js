/**
 * Federated instances, peers, Tailcat forwards/serve/devices, and peer-administration API wrappers.
 */

import { request, singleFlightRead } from './apiCore.js';

// Instances (Federation)
export const getInstances = (options) => request('/instances', options);
// Federated instances a CoS task may be pinned to (#4520): id/name/isSelf only.
export const getAssignableInstances = (options = {}) => {
  const { signal, ...shared } = options;
  return singleFlightRead('/instances/assignable', () => request('/instances/assignable', shared), options, { signalSafe: true });
};
export const updateSelfInstance = (data, options = {}) => request('/instances/self', { method: 'PUT', body: JSON.stringify(data), ...options });
export const addPeer = (data, options = {}) => request('/instances/peers', { method: 'POST', body: JSON.stringify(data), ...options });
export const approvePendingDiscovery = (id, options = {}) => request(`/instances/peers/discoveries/${encodeURIComponent(id)}/approve`, { method: 'POST', ...options });
export const dismissPendingDiscovery = (id, options = {}) => request(`/instances/peers/discoveries/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const addTailcatPeer = (data, options = {}) => request('/instances/peers/tailcat', { method: 'POST', body: JSON.stringify(data), ...options });
// Saved tailcat forwards. Rows never carry the tc address — only its redacted
// form — so a failed forward can be retried without re-pasting the capability.
export const getTailcatForwards = (options) => request('/instances/peers/tailcat/forwards', options);
export const retryTailcatForward = (id, data = {}, options = {}) => request(`/instances/peers/tailcat/forwards/${encodeURIComponent(id)}/retry`, { method: 'POST', body: JSON.stringify(data), ...options });
export const forgetTailcatForward = (id, options = {}) => request(`/instances/peers/tailcat/forwards/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
// Managed tailcat serve on this node (PORTS.TAILCAT_INGRESS). Status may include the full
// tc address so the operator can Copy it — this is our own serve capability.
export const getTailcatServe = (options) => request('/instances/peers/tailcat/serve', options);
export const startTailcatServe = (data, options = {}) => request('/instances/peers/tailcat/serve', { method: 'POST', body: JSON.stringify(data || {}), ...options });
export const retryTailcatServe = (options = {}) => request('/instances/peers/tailcat/serve/retry', { method: 'POST', ...options });
export const stopTailcatServe = (options = {}) => request('/instances/peers/tailcat/serve', { method: 'DELETE', ...options });
export const updatePeer = (id, data, options = {}) => request(`/instances/peers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data), ...options });
export const pairPeerSyncSecret = (id, options) => request(`/instances/peers/${encodeURIComponent(id)}/pair-secret`, { method: 'POST', ...options });
export const removePeer = (id, options = {}) => request(`/instances/peers/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const connectPeer = (id, options = {}) => request(`/instances/peers/${encodeURIComponent(id)}/connect`, { method: 'POST', ...options });
export const reciprocatePeer = (id, options) => request(`/instances/peers/${encodeURIComponent(id)}/reciprocate`, { method: 'POST', ...options });
export const probePeer = (id, options = {}) => request(`/instances/peers/${encodeURIComponent(id)}/probe`, { method: 'POST', ...options });
export const syncPeer = (id, options) => request(`/instances/peers/${encodeURIComponent(id)}/sync`, { method: 'POST', ...options });
export const getPeerFullSyncCoverage = (id, options) => request(`/instances/peers/${encodeURIComponent(id)}/full-sync-coverage`, options);
export const getTailnetInfo = (options) => request('/instances/tailnet-suffix', options);
export const provisionTailnetCert = (options = {}) => request('/instances/provision-cert', { method: 'POST', ...options });

// Planning-only peer administration; never dispatches host operations.
export const getPeerAdminSetup = (peerId, options) => request(`/peer-administration/peers/${encodeURIComponent(peerId)}`, options);
export const savePeerAdminGrant = (data, options) => request('/peer-administration/grants', { ...options, method: 'POST', body: JSON.stringify(data) });
export const previewPeerAdministration = (data, options) => request('/peer-administration/preview', { ...options, method: 'POST', body: JSON.stringify(data) });

export const savePeerExecutionGrant = (data, options) => request('/peer-administration/execution-grants', { ...options, method: 'POST', body: JSON.stringify(data) });
export const previewPeerExecution = (data, options) => request('/peer-administration/execution-preview', { ...options, method: 'POST', body: JSON.stringify(data) });
export const dispatchPeerExecution = (data, options) => request('/peer-administration/execution-dispatch', { ...options, method: 'POST', body: JSON.stringify(data) });
export const getPeerExecutionStatus = (data, options) => request('/peer-administration/execution-status', { ...options, method: 'POST', body: JSON.stringify(data) });
export const getPeerCatalogReviews = (options) => request('/peer-administration/catalog-reviews', options);
export const getPeerCatalogReview = (backend, catalogKey, options) => request(`/peer-administration/catalog-review?${new URLSearchParams({ backend, catalogKey })}`, options);
export const savePeerCatalogReview = (data, options) => request('/peer-administration/catalog-review', { ...options, method: 'PUT', body: JSON.stringify(data) });

export const approveTailcatDevice = (data, options) => request('/instances/peers/tailcat/devices', { ...options, method: 'POST', body: JSON.stringify(data) });
export const revokeTailcatDevice = (id, options) => request(`/instances/peers/tailcat/devices/${encodeURIComponent(id)}`, { ...options, method: 'DELETE' });
export const setTailcatDeviceEnforcement = (enabled, options) => request('/instances/peers/tailcat/devices/enforcement', { ...options, method: 'PATCH', body: JSON.stringify({ enabled }) });
