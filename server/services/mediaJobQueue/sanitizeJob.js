import { retryPromptParts } from './retryPrompt.js';
import { videoCanvasSchema } from '../../lib/mediaModels/videoCanvas.js';
import { sanitizeContinuation } from '../../lib/video/videoContinuationProvenance.js';
import { effectiveJobPrompt } from '../../lib/federatedMediaWire.js';
import { videoHoldSchema } from './videoHolds.js';
import { laneHoldSchema } from './laneHolds.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';
import { jobLane } from './jobLane.js';
import { continuesRemoteRequest } from './state.js';
import { jobOrigin } from './jobOrigin.js';
import { videoExecutionSchema, videoSegmentExecutionsSchema, videoSegmentReplayReceiptSchema } from './videoExecution.js';

// Public projection of a media job. Keep worker-only paths and subprocess
// details out of both the queue API and the processing dashboard.
export const PARAM_ALLOWLIST = new Set([
  'prompt', 'negativePrompt', 'modelId', 'model', 'effort',
  'width', 'height', 'numFrames', 'fps', 'steps', 'guidanceScale',
  'batchSize', 'seed', 'tiling', 'disableAudio', 'mode', 'imageStrength',
  'i2vReferenceMode', 'ltxVideoDecoder',
  'textEncoderId', 'speedProfileId', 'streamingMode', 'a2vLoraStageStrengths',
  'chunks', 'chunkPrompts', 'contextFrames', 'loras',
  'cfgScale', 'guidance', 'quantize',
  'runId', 'runtime', 'datasetId', 'characterId', 'characterName',
  'triggerWord', 'rank', 'baseModelId', 'spriteRef', 'spriteWalk', 'deckCard', 'tabletopComponent',
]);

const MUSIC_STUDIO_KEYS = new Set([
  'trackId', 'title', 'artistId', 'artist', 'albumId', 'lyricsEnabled', 'lyricsProvided', 'instrumentalOnly',
]);

const EXECUTION_RUNTIME_KEYS = new Set(['torch', 'diffusers', 'transformers', 'accelerate']);
const executionProvenance = (value) => {
  if (!value || typeof value !== 'object') return undefined;
  if (value.state === 'malformed') return { state: 'malformed' };
  if (!['confirmed', 'degraded'].includes(value.state)
    || !['auto', 'mps', 'cuda', 'cpu'].includes(value.requestedDevice)
    || !['mps', 'cuda', 'cpu'].includes(value.effectiveDevice)
    || !['mps', 'cuda', 'cuda+offload', 'cpu'].includes(value.placement)
    || typeof value.cpuFallback !== 'boolean'
    || !['flux2', 'diffusers-image'].includes(value.runtime?.runtime)) return undefined;
  return {
    version: 1,
    state: value.state,
    requestedDevice: value.requestedDevice,
    effectiveDevice: value.effectiveDevice,
    placement: value.placement,
    cpuFallback: value.cpuFallback,
    runtime: {
      runtime: value.runtime.runtime,
      versions: Object.fromEntries(Object.entries(value.runtime.versions || {})
        .filter(([key, version]) => EXECUTION_RUNTIME_KEYS.has(key) && typeof version === 'string' && version.length <= 80)),
    },
  };
};

const SAFE_IMAGE_FILENAME_RE = /^[^\x00-\x1f?#]+\.(?:png|jpe?g|webp|gif)$/i;
const safeImageFilename = (value) => {
  if (typeof value !== 'string') return null;
  const filename = value.split(/[\\/]/).pop();
  return filename && SAFE_IMAGE_FILENAME_RE.test(filename) ? filename : null;
};

// A history row must retain usable reference evidence without exposing worker paths.
// Missing old inputs mean unknown provenance, not a confirmed text-only render.
const referenceInputs = (params, routed) => {
  const inputs = routed
    ? (Array.isArray(params?.remoteMedia?.inputAssets) ? params.remoteMedia.inputAssets : [])
    : [
      ...(params?.initImagePath ? [{ role: 'initImage', path: params.initImagePath }] : []),
      ...(Array.isArray(params?.reviewedReferenceRequest?.referenceImagePaths || params?.referenceImagePaths) ? (params?.reviewedReferenceRequest?.referenceImagePaths || params.referenceImagePaths).map(path => ({ role: 'referenceImages', path })) : []),
    ];
  return inputs.flatMap(input => {
    if (!['initImage', 'referenceImages'].includes(input?.role)) return [];
    const filename = safeImageFilename(input?.path);
    return filename ? [{ role: input.role, filename }] : [];
  });
};

/**
 * `sanitizeJob` for a caller that may lack host control: status and queue position stay visible, private render
 * details do not. They are removed before projection, so no field derived from them can bring them back.
 */
export function sanitizeJobFor(job, { hostControl }) {
  if (hostControl) return sanitizeJob(job);
  if (job.kind === 'daw-bounce') return sanitizeJob({ ...job, result: null, error: null, statusMsg: null });
  // A taste-based track prompt quotes Digital Twin taste and listening history (#26473).
  if (job.params?.provenance?.kind !== 'creative-commission-music-taste') return sanitizeJob(job);
  const { prompt: _prompt, ...params } = job.params;
  return sanitizeJob({ ...job, params });
}

export function sanitizeJob(job) {
  if (!job) return job;
  if (job.durabilityPending) {
    job = { ...job,
      statusMsg: job.persistenceError ? 'Outcome pending: media queue storage unavailable' : 'Saving outcome' };
  }
  const safeParams = job.params
    ? Object.fromEntries(Object.entries(job.params)
      .filter(([key]) => PARAM_ALLOWLIST.has(key) || key === 'musicStudio')
      .map(([key, value]) => [
        key,
        key === 'musicStudio' && value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).filter(([nestedKey]) => MUSIC_STUDIO_KEYS.has(nestedKey)))
          : value,
      ]))
    : undefined;
  if (safeParams && job.kind === 'audio' && Number.isInteger(job.params.pipelineAudio?.cue?.index)) {
    safeParams.pipelineAudioCueIdx = job.params.pipelineAudio.cue.index;
  }
  if (safeParams && ['frame', 'window'].includes(job.params?.continuityStrategy)) safeParams.continuityStrategy = job.params.continuityStrategy;
  const continuation = sanitizeContinuation(job.params?.continuation);
  if (safeParams && continuation) safeParams.continuation = continuation;
  const segmentReplayReceipt = videoSegmentReplayReceiptSchema.safeParse(job.params?.segmentReplayReceipt);
  if (safeParams && segmentReplayReceipt.success) safeParams.segmentReplayReceipt = segmentReplayReceipt.data;
  // A remote job's conditioning text lives inside its versioned marker, never
  // in top-level params — that is what makes an older build (which cannot route
  // the marker) fail closed instead of quietly re-rendering the job locally.
  // Rebuild the prompt for the public projection without exposing private peer
  // routing state.
  const remotePrompt = effectiveJobPrompt(job);
  const safeExecution = executionProvenance(job.result?.executionProvenance);
  const videoExecution = videoExecutionSchema.safeParse(job.videoExecution);
  const videoExecutions = videoSegmentExecutionsSchema.safeParse(job.videoExecutions);
  const { executionProvenance: _executionProvenance, ...resultWithoutExecution } = job.result && typeof job.result === 'object' ? job.result : {};
  const safeResult = job.result && typeof job.result === 'object'
    ? { ...resultWithoutExecution, ...(safeExecution ? { executionProvenance: safeExecution } : {}) }
    : job.result;
  // The model id is nulled in top-level params for the same reason (#4683), so
  // rebuild it from the marker too — the Render Queue's model badge reads
  // `params.modelId`, and every routed kind (audio included: routes/music.js
  // requires an explicit `modelId` for a peer render) carries it on the wire
  // request. This branch is now the ONLY source of a routed job's model id.
  const routed = isRemoteMediaJob(job);
  const executionLane = jobLane(job);
  const canvas = !routed && job.kind === 'video' && executionLane === 'gpu'
    ? videoCanvasSchema.safeParse(job.params?.localVideoCanvas) : null;
  const hold = !routed && job.status === 'queued'
    ? (job.hold?.scope === 'lane' ? laneHoldSchema : videoHoldSchema).safeParse(job.hold) : null;
  const remoteModelId = job.params?.remoteMedia?.request?.modelId;
  if (safeParams && !routed && job.params?.reviewedReferenceRequest) {
    safeParams.prompt = remotePrompt;
    if (typeof job.params.reviewedReferenceRequest.modelId === 'string') safeParams.modelId = job.params.reviewedReferenceRequest.modelId;
  }
  if (safeParams && routed) {
    if (remotePrompt) safeParams.prompt = remotePrompt;
    if (typeof remoteModelId === 'string' && remoteModelId) safeParams.modelId = remoteModelId;
  }
  if (safeParams && !routed && ['image', 'video'].includes(job.kind)) {
    const parts = retryPromptParts(job.params);
    if (parts.prompt.text !== (safeParams.prompt ?? '')) safeParams.retryPrompt = parts.prompt.text;
    if (parts.negativePrompt.text !== (safeParams.negativePrompt ?? '')) safeParams.retryNegativePrompt = parts.negativePrompt.text;
  }
  const requestedInputImages = job.kind === 'image' ? referenceInputs(job.params, routed) : [];
  const referenceImageFilenames = job.kind === 'image' && Array.isArray(job.referenceImageFilenames)
    ? job.referenceImageFilenames.map(safeImageFilename).filter(Boolean)
    : null;
  return {
    ...(requestedInputImages.length ? { requestedInputImages } : {}),
    ...(referenceImageFilenames ? { referenceImageFilenames } : {}),
    id: job.id,
    kind: job.kind,
    // Where this job renders. Job metadata, not a render input, so it rides on
    // the envelope rather than inside `params` — the PARAM_ALLOWLIST above stays
    // an exact description of what a projected `params` can contain. The UI
    // needs it because a peer render must not wear the local model badge.
    ...(job.params?.bypassGpuQuietHours === true && { bypassGpuQuietHours: true }),
    renderer: routed ? 'remote' : 'local',
    // Which of the scheduler's execution lanes actually runs this job, from the
    // SAME classifier mediaJobQueue schedules with — so the Render Queue can
    // never re-derive a stale backend list of its own. `renderer` above stays
    // exactly what it was (routed vs not); this is the finer local-GPU vs
    // cloud-provider split it cannot express.
    executionLane,
    owner: job.owner,
    // Owning app/project/shot, ids only. `owner` above stays an internal reconcile key.
    ...(jobOrigin(job) ? { origin: jobOrigin(job) } : {}),
    status: job.status,
    // This flag describes an in-flight request. Archived terminal jobs can
    // retain the internal marker, and remote recovery may resume as queued.
    cancelRequested: (job.status === 'queued' || job.status === 'running') && job.cancelRequested === true,
    ...(hold?.success ? { hold: { ...hold.data, heldJobCount: job.hold.heldJobCount,
      ...(job.hold.scope === 'local-video' ? { scope: 'local-video' } : {}) } } : {}),
    queuedAt: job.queuedAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    position: job.position,
    progress: job.progress,
    // A queued remote job held behind an unsettled earlier job to its peer.
    ...(job.status === 'queued' && job.peerHold
      ? { peerHold: { reason: job.peerHold.reason, blockingJobId: job.peerHold.blockingJobId } } : {}),
    statusMsg: job.status !== 'queued' ? job.statusMsg
      : job.peerHold ? 'Waiting for peer to settle an earlier job'
        // Transient: a GPU-lane job waiting on another workload's accelerator claim.
        : job.heavyClaimHold?.message ?? job.statusMsg,
    etaMs: job.etaMs,
    // Busy-provider requeues this job has used (transientRetry.js).
    ...(Number.isSafeInteger(job.transientAttempts) && job.transientAttempts > 0 ? { transientAttempts: job.transientAttempts } : {}),
    error: job.error,
    // Its provider accepted the render, so Retry fetches it for no new charge.
    ...(job.status === 'failed' && continuesRemoteRequest(job) ? { canCheckAgain: true } : {}),
    result: safeResult,
    ...(videoExecution.success ? { videoExecution: videoExecution.data } : {}),
    ...(videoExecutions.success ? { videoExecutions: videoExecutions.data } : {}),
    ...(canvas?.success ? { canvas: canvas.data } : {}),
    params: safeParams,
  };
}
