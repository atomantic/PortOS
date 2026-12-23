/**
 * Creative sketches: the small images, clips, tunes and texts PortOS made, and what the user said about them.
 */

import { request, queryString } from './apiCore.js';

const sketchPath = (id, suffix = '') => `/creative-sketches/${encodeURIComponent(id)}${suffix}`;

// `filters`: source, sourceId, runId, kind, unrated, limit (at most 100) and before (the last id seen).
export const listSketches = (filters = {}, options = {}) => request(`/creative-sketches${queryString(filters)}`, options);

// The full row, with the exact prompt that was sent.
export const getSketch = (id, options = {}) => request(sketchPath(id), options);

// `{ rating: 'good' | 'bad' | null, note }`; an omitted field keeps its value.
export const rateSketch = (id, body, options = {}) => request(sketchPath(id, '/rating'), {
  method: 'POST', body: JSON.stringify(body), ...options,
});
