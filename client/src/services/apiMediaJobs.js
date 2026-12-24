/**
 * Media generation job tracking + `refineMediaPrompt` / `promptFromMedia` (vision reverse-prompt).
 */

import { request, singleFlightRead, invalidateReads } from './apiCore.js';

export const listMediaJobs = (filters = {}, options = {}) => {
  const qs = new URLSearchParams(
    Object.entries(filters).filter(([, v]) => v != null && v !== ''),
  ).toString();
  return request(`/media-jobs${qs ? `?${qs}` : ''}`, options);
};

export const listQueueMediaJobs = (filters = {}, options = {}) => {
  const qs = new URLSearchParams(
    Object.entries(filters).filter(([, v]) => v != null && v !== ''),
  ).toString();
  return request(`/media-jobs/queue${qs ? `?${qs}` : ''}`, options);
};

// `silent` so speculative lookups (e.g. MediaJobThumb hydration for old
// panel/scene jobIds past the queue's 24h archive TTL) don't surface a
// global toast on the routine 404 — the caller's own .catch handles the
// missing-job case as a cache miss.
export const getMediaJob = (id) => request(`/media-jobs/${encodeURIComponent(id)}`, { silent: true });

export const cancelMediaJob = (id, options = {}) => request(`/media-jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', ...options });

// Delete a terminal (failed / canceled / completed) job from the archive.
// Live jobs are rejected with 409 — use cancelMediaJob for those.
export const deleteMediaJob = (id, options = {}) => request(`/media-jobs/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

// Remove all removable failed/canceled jobs of one kind, including older rows.
// `projectId` limits the clear to one Music Video project's renders.
export const deleteFailedCanceledMediaJobs = (kind, { projectId, ...options } = {}) =>
  request(`/media-jobs/failed-canceled?${new URLSearchParams({ kind, ...(projectId ? { projectId } : {}) })}`, { method: 'DELETE', ...options });

// Re-enqueue a terminal job (typically `failed`) with the same kind/params/
// owner. Optional `paramOverrides` patches user-facing fields (prompt,
// model, dimensions, etc.) before the re-enqueue; non-listed params inherit
// from the original job. Returns `{ jobId, position, status, retriedFrom }`.
export const retryMediaJob = (id, paramOverrides = null, options = {}) =>
  request(`/media-jobs/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    body: paramOverrides ? JSON.stringify({ params: paramOverrides }) : undefined,
    ...options,
  });

// Fetch the clip of a failed render that its provider accepted. The server refuses (409) instead of rendering at a new charge.
export const collectPaidMediaJob = (id, options = {}) =>
  request(`/media-jobs/${encodeURIComponent(id)}/retry`, { method: 'POST', body: JSON.stringify({ collectOnly: true }), ...options });

export const previewMediaJobRetry = (id, paramOverrides, options = {}) =>
  request(`/media-jobs/${encodeURIComponent(id)}/retry/preview`, {
    method: 'POST',
    body: JSON.stringify(paramOverrides ? { params: paramOverrides } : {}),
    ...options,
  });

// "Run now" — promote a queued Codex image job past the parallel limit and
// start it immediately alongside the currently-running jobs. Only valid for
// queued codex jobs; the server 400s for GPU jobs (single MLX runtime).
export const bypassMediaJobGpuQuietHours = (id, options) =>
  request(`/media-jobs/${encodeURIComponent(id)}/bypass-gpu-quiet-hours`, { method: 'POST', ...options });

export const runMediaJobNow = (id, options = {}) => request(`/media-jobs/${encodeURIComponent(id)}/run-now`, { method: 'POST', ...options });

// Move one queued job to the head of its lane. It still waits for the running job and any hold.
export const runMediaJobNext = (id, options = {}) => request(`/media-jobs/${encodeURIComponent(id)}/run-next`, { method: 'POST', ...options });

// Bulk-cancel every queued (not running) job, optionally scoped to a kind.
// Returns { canceled: <count> }. Running jobs need per-id cancelMediaJob.
export const cancelQueuedMediaJobs = ({ kind } = {}, options = {}) =>
  request(`/media-jobs/cancel-queued${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`, { method: 'POST', ...options });

export const refineMediaPrompt = (data) => request('/media-jobs/refine-prompt', {
  method: 'POST',
  body: JSON.stringify(data),
});

// Reverse-engineer an image-gen and/or video-gen prompt from a gallery still,
// gallery clip, or generic upload. `data` is `{ sourceKind, filename?, videoId?,
// targets, providerId, model?, effort? }`.
export const promptFromMedia = (data, options) => request('/media-jobs/prompt-from-media', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

export const promptFromNativeVideo = (data, options) => request('/media-jobs/prompt-from-media/native-video', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options,
});

// Every hold, local-video cohort and hosted-provider lane alike. Holds outlive queued jobs, so status stays available when a batch is canceled.
// Concurrent mounts (the per-kind queues) share one read.
export const listMediaHolds = (options = {}) => {
  const { signal, ...shared } = options;
  return singleFlightRead('/media-jobs/holds', () => request('/media-jobs/holds', shared), options, { signalSafe: true });
};

// Resume only the retained jobs covered by this hold.
// Dropped before and after: the server announces the change before it answers.
export const resumeMediaHold = (holdId, options = {}) => {
  invalidateReads('/media-jobs/holds');
  return request(`/media-jobs/holds/${encodeURIComponent(holdId)}/resume`, { method: 'POST', ...options })
    .finally(() => invalidateReads('/media-jobs/holds'));
};

export const listMediaPromptExaminations = (offset = 0, options) => request(`/media-jobs/prompt-history?${new URLSearchParams({ offset })}`, options);
export const getMediaPromptExamination = (id, options) => request(`/media-jobs/prompt-history/${encodeURIComponent(id)}`, options);
