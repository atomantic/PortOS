// Reads Stitch browser automation health and saves or runs one exact managed-app loop.
import { request } from './apiCore.js';

const LOOP_PATH = (appId, loopId) => `/stitch-browser/apps/${encodeURIComponent(appId)}/loops/${encodeURIComponent(loopId)}`;

function requireState(state) {
  if (typeof state?.featureEnabled !== 'boolean' || typeof state.browser?.connected !== 'boolean'
    || !Array.isArray(state.entries) || !Array.isArray(state.running)) {
    throw new Error('Stitch returned an incomplete status. Refresh and try again.');
  }
  return state;
}

export const getStitchBrowser = (options = {}) => request('/stitch-browser', options).then(requireState);
export const saveStitchBrowserLoop = (appId, loopId, body, options = {}) => request(LOOP_PATH(appId, loopId), {
  ...options, method: 'PUT', body: JSON.stringify(body),
}).then(requireState);
export const runStitchBrowserLoop = (appId, loopId, dryRun = true, options = {}) => request(`${LOOP_PATH(appId, loopId)}/run`, {
  ...options, method: 'POST', body: JSON.stringify({ dryRun: dryRun !== false }),
}).then(requireState);

export const discoverStitchBrowserLoops = (appId, options = {}) => request(`/stitch-browser/apps/${encodeURIComponent(appId)}/discover`, {
  ...options, method: 'POST', body: '{}',
}).then(result => {
  if (!Array.isArray(result?.workspaces) || result.workspaces.some(workspace => !Array.isArray(workspace.loops))) {
    throw new Error('Stitch returned incomplete loop discovery. Try again.');
  }
  return result.workspaces;
});
