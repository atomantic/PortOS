/**
 * Creative Commissions (Autonomous Creation Engine — standing recurring briefs).
 */

import { request, queryString } from './apiCore.js';

// Client API for the Autonomous Creation Engine (#2657) — standing, recurring
// creative briefs the server fires on a schedule through the Creative Director
// directive pipeline.
//
// `options` lets a caller that owns its own error toast pass `{ silent: true }`
// so request() doesn't also toast — see AGENTS.md "Custom catch ⇒ silent: true".

// `params` accepts `{ view: 'summary' | 'full', limit, offset }` (`limit <= 500` opts into the bounded `{ items, total, limit, offset }` envelope).
export const listCommissions = (options = {}, params) => request(`/creative-commission${queryString(params)}`, options);

export const getCommission = (id, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}`, options);

/** The local model that writes a sketch set without a model of its own: `{ provider, model }`, or `{ reason }` when there is none. */
export const getSketchWriter = (options = {}) => request('/creative-commission/sketch-writer', options);

/** `{ mood }`: the words a taste-aware music run adds for this style source, '' when it has none. */
export const getCommissionMusicMood = ({ universeId, moodBoardId }, options = {}) => {
  const query = new URLSearchParams();
  if (universeId) query.set('universeId', universeId);
  // Absent follows the universe's linked board; '' means no board.
  if (moodBoardId != null) query.set('moodBoardId', moodBoardId);
  return request(`/creative-commission/music-mood?${query}`, options);
};

export const createCommission = (data, options = {}) => request('/creative-commission', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

export const updateCommission = (id, patch, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    ...options,
  });

export const deleteCommission = (id, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...options,
  });

// Remove an unlinked failed/skipped attempt, not a render or Music draft.
export const removeCommissionRun = (id, runId, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, {
    method: 'DELETE',
    ...options,
  });

// Fire a commission immediately, outside its schedule ("Run Now" — the test
// button). Resolves to the fire outcome `{ status, reason?, error?, run,
// projectId?, commission }` — `commission` is the refreshed record (new run
// appended) for reactive state.
export const runCommissionNow = (id, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    ...options,
  });

// Rate/annotate a specific run's output (#2657, Phase 2). `feedback` is
// `{ runId, rating: 'up'|'down'|number, note?, tags? }`. Resolves to the full
// updated commission (with the new reaction in `feedback[]`) for reactive state.
export const submitCommissionFeedback = (id, feedback, options = {}) =>
  request(`/creative-commission/${encodeURIComponent(id)}/feedback`, {
    method: 'POST',
    body: JSON.stringify(feedback),
    ...options,
  });
