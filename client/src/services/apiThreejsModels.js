/**
 * Procedural Three.js model workspaces: gallery-image generation, refinement, source export, deletion,
 * and the subject-family checklist options.
 */

import { request } from './apiCore.js';

/** List rows only: no `spec`, `runs[]` or source text; `hasSpec` reports whether a spec exists. */
export const listThreejsModelSummaries = (options) => request('/threejs-models?view=summary', options);

export const listThreejsModelFamilies = (options) => request('/threejs-models/families', options);

// { sheet: string|null } — the product sheet of the Casting object owning this gallery image.
export const getThreejsProductSheet = (filename, options) =>
  request(`/threejs-models/product-sheet?filename=${encodeURIComponent(filename)}`, options);

export const getThreejsModel = (id, options) =>
  request(`/threejs-models/${encodeURIComponent(id)}`, options);

export const createThreejsModel = (input, options) =>
  request('/threejs-models', {
    method: 'POST',
    body: JSON.stringify(input),
    ...options,
  });

export const generateThreejsModel = (id, input, options) =>
  request(`/threejs-models/${encodeURIComponent(id)}/generate`, {
    method: 'POST',
    body: JSON.stringify(input),
    ...options,
  });

// Abort the active generation's provider request; an idle model answers 404.
export const cancelThreejsModel = (id, options) =>
  request(`/threejs-models/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
    ...options,
  });

export const deleteThreejsModel = (id, options) =>
  request(`/threejs-models/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...options,
  });

export const getThreejsModelSource = (id, options) =>
  request(`/threejs-models/${encodeURIComponent(id)}/source`, {
    responseType: 'text',
    ...options,
  });

export const threejsModelSourceUrl = (id) =>
  `/api/threejs-models/${encodeURIComponent(id)}/source`;
