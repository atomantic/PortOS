/**
 * API client for World Builder projects: list, create, read, change and delete.
 *
 * `world-project:changed` invalidates a record. A project read also carries this machine's Blender readiness (`tool`),
 * who does each job now (`agents`: `{ providerId, providerName, model, effort, source }` or `{ error }`), and whether the
 * source of its views and maps can run (`mapSource`: `{ id, ready, reason }`).
 */

import { request } from './apiCore.js';

const json = (method, body) => ({ method, body: JSON.stringify(body) });

/** List rows with item counts and up to four picture keys. */
export const listWorldProjects = (options) => request('/world-builder/projects', options);

export const createWorldProject = (input, options) => request('/world-builder/projects', { ...json('POST', input), ...options });

export const getWorldProject = (id, options) => request(`/world-builder/projects/${encodeURIComponent(id)}`, options);

// `patch.style` is `{ universeId, moodBoardId }`; the server copies those sources' style again on every send.
// `patch.agent` is the AI for every job, `{ providerId, model, effort }`, or null for none.
export const updateWorldProject = (id, patch, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}`, { ...json('PATCH', patch), ...options });

export const deleteWorldProject = (id, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

// Concepts (#25638) are catalog items: each call answers with the project state.
const conceptPath = (id, catalogId) => `/world-builder/projects/${encodeURIComponent(id)}/concepts${catalogId ? `/${encodeURIComponent(catalogId)}` : ''}`;

export const addWorldConcept = (id, input, options) => request(conceptPath(id), { ...json('POST', input), ...options });

export const editWorldItem = (id, catalogId, patch, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/concepts/${encodeURIComponent(catalogId)}/details`, { ...json('PATCH', patch), ...options });

export const updateWorldConcept = (id, catalogId, patch, options) => request(conceptPath(id, catalogId), { ...json('PATCH', patch), ...options });

// Use a published Blender model someone already made as the concept's model (#25624).
export const setWorldConceptModel = (id, catalogId, blenderModelId, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/concepts/${encodeURIComponent(catalogId)}/model`, { ...json('PUT', { blenderModelId }), ...options });

// `{ [blenderModelId]: [{ id, name, catalogId }] }`: which worlds use each Blender model, for Create > 3D.
export const getWorldModelUses = (options) => request('/world-builder/model-uses', options);

export const removeWorldConcept = (id, catalogId, options) => request(conceptPath(id, catalogId), { method: 'DELETE', ...options });

// Roles and runs (#25618). `roles` maps a role to `{ providerId, model, effort }`, or null to clear it.
export const setWorldRoles = (id, roles, options) => request(`/world-builder/projects/${encodeURIComponent(id)}/roles`, { ...json('PUT', roles), ...options });

/** The exact prompt and images a run would send, without starting it. */
export const composeWorldRun = (id, input, options) => request(`/world-builder/projects/${encodeURIComponent(id)}/runs/compose`, { ...json('POST', input), ...options });

export const startWorldRun = (id, input, options) => request(`/world-builder/projects/${encodeURIComponent(id)}/runs`, { ...json('POST', input), ...options });

/** Build every concept that has no up-to-date model and is not left out; answers the project plus `buildAll: { started, skipped }`. */
export const buildAllWorldConcepts = (id, input, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/runs/build-all`, { ...json('POST', input), ...options });

export const cancelWorldRun = (id, runId, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/cancel`, { ...json('POST', {}), ...options });

export const followUpWorldRun = (id, runId, input, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/review`, { ...json('POST', input), ...options });

/** Save a concept proposal as a catalog item in the world; a retry resumes the same item. */
export const saveWorldProposal = (id, runId, index, options) =>
  request(`/world-builder/projects/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/proposals/${encodeURIComponent(index)}/save`, { ...json('POST', {}), ...options });

// The world's scene (#25621): a film made from the world starter, its placed assets, anchors and layout checks.
const scenePath = (id) => `/world-builder/projects/${encodeURIComponent(id)}/scene`;

export const getWorldScene = (id, options) => request(scenePath(id), options);

/** Make the scene film; answers the project with `scene.filmId`. */
export const createWorldScene = (id, options) => request(scenePath(id), { ...json('POST', {}), ...options });

/** Copy in models built since; answers the scene. */
export const addNewWorldSceneModels = (id, options) => request(`${scenePath(id)}/models`, { ...json('POST', {}), ...options });

/** Re-copy one asset whose model was published again; answers the scene. */
export const updateWorldSceneModel = (id, slug, options) =>
  request(`${scenePath(id)}/models/${encodeURIComponent(slug)}/update`, { ...json('POST', {}), ...options });

/** Say whether the scene is outdoors; answers the scene. */
export const setWorldSceneOutdoors = (id, outdoors, options) => request(`${scenePath(id)}/room`, { ...json('PATCH', { outdoors }), ...options });

/** Save where everything in the scene stands (a model left out is not placed) onto the world.json `revision` read; answers `{ saved, findings, scene }`. */
export const saveWorldPlacements = (id, placements, revision, options) =>
  request(`${scenePath(id)}/placements`, { ...json('PUT', { placements, ...(revision ? { revision } : {}) }), ...options });

/** Save what happens in the scene, every beat of it, onto the world.json `revision` read; answers `{ saved, findings, scene }`. */
export const saveWorldBeats = (id, beats, revision, options) =>
  request(`${scenePath(id)}/beats`, { ...json('PUT', { beats, ...(revision ? { revision } : {}) }), ...options });

/** Save how the scene is shot and lit (null clears it) onto the world.json `revision` read; answers `{ saved, findings, scene }`. */
export const saveWorldDirection = (id, direction, revision, options) =>
  request(`${scenePath(id)}/direction`, { ...json('PUT', { direction, ...(revision ? { revision } : {}) }), ...options });

// Replaces the scene film's starter files with the current starter, edited ones included → the scene.
export const refreshWorldSceneStarter = (id, options) => request(`${scenePath(id)}/starter`, { ...json('POST', {}), ...options });
