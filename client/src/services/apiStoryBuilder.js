/**
 * Unified Story Builder conductor (sessions, step lock/unlock, generate/refine, cross-machine sync
 * toggle + reconcile).
 */

import { request, queryString } from './apiCore.js';

// Unified Story Builder — conductor API. Mirrors apiImporter.js. The server is
// the single source of truth for the step manifest (GET /story-builder/steps),
// so the client stepper doesn't hardcode the order.

export const getStoryBuilderSteps = (options = {}) => request('/story-builder/steps', options);

export const listStorySessions = (options = {}) => request('/story-builder', options);

// A bounded page of sessions, newest edit first: `{ items, total, limit, offset }`. `status: 'in-progress'` drops
// finished sessions (every step locked) before paging, so `total` counts only the sessions still being worked on.
export const listStorySessionsPage = ({ limit, offset, status } = {}, options = {}) =>
  request(`/story-builder${queryString({ limit, offset, status })}`, options);

export const getStorySession = (id, options = {}) => request(`/story-builder/${encodeURIComponent(id)}`, options);

// payload accepts { title, intakeMode, seedIdea, universeId, seriesId, llm, ... }
// plus an optional `catalogIngredientIds: string[]` (max 50) — the Catalog
// "Remix into… → Story Builder" handoff seeds the new session from these.
export const createStorySession = (payload, options = {}) => request('/story-builder', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options,
});

export const updateStorySession = (id, patch, options = {}) => request(`/story-builder/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify(patch),
  ...options,
});

export const deleteStorySession = (id, options = {}) => request(`/story-builder/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options,
});

// Cross-machine resume (#730). setStorySessionSync toggles whether a session
// participates in peer sync; reconcileStorySession re-baselines a synced
// session's staleness baseline to the current machine's live records (rejected
// server-side for a local-only session).
export const setStorySessionSync = (id, sync, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
    body: JSON.stringify({ sync }),
    ...options,
  });

export const reconcileStorySession = (id, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/reconcile`, { method: 'POST', ...options });

export const setStoryCurrentStep = (id, stepId, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/current-step/${encodeURIComponent(stepId)}`, { method: 'POST', ...options });

export const lockStoryStep = (id, stepId, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/lock`, { method: 'POST', ...options });

export const unlockStoryStep = (id, stepId, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/unlock`, { method: 'POST', ...options });

// generate / refine kick off a background run and return { runId, alreadyRunning,
// sseUrl }. Subscribe to progress via storyStepProgressSseUrl (see
// hooks/usePipelineProgress.js); the result lands on the stream's `complete`
// frame and the persisted content is read back by refetching the session view.
export const generateStoryStep = (id, stepId, payload = {}, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/generate`, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...options,
  });

export const refineStoryStep = (id, stepId, payload = {}, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/refine`, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...options,
  });

// Deterministic SSE URL for a step's generate/refine progress stream. Mirrors
// pipelineAutoRunSseUrl — derived from ids, not the kickoff response.
export const storyStepProgressSseUrl = (id, stepId) =>
  `/api/story-builder/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/progress`;

export const generateStoryIssues = (id, payload = {}, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/issues/generate`, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...options,
  });

export const setStoryIssueLock = (id, issueId, locked, options = {}) =>
  request(`/story-builder/${encodeURIComponent(id)}/issues/${encodeURIComponent(issueId)}/lock`, {
    method: 'POST',
    body: JSON.stringify({ locked }),
    ...options,
  });
