/**
 * Creative sketches: the small images, clips, tunes and texts PortOS made, and what the user said about them.
 */

import { request, queryString } from './apiCore.js';

const sketchPath = (id, suffix = '') => `/creative-sketches/${encodeURIComponent(id)}${suffix}`;

// `filters`: source, sourceId, runId, kind, status (one or several, `ready,kept`), unrated, limit (at most 100) and
// before (the last id seen).
export const listSketches = (filters = {}, options = {}) => request(`/creative-sketches${queryString(filters)}`, options);

// Delete a finished commission sketch, keeping its rating and leaving shared media untouched.
export const deleteSketch = (id, options = {}) => request(sketchPath(id), { method: 'DELETE', ...options });

// The full row, with the exact prompt that was sent.
export const getSketch = (id, options = {}) => request(sketchPath(id), options);

// `{ rating: 'good' | 'bad' | null, note, tags }`; an omitted field keeps its value.
export const rateSketch = (id, body, options = {}) => request(sketchPath(id, '/rating'), {
  method: 'POST', body: JSON.stringify(body), ...options,
});

// `{ action: 'keep' | 'park' | 'restore' }`, `{ action: 'retry' }` to try a commission's failed picture, clip or tune
// again, or `{ action: 'revise', feedback }` for a new version of an idea draft.
export const decideSketch = (id, body, options = {}) => request(sketchPath(id, '/decision'), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
