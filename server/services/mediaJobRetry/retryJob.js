// Build a fresh queue attempt from an archived job for both preview and retry.
import { isRetryNegativePromptAddition, retryPromptParts } from '../mediaJobQueue/retryPrompt.js';
import { EFFORT_CLEAR_SENTINEL } from '../../lib/mediaJobsValidation.js';
import { universeVisualProfileSchema } from '../../lib/universe/universeVisualProfileValidation.js';
import { normalizeUniverseVisualProfile } from '../../lib/universe/universeVisualProfile.js';
import { imageVisualProfileRevision } from '../imageGen/visualProfile.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { videoSegmentReplayReceiptSchema } from '../mediaJobQueue/videoExecution.js';
import { isRemoteMediaJob } from '../mediaJobQueue/remoteMediaJob.js';
import { assertReactorNegativePromptSupported } from '../videoGen/negativePrompt.js';
import { VIDEO_GEN_MODE } from '../../lib/generationModes.js';
import { validateRetryTarget } from './validateTarget.js';

// Params that point at multipart-staged temp files under PATHS.uploads. The
// gen modules unlink these on completion/failure, so a job that ran is no
// longer retryable from the persisted params alone (the files are gone, or
// — worse — could collide with a fresh upload at the same path).
const TEMP_UPLOAD_PARAMS = ['uploadedTempPath', 'uploadedTempPaths', 'audioFilePath', 'maskFilename'];
function hasTempUploadParam(params) {
  if (!params) return false;
  return TEMP_UPLOAD_PARAMS.some((k) => {
    const v = params[k];
    if (Array.isArray(v)) return v.length > 0;
    return typeof v === 'string' && v.length > 0;
  });
}

function assertJobRetryable(job, rawOverrides) {
  if (!job) throw new ServerError('Not found', { status: 404, code: 'NOT_FOUND' });
  if (job.kind === 'video-upscale' && job.params?.mode === 'topaz') {
    throw new ServerError('Request a new Topaz estimate before starting another job. Check the original provider request if its outcome was uncertain.', { status: 409, code: 'TOPAZ_REQUOTE_REQUIRED' });
  }
  if (job.status === 'queued' || job.status === 'running') {
    throw new ServerError(
      `Job is still ${job.status} — cancel it before retrying`,
      { status: 409, code: 'JOB_NOT_TERMINAL' },
    );
  }
  if (isRemoteMediaJob(job) && job.params?.remotePeerReservation === true) {
    throw new ServerError(
      'This peer render has an uncertain outcome — reconcile the original job before retrying',
      { status: 409, code: 'JOB_REMOTE_OUTCOME_UNCERTAIN' },
    );
  }
  assertRetryInputs(job, rawOverrides);
}

function assertRetryInputs(job, rawOverrides) {
  if (job.kind === 'image' && job.params?.mode === 'realesrgan' && Object.keys(rawOverrides).length > 0) {
    throw new ServerError('Open Upscale 2× on a gallery image to choose another source.', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const changesClipInputs = Object.entries(rawOverrides).some(([key, value]) => key !== 'prompt' && value !== undefined && value !== job.params[key]);
  if (job.params?.extension && changesClipInputs) {
    throw new ServerError('Open Extend this clip to change the extension inputs. Retrying here can only change the prompt.',
      { status: 400, code: 'CLIP_EXTENSION_RETRY_INPUT' });
  }
  if (job.params?.refinement && changesClipInputs) {
    throw new ServerError('Open Refine clip on the shot to change its model or inputs. Retrying here can only change the edit prompt.',
      { status: 400, code: 'CLIP_REFINEMENT_RETRY_INPUT' });
  }
  if (job.kind === 'video') assertReactorNegativePromptSupported(job.params?.mode, rawOverrides.negativePrompt);
}

function mergeRetryOverrides(job, rawOverrides) {
  if (Object.hasOwn(rawOverrides, 'visualProfileSource')) throw new ServerError('A saved finish source cannot be supplied by a retry request', { status: 400, code: 'VALIDATION_ERROR' });
  if (Object.hasOwn(rawOverrides, 'visualProfile')) {
    const profile = validateRequest(universeVisualProfileSchema, rawOverrides.visualProfile);
    const next = normalizeUniverseVisualProfile(profile);
    const previous = normalizeUniverseVisualProfile(job.params?.visualProfile);
    if (JSON.stringify(next.generation) !== JSON.stringify(previous?.generation)) {
      throw new ServerError('Photography direction changed. Submit a new image generation request; this retry preserves the saved source.', { status: 409, code: 'VISUAL_PROFILE_GENERATION_CHANGED' });
    }
    rawOverrides.visualProfile = next;
  }
  // An `effort: 'default'` override is a clear-to-default signal, not a value to
  // merge — handled by deleting params.effort below so the render falls back to
  // the shipped CODEX_IMAGEGEN_DEFAULT_EFFORT. Exclude it from the merge set.
  const clearEffort = rawOverrides.effort === EFFORT_CLEAR_SENTINEL;
  // Strip undefined override values before merging — Zod's emptyToUndef
  // transform turns "" → undefined for model/modelId/effort, and a naive spread
  // would still set those keys to undefined on the merged params (clobbering
  // the original job's values). Filtering keeps unchanged fields intact.
  const overrides = Object.fromEntries(
    Object.entries(rawOverrides).filter(
      ([k, v]) => v !== undefined && !(k === 'effort' && clearEffort),
    ),
  );
  const params = { ...job.params, ...overrides };
  delete params.bypassGpuQuietHours;
  applyRetryPrompts(job, params, overrides);
  if (params.visualProfile) params.visualProfileRevision = imageVisualProfileRevision(params.visualProfile);
  if (Object.entries(overrides).some(([key, value]) => key !== 'visualProfile' && JSON.stringify(value) !== JSON.stringify(job.params?.[key]))) delete params.visualProfileSource;
  return { params, clearEffort };
}

function applyRetryPrompts(job, params, overrides) {
  const characterLimit = 8000;
  const editedText = [
    ['Prompt', overrides.prompt],
    ['Negative prompt', overrides.negativePrompt],
    ...(overrides.chunkPrompts ?? []).map((text, index) => [`Segment ${index + 1} prompt`, text]),
  ];
  for (const [label, value] of editedText) {
    if (value?.length > characterLimit) {
      throw new ServerError(`${label} is ${value.length}/${characterLimit} characters. Shorten it to retry.`, { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  if (overrides.prompt !== undefined && !overrides.prompt.trim()) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if ((overrides.prompt !== undefined || overrides.negativePrompt !== undefined)
    && ['image', 'video'].includes(job.kind) && !isRemoteMediaJob(job)) {
    const parts = retryPromptParts(job.params ?? {});
    for (const [key, authoredKey] of [['prompt', 'authoredPrompt'], ['negativePrompt', 'authoredNegativePrompt']]) {
      if (overrides[key] === undefined) continue;
      const { prefix, suffix } = parts[key];
      const trailing = !overrides[key] && key === 'negativePrompt' ? suffix.replace(/^, /, '') : suffix;
      params[key] = `${prefix}${overrides[key]}${trailing}`;
      if (prefix || suffix || typeof params[authoredKey] === 'string') params[authoredKey] = overrides[key];
    }
  }

  if (job.kind === 'video' && params.mode === VIDEO_GEN_MODE.REACTOR && !isRemoteMediaJob(job)) {
    // Legacy retries can carry negatives that Reactor never received. Keep
    // the saved attempt untouched and record only what this retry sends.
    delete params.negativePrompt;
    delete params.authoredNegativePrompt;
    if (Array.isArray(params.promptAdditions)) {
      params.promptAdditions = params.promptAdditions.filter((item) => !isRetryNegativePromptAddition(item));
    }
  }
}

function attachReplayReceipt(job, params) {
  const priorSegments = job.kind === 'video' && !isRemoteMediaJob(job)
    ? videoSegmentReplayReceiptSchema.safeParse({ parentJobId: job.id, segments: job.videoExecutions })
    : null;
  if (priorSegments && !priorSegments.success && job.videoExecutions != null
    && !(Array.isArray(job.videoExecutions) && job.videoExecutions.length === 0)) {
    throw new ServerError('Stored chain execution receipts are invalid; the original attempt has been preserved.', {
      status: 409, code: 'VIDEO_SEGMENT_RECEIPT_INVALID',
    });
  }
  if (priorSegments?.success) params.segmentReplayReceipt = priorSegments.data;
  return priorSegments?.success === true;
}

function resetRetryTransientState(job, params, clearEffort) {
  // Reset Codex effort to the shipped default: dropping the key lets codex.js's
  // fallback (CODEX_IMAGEGEN_DEFAULT_EFFORT) take over, which a merged sentinel
  // string could not do (it would fail the CODEX_EFFORT_LEVELS validation).
  if (clearEffort) {
    if (params.effort !== undefined) delete params.visualProfileSource;
    delete params.effort;
  }
  // Reject retry when the original job referenced a multipart-staged upload —
  // the gen modules unlink those files on completion/failure, so re-enqueueing
  // would either fail with a missing-file error or, worse, act on a stale path
  // that's since been reused by a different upload.
  if (!params.visualProfileSource && hasTempUploadParam(job.params)) {
    throw new ServerError(
      'Job referenced an uploaded file that has since been cleaned up — re-submit the original request with the file attached instead of retrying',
      { status: 409, code: 'JOB_RETRY_TEMP_UPLOAD' },
    );
  }
  // A retry gets a fresh idempotency key. Only boot restoration needs to
  // reconcile the prior attempt, and a canceled attempt must not abort this one.
  if (isRemoteMediaJob({ kind: job.kind, params })) {
    params.remoteMedia = { ...params.remoteMedia, cancelRequested: false, reconcile: false };
  }
}

export async function buildRetryJob(job, body) {
  const rawOverrides = { ...body.params };
  assertJobRetryable(job, rawOverrides);
  const { params, clearEffort } = mergeRetryOverrides(job, rawOverrides);
  const keepArchived = attachReplayReceipt(job, params);
  await validateRetryTarget(job, params, rawOverrides);
  resetRetryTransientState(job, params, clearEffort);
  // The notes, slots and panels that wait for a render remember its job id; this lets them accept the retry (`isJobOrItsRetry`).
  params.retryOf = [...(job.params?.retryOf || []), job.id].slice(-20);
  return { kind: job.kind, params, owner: job.owner, keepArchived };
}
