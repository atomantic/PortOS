/**
 * API reads and actions used by the always-mounted application shell.
 */

import { request, singleFlightRead } from './apiCore.js';

export const getShellBootstrap = (options) => request('/shell/bootstrap', options);

// Its own route, not a field on health/details — peers scrape that payload and
// persist it verbatim, and the build stamp must stay machine-local (#4694).
export const getSystemBuild = (options) => request('/system/build', options);

// Bounded activity snapshot (no GPU shell-out). Shared by the update banner
// and the live-activity widget; refreshed from `system:activity`, not a poll.
export const getSystemActivity = (options) => request('/system/activity', options);

export const getCapabilities = (options) => singleFlightRead('/capabilities', () => request('/capabilities', options), options);

// Update
export const getUpdateStatus = (options) => request('/update/status', options);

export const ignoreUpdateVersion = (version) => request('/update/ignore', {
  method: 'POST',
  body: JSON.stringify({ version })
});

// Settings
export const getSettings = (options) => singleFlightRead('/settings', () => request('/settings', options), options);

export const getInstanceFeatures = (options) => request('/settings/features', options);

// `enabled` accepts `null` — the tri-state override going back to "inherit" for
// a grouped feature (see instanceFeatureUpdateSchema on the server).
export const updateInstanceFeature = (featureId, enabled, options = {}) => request(`/settings/features/${encodeURIComponent(featureId)}`, {
  method: 'PUT',
  body: JSON.stringify({ enabled }),
  ...options,
});

export const updateSettings = (data, options) => request('/settings', {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});

// Notifications
export const getNotifications = ({ type, unreadOnly, limit, includeCount, coalesce, ...options } = {}) => {
  const params = new URLSearchParams();
  if (type) params.set('type', type);
  if (unreadOnly) params.set('unreadOnly', 'true');
  if (limit) params.set('limit', limit);
  if (includeCount) params.set('includeCount', 'true');
  const read = () => request(`/notifications?${params}`, options);
  return coalesce ? singleFlightRead(`/notifications?${params}`, read, options) : read();
};

export const getNotificationCount = (options) => request('/notifications/count', options);

export const getNotificationSnapshot = async ({ limit, coalesce = false, ...options }) => {
  const result = await getNotifications({ limit, includeCount: true, coalesce, ...options });
  // Older servers ignore includeCount and return the original list.
  if (Array.isArray(result)) return { notifications: result, ...await getNotificationCount(options) };
  if (!Array.isArray(result?.notifications) || !Number.isInteger(result.count)) {
    throw new Error('Invalid notification snapshot');
  }
  return result;
};

export const markNotificationRead = (id) => request(`/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });

export const markAllNotificationsRead = () => request('/notifications/read-all', { method: 'POST' });

export const deleteNotification = (id) => request(`/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const clearNotifications = () => request('/notifications', { method: 'DELETE' });

export const getSelfInstance = (options) => request('/instances/self', options);

export const getMaintenanceStatus = (options) => request('/system/maintenance', options);

// `lines` caps the transcript TAIL the server hydrates (server default: 1000
// lines / 512 KB). Pass it when the record is wanted for its metadata rather
// than its log.
export const getCosAgent = (id, { lines, ...options } = {}) =>
  request(`/cos/agents/${encodeURIComponent(id)}${lines ? `?${new URLSearchParams({ lines })}` : ''}`, options);

export const submitCosAgentFeedback = (id, feedback, options = {}) => request(`/cos/agents/${encodeURIComponent(id)}/feedback`, {
  method: 'POST',
  body: JSON.stringify(feedback),
  ...options
});

export const getGettingStarted = (dashboard, options) => request(`/capabilities/getting-started${dashboard ? '?dashboard=1' : ''}`, options);
export const presentGettingStarted = (body, options) => request('/settings/onboarding/present', {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const decideSetupRecipe = (id, decision, options) => request(`/settings/onboarding/${encodeURIComponent(id)}`, {
  method: 'PATCH', body: JSON.stringify({ decision }), ...options,
});

export const acknowledgeGettingStarted = (presentationId, options) => request('/settings/onboarding/presented', {
  method: 'POST', body: JSON.stringify({ presentationId }), ...options,
});

export const recordRecoveryCoverage = (kind, options) => request('/settings/onboarding/recovery-coverage', {
  method: 'PUT', body: JSON.stringify({ kind }), ...options,
});

// Resolved feature tiers, pin updates and focused-visit reporting.
export const postFeatureVisit = (path, options) =>
  request('/feature-priorities/visit', { method: 'POST', body: JSON.stringify({ path }), ...options, silent: true, hostControlOptional: true });

// The resolved tier per feature area. Callers own the load-failure UI, so they pass `{ silent: true }`.
export const getFeaturePriorities = (options) => request('/feature-priorities', options);

// `tier: null` clears the pin. The response is only `{ areaId, tier }`; a cleared pin's effective tier comes from a fresh `getFeaturePriorities`.
export const setFeaturePriorityPin = (areaId, tier, options) =>
  request(`/feature-priorities/${encodeURIComponent(areaId)}`, { method: 'PUT', body: JSON.stringify({ tier }), ...options });

// Command palette manifest and action dispatch.
export const getPaletteManifest = ({ actionsOnly, ...options } = {}) =>
  request(actionsOnly ? '/palette/manifest?actionsOnly=1' : '/palette/manifest', options);

export const runPaletteAction = (id, args = {}, options = {}) =>
  request(`/palette/action/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify({ args }),
    ...options,
  });
