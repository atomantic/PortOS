/**
 * Creative Director: what happens to a scene after its render failed or the
 * picture check rejected its clip. The one rule for every workspace (#25880).
 *
 * `decideSceneRetry(...)` returns one of:
 *   { action: 'retry', nextRetry, limit }  render it again without asking
 *   { action: 'hold', kind, reason }       keep it for the user; never resubmit
 *   { action: 'fail' }                     the retries are used up
 *
 * On a backend that bills per render, PortOS sends a request again by itself only
 * when the provider certainly did not accept the first one. Everything else waits
 * for a click, because a second request can pay a second time.
 *
 * A held scene carries `renderHold: { kind, reason, jobId, at }`:
 *   - `uncertain`  may already be billed. Stored `failed`, so Resume (and an older
 *                  PortOS version on another machine) never renders it.
 *   - `review`     a finished, billed clip the picture check rejected. Also `failed`.
 *   - `blocked`    the provider refused for quota or balance, so nothing was
 *                  rendered. Stored `pending`: Resume renders it.
 *
 * Pure: the store writes are in sceneHolds.js, and what a held scene blocks is in
 * lib/creative/creativeDirectorHeldScenes.js.
 */

import { HOSTED_MEDIA_BACKENDS, mediaBackendDefinition } from '../../lib/generationModes.js';
import { isUncertainRenderError } from '../../lib/provider/remoteMediaJobPoll.js';
import { CD_MAX_SCENE_RETRIES } from '../../lib/creative/creativeDirectorPresets.js';

const QUOTA_ERROR = /quota|credit|balance|429/i;
// Reactor's runtime and connection phases end before it submits a clip, and a clip it rejects is never rendered.
const RUNTIME_ERROR = /runtime (?:preparation|verification) failed|custom Reactor Python runtime|Reactor (?:(?:connecting|session connection) failed|did not (?:connect|answer) in time|rejected the clip)/i;

export const isMeteredBackend = (mode) => mediaBackendDefinition(mode)?.metered === true;
// Local jobs carry 'text' or 'image' as their mode, which names no backend.
const isHostedBackend = (mode) => HOSTED_MEDIA_BACKENDS.some(({ id }) => id === mode);
const backendLabel = (mode) => mediaBackendDefinition(mode)?.label || mode;
export const sceneName = (scene) => `Scene ${(scene.order ?? 0) + 1}`;
const shortJob = (jobId) => (jobId ? `render ${String(jobId).slice(0, 8)}` : 'the render');

/** The automatic retry limit: the user's own limit when the project has one. */
export function sceneRetryLimit(project) {
  return project.videoExecution?.limits?.maxRetries ?? (project.workspace === 'video' ? 0 : CD_MAX_SCENE_RETRIES);
}

function uncertainReason({ subject, mode, jobId, detail }) {
  const label = backendLabel(mode);
  return `${subject} may already be billed: ${shortJob(jobId)} on ${label} ended without a usable result (${detail}). Check your ${label} account before you render it again.`;
}

/**
 * Why a failed job must wait for the user, as `{ kind, reason }`, or null when it
 * may be tried again. `job` is the settled queue job.
 */
export function failedJobHold({ job, subject, error = job?.error || 'render failed' }) {
  const mode = job?.params?.mode;
  if (!isHostedBackend(mode)) return null;
  const accepted = Boolean(job.remoteSubmittedAt);
  if (!accepted && (QUOTA_ERROR.test(error) || RUNTIME_ERROR.test(error))) {
    return { kind: 'blocked', reason: `${subject} was not rendered: ${backendLabel(mode)} reported "${error}" for ${shortJob(job.id)}. Fix that, then choose Resume.` };
  }
  if (!isMeteredBackend(mode) || (!accepted && job.submitRefused === true)) return null;
  return { kind: 'uncertain', reason: uncertainReason({ subject, mode, jobId: job.id, detail: error }) };
}

/**
 * @param {object} input
 * @param {object} input.project
 * @param {object} input.scene
 * @param {'render-failed'|'clip-rejected'} input.cause
 * @param {string} [input.error]      the render error (`render-failed`)
 * @param {object|null} [input.job]   the failed queue job; null when nothing was queued
 * @param {string|null} [input.backend] the backend the next render would run on (`clip-rejected`)
 */
export function decideSceneRetry({ project, scene, cause, error = 'render failed', job = null, backend = null }) {
  const isVideo = project.workspace === 'video';
  if (cause === 'render-failed') {
    if (isVideo) {
      // The Video workspace reconciles its own receipts, whatever the backend.
      if (isUncertainRenderError(error) || QUOTA_ERROR.test(error) || RUNTIME_ERROR.test(error)) {
        return { action: 'hold', kind: 'uncertain', reason: `Render blocked: ${error}. Review the provider and saved job before Resume.` };
      }
    } else {
      const hold = job && failedJobHold({ job, subject: sceneName(scene), error });
      if (hold) return { action: 'hold', ...hold };
    }
  } else if (!isVideo && isMeteredBackend(backend) && project.videoExecution?.limits?.maxRetries == null) {
    return {
      action: 'hold',
      kind: 'review',
      backend,
      reason: `${sceneName(scene)} needs your eye: the picture check rejected its clip, and another ${backendLabel(backend)} render is billed.`,
    };
  }
  const limit = sceneRetryLimit(project);
  const nextRetry = (scene.retryCount || 0) + 1;
  return nextRetry <= limit ? { action: 'retry', nextRetry, limit } : { action: 'fail' };
}

const timeMs = (iso) => Date.parse(iso ?? '') || 0;

/** The queue job of a scene's current render attempt, or null. */
export function findSceneRenderJob(jobs, projectId, scene) {
  const attempt = scene.renderAttempt;
  if (attempt?.jobId) return jobs.find((job) => job.id === attempt.jobId) || null;
  const owner = `cd:${projectId}:${scene.sceneId}`;
  return jobs
    .filter((job) => job.owner === owner && timeMs(job.queuedAt) >= timeMs(attempt?.startedAt))
    .sort((a, b) => timeMs(b.queuedAt) - timeMs(a.queuedAt))[0] || null;
}

/**
 * What becomes of a scene whose render lost its listener (`cause`: a restart, a
 * Stop or a takeover). A paid render that may have reached the provider is held,
 * a finished one goes to the picture check, and anything else renders again.
 */
export function interruptedScenePatch(scene, job, cause) {
  const mode = job?.params?.mode ?? scene.renderAttempt?.backend;
  const jobId = job?.id ?? scene.renderAttempt?.jobId;
  // Without a job id the attempt never reached the queue.
  if (!isMeteredBackend(mode) || !jobId) return { status: 'pending' };
  if (job?.status === 'completed') return { status: 'evaluating', renderedJobId: job.id };
  const neverAccepted = job && !job.remoteSubmittedAt && (job.status === 'queued' || job.submitRefused === true);
  if (neverAccepted) return { status: 'pending' };
  const reason = uncertainReason({ subject: sceneName(scene), mode, jobId, detail: job?.status === 'failed' && job.error ? job.error : cause });
  return { status: 'failed', renderHold: renderHold({ kind: 'uncertain', reason, jobId }) };
}

export function renderHold({ kind, reason, jobId = null, ...extra }) {
  return { kind, reason, jobId, at: new Date().toISOString(), ...extra };
}
