// Reads Stitch browser automation health and saves or runs one exact managed-app loop.
import { request } from './apiCore.js';

const LOOP_PATH = (appId, loopId) => `/stitch-browser/apps/${encodeURIComponent(appId)}/loops/${encodeURIComponent(loopId)}`;

function requireState(state) {
  if (typeof state?.featureEnabled !== 'boolean' || typeof state.browser?.connected !== 'boolean'
    || !Array.isArray(state.entries) || !Array.isArray(state.running)
    || state.evaluationApps !== undefined && (!Array.isArray(state.evaluationApps)
      || state.evaluationApps.some(app => typeof app?.appId !== 'string' || !['direct', 'evaluate'].includes(app.mode)
        || typeof app.dryRun !== 'boolean' || !Array.isArray(app.bindings)))) {
    throw new Error('Stitch returned an incomplete status. Refresh and try again.');
  }
  return state;
}

export const getStitchBrowser = (options = {}) => request('/stitch-browser', options).then(requireState);
export const saveStitchBrowserLoop = (appId, loopId, body, options = {}) => request(LOOP_PATH(appId, loopId), {
  ...options, method: 'PUT', body: JSON.stringify(body),
}).then(requireState);
export const deleteStitchBrowserLoop = (appId, loopId, options = {}) => request(LOOP_PATH(appId, loopId), {
  ...options, method: 'DELETE',
}).then(requireState);
export const runStitchBrowserLoop = (appId, loopId, dryRun = true, options = {}) => request(`${LOOP_PATH(appId, loopId)}/run`, {
  ...options, method: 'POST', body: JSON.stringify({ dryRun: dryRun !== false }),
}).then(requireState);

const discover = (path, options, allowPartial = false) => request(path, {
  ...options, method: 'POST', body: '{}',
}).then(result => {
  if (!Array.isArray(result?.workspaces) || result.workspaces.some(workspace => !Array.isArray(workspace.loops) && !(allowPartial && workspace.loops === null && typeof workspace.error === 'string'))) {
    throw new Error('Stitch returned incomplete loop discovery. Try again.');
  }
  if (!allowPartial) return result.workspaces;
  const unavailableApps = result.unavailableApps === undefined ? [] : result.unavailableApps;
  if (!Array.isArray(unavailableApps) || unavailableApps.some(app => typeof app?.appId !== 'string' || typeof app?.appName !== 'string')) {
    throw new Error('Stitch returned incomplete app discovery. Try again.');
  }
  return { workspaces: result.workspaces, unavailableApps };
});

export const discoverStitchBrowserLoops = (appId, options = {}) => discover(`/stitch-browser/apps/${encodeURIComponent(appId)}/discover`, options);
export const discoverStitchBrowserRoster = (options = {}) => discover('/stitch-browser/discover', options, true);

export const findStitchBrowserWorkspaceUrl = (appId, workspaceId, options = {}) => request(`/stitch-browser/apps/${encodeURIComponent(appId)}/workspaces/${encodeURIComponent(workspaceId)}/find-url`, {
  ...options, method: 'POST', body: '{}',
});

export const switchStitchBrowserNativeMode = (appId, loopId, body, options = {}) => request(`${LOOP_PATH(appId, loopId)}/native-suggestions`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});

export const saveStitchEvaluationMode = (appId, body, options = {}) => request(`/stitch-browser/apps/${encodeURIComponent(appId)}/evaluation`, {
  ...options, method: 'PUT', body: JSON.stringify(body),
}).then(requireState);
