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

// Concepts (#25638) are catalog items: each call answers with the project state.
const conceptPath = (id, catalogId) => `/world-builder/projects/${encodeURIComponent(id)}/concepts${catalogId ? `/${encodeURIComponent(catalogId)}` : ''}`;

export const addWorldConcept = (id, catalogId, options) => request(conceptPath(id), { ...json('POST', { catalogId }), ...options });

export const updateWorldConcept = (id, catalogId, patch, options) => request(conceptPath(id, catalogId), { ...json('PATCH', patch), ...options });

export const removeWorldConcept = (id, catalogId, options) => request(conceptPath(id, catalogId), { method: 'DELETE', ...options });
