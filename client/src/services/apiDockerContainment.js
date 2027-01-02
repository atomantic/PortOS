/**
 * Docker containment (#12844).
 *
 * `getDockerContainmentStatus()` (`GET /docker-containment/status`): engine verdict (Docker Desktop vs
 * native Engine, context, version) and which pinned Node images are pulled — no Docker call while the
 * feature is off. `pullDockerContainmentImage(major)` (`POST /docker-containment/pull`): the explicit
 * operator pull. `getAppSandboxStatus(appId)` (`GET /docker-containment/apps/:id`) and
 * `prepareAppSandbox(appId)` (`POST …/prepare`): one app's sandbox setting and getting Docker ready for it.
 */

import { request } from './apiCore.js';

// Docker containment (#12844): the engine verdict and pinned-image presence for
// Settings > Features. The server answers without any Docker call while the
// feature is off.
export const getDockerContainmentStatus = (options) => request('/docker-containment/status', options);

// Pull one pinned Node image ahead of a run that would need it.
export const pullDockerContainmentImage = (major, options) =>
  request('/docker-containment/pull', { method: 'POST', body: JSON.stringify({ major }), ...options });

// An app's sandbox setting, what Docker still needs here, and the repository's owner when it is someone else.
export const getAppSandboxStatus = (appId, options) =>
  request(`/docker-containment/apps/${encodeURIComponent(appId)}`, options);

// Turn containment on for the app, install or start Docker and pull the image it needs. Answers with the new status.
export const prepareAppSandbox = (appId, options) =>
  request(`/docker-containment/apps/${encodeURIComponent(appId)}/prepare`, { method: 'POST', ...options });
