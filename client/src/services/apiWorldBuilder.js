/**
 * API client for World Builder projects: list, create, read, change and delete.
 *
 * `world-project:changed` invalidates a record; a project read also carries this machine's Blender readiness (`tool`).
 */

import { request } from './apiCore.js';

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** List rows only: name, description and dates. */
export const listWorldProjects = (options) => request('/world-builder/projects', options);

export const createWorldProject = (input, options) => request('/world-builder/projects', { ...json('POST', input), ...options });

export const getWorldProject = (id, options) => request(`/world-builder/projects/${encodeURIComponent(id)}`, options);

// `patch.style` is `{ universeId, moodBoardId }`; the server copies those sources' style again on every send.
export const updateWorldProject = (id, patch, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}`, { ...json('PATCH', patch), ...options });

export const deleteWorldProject = (id, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
