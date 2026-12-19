/** Admit, track and serve media jobs owned by a federated caller. */

import { assertFlux2InputsCompatible } from '../../lib/localImageModelInputs.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { stat, readFile, writeFile } from 'node:fs/promises';
import { discardSourceAudioWindow, pcmAudioInfo } from './sourceAudio.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { canonicalStringify } from '../../lib/objects.js';
import {
  PATHS, ensureDir, makePathResolver, resolveGalleryImage, sha256File, sha256Text,
} from '../../lib/fileUtils.js';
import { isMiniMaxH3Runtime } from '../../lib/runners.js';
import { FEDERATED_MEDIA_WIRE_VERSION, isMultiInputRole } from '../../lib/federatedMediaWire.js';
import { resolveVideoSupportedModes } from '../../lib/video/videoModeProfiles.js';
import { findFederatedMediaAsset, sweepFederatedMediaAssets } from './assetStore.js';
import { gpuReservationState } from '../gpuReservation.js';
import {
  cancelJob,
  enqueueJob,
  getJob,
  isVideoModelHeld,
  listJobs,
} from '../mediaJobQueue/index.js';
import { MEDIA_QUEUE_FULL } from '../mediaJobQueue/admission.js';
import { minimaxH3ControlError } from '../videoGen/minimaxH3Controls.js';
import { wan22FrameCountError } from '../videoGen/wan22Controls.js';
import { unavailable } from './providerPeerAccess.js';
import { OWNER_PREFIX, activeQueueSnapshot } from './providerCapacity.js';
import { resolveLocalRuntimePythonPath, capabilitiesForKind } from './providerCapabilities.js';

const MUSIC_RESULT_RE = /^music-gen-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.wav$/i;
const RESULT_HASH_CACHE_MAX = 100;
const resolveMusicResult = makePathResolver(() => PATHS.music, { extensions: ['wav'] });
const resultHashCache = new Map();
const withAdmissionLock = createMutex();

// Which submission field feeds which slot, per kind. One table so the
// capability's advertised `roles`, this admission check, and the local-runner
// param names cannot drift into disagreeing about what a role means.
const INPUT_ASSET_FIELDS = Object.freeze({
  image: [
    { role: 'initImage', param: 'initImagePath' },
    { role: 'referenceImages', param: 'referenceImagePaths' },
  ],
  video: [
    { role: 'sourceImage', param: 'sourceImagePath' },
    { role: 'lastImage', param: 'lastImagePath' },
    { role: 'sourceAudio', param: 'audioFilePath' },
  ],
});

/**
 * Turn a submission's asset REFERENCES into local paths, refusing anything this
 * capability did not advertise (ADR
 * docs/decisions/2026-08-22-federated-media-input-assets.md rule 1).
 *
 * Resolution happens at admission rather than at render time on purpose: an
 * expired or never-uploaded asset is a re-upload the consumer can act on right
 * now, whereas discovering it when a worker starts leaves a queued job that
 * fails minutes later with the consumer no longer watching.
 *
 * @returns {Promise<object>} local generator params for the resolved assets
 */
async function resolveSubmissionInputAssets({ callerId, input, capability }) {
  const fields = INPUT_ASSET_FIELDS[input.kind] || [];
  const requested = fields
    // A role is named for the submission field it lands in, so there is no
    // second mapping to consult. `.flat()` handles the scalar, array, and
    // absent shapes without restating which roles are lists — that fact lives
    // once, in the wire module.
    .map((entry) => ({ ...entry, refs: [input[entry.role]].flat().filter(Boolean) }))
    .filter((entry) => entry.refs.length > 0);
  const limits = capability.inputAssets;

  if (requested.length === 0) {
    if (limits?.required) {
      unavailable(
        'Requested model renders only from a conditioning image; none was supplied',
        'MEDIA_PROVIDER_INPUT_REQUIRED',
        400,
        { roles: limits.roles },
      );
    }
    return {};
  }
  if (!limits) {
    unavailable(
      'Requested model does not accept conditioning images',
      'MEDIA_PROVIDER_INPUT_UNSUPPORTED',
      400,
    );
  }
  const unsupportedRoles = requested.filter((entry) => !(entry.role === 'sourceAudio' ? capability.sourceAudio : limits.roles.includes(entry.role)));
  if (unsupportedRoles.length) {
    unavailable(
      `Requested model does not accept ${unsupportedRoles.map((entry) => entry.role).join(' or ')}`,
      'MEDIA_PROVIDER_INPUT_UNSUPPORTED',
      400,
      { roles: limits.roles },
    );
  }
  const total = requested.reduce((sum, entry) => sum + entry.refs.length, 0);
  if (total > limits.maxCount) {
    unavailable('Too many conditioning images for one job', 'MEDIA_PROVIDER_INPUT_UNSUPPORTED', 400, {
      maxCount: limits.maxCount,
    });
  }

  const params = {};
  for (const entry of requested) {
    // Independent lookups; `Promise.all` preserves order, which matters because
    // reference-image order is conditioning order.
    const found = await Promise.all(entry.refs.map((ref) =>
      findFederatedMediaAsset(callerId, ref.assetId)));
    const missing = entry.refs[found.findIndex((hit) => !hit)];
    if (missing) {
      // 410, not 404: the id was well-formed and caller-scoped, so "gone"
      // (expired, or swept) is the actionable reading — re-upload and retry.
      // The upload is content-addressed, so the retry keeps the same id.
      unavailable(
        'A referenced conditioning image is no longer staged on the provider',
        'MEDIA_PROVIDER_ASSET_NOT_FOUND',
        410,
        { assetId: missing.assetId },
      );
    }
    if (found.some((hit) => entry.role === 'sourceAudio' ? hit.mimeType !== 'audio/wav' : !hit.mimeType.startsWith('image/'))) {
      unavailable('Conditioning asset type does not match its role', 'MEDIA_PROVIDER_INPUT_UNSUPPORTED', 400);
    }
    if (entry.role === 'sourceAudio') {
      const info = pcmAudioInfo(await readFile(found[0].path));
      const audio = input.audioConditioning;
      if (!audio || !info || !Number.isInteger(input.fps) || !Number.isInteger(input.numFrames)
        || input.fps <= 0 || input.numFrames <= 1 || info.sampleCount !== audio.sampleCount
        || await sha256File(found[0].path) !== audio.clipSha256
        || Math.abs((input.numFrames - 1) / input.fps - info.sampleCount / info.sampleRate) > 1 / info.sampleRate) {
        unavailable('Source audio does not match its exact sample window', 'MEDIA_PROVIDER_ASSET_INTEGRITY', 400);
      }
    }
    const paths = found.map((hit) => hit.path);
    params[entry.param] = isMultiInputRole(entry.role) ? paths : paths[0];
  }
  return params;
}

const FEDERATED_DEFAULT_VIDEO_FRAMES = 121;

const validateFederatedVideoControls = (input, model) => {
  if (input.kind !== 'video') return;
  const numFrames = input.numFrames ?? model.defaultFrames ?? FEDERATED_DEFAULT_VIDEO_FRAMES;
  const fps = input.fps ?? 24;
  if (isMiniMaxH3Runtime(model.runtime)) {
    const controlError = minimaxH3ControlError({
      model,
      negativePrompt: input.negativePrompt,
      numFrames,
      fps,
    });
    if (controlError) throw controlError;
  }
  const frameCountError = wan22FrameCountError(model, numFrames);
  if (frameCountError) unavailable(frameCountError.message, frameCountError.code, frameCountError.status);
};

const jobOwner = (callerId) => `${OWNER_PREFIX}${callerId}`;
const jobBelongsToCaller = (job, callerId) =>
  job?.owner === jobOwner(callerId)
  && job.params?.federatedMedia?.callerInstanceId === callerId;

function lookupCallerJob(callerId, jobId) {
  const job = getJob(jobId);
  if (!jobBelongsToCaller(job, callerId)) {
    unavailable('Provider job not found', 'MEDIA_PROVIDER_JOB_NOT_FOUND', 404);
  }
  return job;
}

function findIdempotentJob(callerId, idempotencyKey) {
  return listJobs().find((job) =>
    jobBelongsToCaller(job, callerId)
    && job.params?.federatedMedia?.idempotencyKey === idempotencyKey,
  ) || null;
}

// The audio wire predates the explicit `kind` field. Its old idempotency hash
// was computed from the kind-less parsed body, while the compatibility
// preprocessor now adds `kind: 'audio'` before this service sees it. Keep the
// canonical audio hash kind-less so an ambiguous submission can still replay
// a queued job across this upgrade; image/video hashes retain their kind to
// prevent cross-kind key reuse.
const requestHashInput = (input) => {
  if (input?.kind !== 'audio') return input;
  const { kind: _kind, ...legacyAudioInput } = input;
  return legacyAudioInput;
};

// Image/video results are named `<queue-job-uuid>.<ext>` by the local
// generator itself (jobId: job.id passed straight through, same as audio's
// music-gen-<uuid>.wav). Bind the provider only to that shape, not to
// job.id specifically — mirrors MUSIC_RESULT_RE's leniency. Each kind gets
// its own anchored extension (not one pattern shared across png/mp4) so a
// hand-edited job.kind/result.filename mismatch can't pass the check and
// get served under the wrong Content-Type.
const IMAGE_RESULT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i;
const VIDEO_RESULT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4$/i;
const resolveVideoResult = makePathResolver(() => PATHS.videos, { extensions: ['mp4'] });

const RESULT_BY_KIND = {
  audio: { mimeType: 'audio/wav', pattern: MUSIC_RESULT_RE, resolve: resolveMusicResult },
  image: { mimeType: 'image/png', pattern: IMAGE_RESULT_RE, resolve: resolveGalleryImage },
  video: { mimeType: 'video/mp4', pattern: VIDEO_RESULT_RE, resolve: resolveVideoResult },
};

async function describeResult(job) {
  if (job.status !== 'completed') return null;
  const shape = RESULT_BY_KIND[job.kind];
  if (!shape) {
    unavailable('Provider result is unavailable', 'MEDIA_PROVIDER_RESULT_UNAVAILABLE', 410);
  }
  const filename = job.result?.filename;
  // The queue record is persisted and therefore could be hand-edited. Bind a
  // provider job only to the filename shape its own generator creates;
  // makePathResolver confines the root, while this prevents cross-job file
  // substitution inside that root.
  if (typeof filename !== 'string' || !shape.pattern.test(filename)) {
    unavailable('Provider result is unavailable', 'MEDIA_PROVIDER_RESULT_UNAVAILABLE', 410);
  }
  const path = shape.resolve(filename);
  if (!path) {
    unavailable('Provider result is unavailable', 'MEDIA_PROVIDER_RESULT_UNAVAILABLE', 410);
  }
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size <= 0) {
    unavailable('Provider result is unavailable', 'MEDIA_PROVIDER_RESULT_UNAVAILABLE', 410);
  }
  const cacheKey = `${filename}:${info.size}:${info.mtimeMs}`;
  let sha256 = resultHashCache.get(cacheKey);
  if (!sha256) {
    sha256 = await sha256File(path).catch(() => null);
    if (!sha256) {
      unavailable('Provider result is unavailable', 'MEDIA_PROVIDER_RESULT_UNAVAILABLE', 410);
    }
    if (resultHashCache.size >= RESULT_HASH_CACHE_MAX) {
      resultHashCache.delete(resultHashCache.keys().next().value);
    }
    resultHashCache.set(cacheKey, sha256);
  }
  return {
    metadata: {
      available: true,
      mimeType: shape.mimeType,
      sizeBytes: info.size,
      sha256,
      downloadUrl: `/api/federation/media/v1/jobs/${job.id}/result`,
      engine: job.result?.engine ?? job.params?.engine ?? null,
      modelId: job.result?.modelId ?? job.params?.modelId ?? null,
      durationSec: Number.isFinite(job.result?.durationSec) ? job.result.durationSec : null,
    },
    path,
  };
}

export async function describeFederatedMediaJob(callerId, jobOrId) {
  const job = typeof jobOrId === 'string' ? lookupCallerJob(callerId, jobOrId) : jobOrId;
  if (!jobBelongsToCaller(job, callerId)) {
    unavailable('Provider job not found', 'MEDIA_PROVIDER_JOB_NOT_FOUND', 404);
  }
  const result = await describeResult(job);
  return {
    wireVersion: FEDERATED_MEDIA_WIRE_VERSION,
    id: job.id,
    kind: job.kind,
    status: job.status,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
    position: Number.isFinite(job.position) ? job.position : null,
    progress: Number.isFinite(job.progress) ? job.progress : null,
    etaMs: Number.isFinite(job.etaMs) ? job.etaMs : null,
    ...(job.status === 'failed' ? { failure: { code: 'MEDIA_PROVIDER_JOB_FAILED', message: 'Provider job failed' } } : {}),
    ...(result ? { result: result.metadata } : {}),
  };
}

export async function submitFederatedMediaJob({ callerId, config, input, idempotencyKey }) {
  return withAdmissionLock(async () => {
    const requestHash = sha256Text(canonicalStringify(requestHashInput(input)));
    const existing = findIdempotentJob(callerId, idempotencyKey);
    if (existing) {
      if (existing.params?.federatedMedia?.requestHash !== requestHash) {
        unavailable('Idempotency-Key was already used with a different request', 'MEDIA_PROVIDER_IDEMPOTENCY_CONFLICT', 409);
      }
      return { replayed: true, job: await describeFederatedMediaJob(callerId, existing) };
    }

    return maintenance.run('media-input', 'Federated job admission', async () => {
    const { reserved, nextEligibleAt } = gpuReservationState();
    if (reserved) {
      unavailable('The provider GPU is reserved', 'MEDIA_PROVIDER_GPU_RESERVED', 429, {
        retryable: true, nextEligibleAt,
      });
    }
    const queue = activeQueueSnapshot(config, [input.kind]);
    if (!queue.accepting) {
      unavailable('Provider queue is at capacity', 'MEDIA_PROVIDER_BUSY', 429, {
        retryable: true,
        maxQueuedJobs: queue.maxQueuedJobs,
      });
    }

    const pythonPath = await resolveLocalRuntimePythonPath([input.kind]);
    const capabilities = await capabilitiesForKind(input.kind, config, { pythonPath });
    const capability = capabilities.find((candidate) =>
      candidate.engine === input.engine && candidate.modelId === input.modelId,
    );
    if (!capability) {
      unavailable('Requested model is not enabled for federation', 'MEDIA_PROVIDER_MODEL_NOT_ALLOWED', 400);
    }
    if (!capability.ready) {
      unavailable('Requested model is not currently available', 'MEDIA_PROVIDER_MODEL_UNAVAILABLE', 503, {
        reason: capability.unavailableReason,
      });
    }
    if (input.sourceAudio && (!capability.sourceAudio || !input.sourceImage)) {
      unavailable('This model requires negotiated source audio and a source image', 'MEDIA_PROVIDER_INPUT_UNSUPPORTED', 400);
    }
    if (input.sourceAudio && capability.memory?.requiredGb > capability.memory?.freeGb) {
      unavailable('Insufficient free memory for supplied audio generation', 'MEDIA_PROVIDER_BUSY', 429, { retryable: true });
    }
    if (input.kind === 'video') {
      const mode = input.sourceAudio ? 'a2v' : input.lastImage ? 'fflf' : input.sourceImage ? 'image' : 'text';
      if (!resolveVideoSupportedModes(capability._model).includes(mode)) {
        unavailable('Requested model cannot run this conditioning mode', 'MEDIA_PROVIDER_INPUT_UNSUPPORTED', 400);
      }
    }
    if (input.kind === 'image') {
      assertFlux2InputsCompatible(capability._model, {
        hasInitImage: Boolean(input.initImage), referenceCount: input.referenceImages?.length || 0,
      });
    }
    validateFederatedVideoControls(input, capability._model);
    // Lyrics reach a lyric-aware model only. `input.lyrics` is checked for a
    // non-empty string rather than mere presence: a consumer that renders an
    // instrumental take on a lyrical engine sends `''`, and refusing that would
    // break a submission carrying no conditioning at all. Rejecting here rather
    // than dropping the field is the ADR's own rule — a render that silently
    // discards the words is a plausible render of the wrong thing.
    if (input.lyrics && !capability.lyrics) {
      unavailable('Requested model cannot render lyrics', 'MEDIA_PROVIDER_LYRICS_UNSUPPORTED', 400);
    }
    if (input.durationMode === 'auto' && !capability.autoDuration) {
      unavailable('Requested engine does not support automatic duration', 'MEDIA_PROVIDER_AUTO_DURATION_UNSUPPORTED', 400);
    }
    if (input.durationSec !== undefined
      && (input.durationSec < capability.minDurationSec || input.durationSec > capability.maxDurationSec)) {
      unavailable('Requested duration is outside the engine limits', 'MEDIA_PROVIDER_DURATION_UNSUPPORTED', 400, {
        minDurationSec: capability.minDurationSec,
        maxDurationSec: capability.maxDurationSec,
      });
    }

    const inputAssetParams = await resolveSubmissionInputAssets({ callerId, input, capability });
    // A local render may have failed while readiness/assets were being read.
    // Refuse this cohort without transmitting its diagnostic or hold record.
    if (input.kind === 'video' && isVideoModelHeld(capability._model.id, capability._model.runtime)) {
      unavailable('Requested model is not currently available', 'MEDIA_PROVIDER_MODEL_UNAVAILABLE', 503, {
        reason: 'runtime-unavailable',
      });
    }
    // Opportunistic, and only once a submission has actually arrived: a provider
    // nobody sends work to has nothing to sweep, and one that does gets swept on
    // every admission. Never allowed to fail the job it rode in on.
    // Jobs are passed in so the sweep can PIN an in-flight job's conditioning:
    // the TTL alone is a backstop, and a job queued behind a long render can
    // outlive it (imageCleanTmpGc.js records the same lesson for its dir).
    await sweepFederatedMediaAssets({ jobs: [...listJobs(), { status: 'queued', params: inputAssetParams }] }).catch((error) => {
      maintenance.markCurrentUnsettled();
      console.error(`❌ Federated media inbox sweep failed: ${error.message}`);
    });

    const federatedMedia = {
      wireVersion: FEDERATED_MEDIA_WIRE_VERSION,
      callerInstanceId: callerId,
      idempotencyKey,
      requestHash,
    };
    let audioUpload = null;
    if (inputAssetParams.audioFilePath) {
      audioUpload = join(PATHS.uploads, `federated-audio-${randomUUID()}.wav`);
      const bytes = await readFile(inputAssetParams.audioFilePath);
      if (sha256Text(bytes) !== input.audioConditioning.clipSha256) unavailable('Audio changed before admission', 'MEDIA_PROVIDER_ASSET_INTEGRITY', 400);
      await ensureDir(PATHS.uploads);
      // This UUID path is unpublished until enqueue succeeds. An exclusive
      // write owns even a partial file, allowing admission to settle cleanup
      // without a shared atomic-write helper's unknown temporary sibling.
      await writeFile(audioUpload, bytes, { flag: 'wx', mode: 0o600 }).catch(async (error) => {
        if (error.code !== 'EEXIST') await discardSourceAudioWindow(audioUpload);
        throw error;
      });
      inputAssetParams.audioFilePath = audioUpload;
    }
    const queued = await enqueueJob({
      kind: input.kind,
      owner: jobOwner(callerId),
      params: buildQueueParams(input, capability, federatedMedia, inputAssetParams),
    }).catch(async (error) => {
      if (audioUpload) await discardSourceAudioWindow(audioUpload);
      // The shared queue's own pending ceiling (#8326) is the same capacity
      // refusal as the provider bound above; answer in the wire's vocabulary so
      // the consumer retries later instead of seeing a local queue code.
      if (error?.code === MEDIA_QUEUE_FULL) {
        unavailable('Provider queue is at capacity', 'MEDIA_PROVIDER_BUSY', 429, { retryable: true });
      }
      throw error;
    });
    return {
      replayed: false,
      job: await describeFederatedMediaJob(callerId, queued.jobId),
    };
    });
  });
}

// Per-kind mapping from the validated wire submission to the *local*
// mediaJobQueue params the matching runner module expects — audio's shape
// (engine/modelId/prompt/lyrics/duration) already matched generateMusic's
// contract; image/video map onto imageGen/local.js's generateImage and
// videoGen/local.js's generateVideo signatures. Omitting `mode` from the
// image/video params keeps the queue's dispatcher on the local runner (see
// getGenModuleForJob in mediaJobQueue/index.js): only the cloud-CLI modes
// (codex/grok/agy) need an explicit mode, and those aren't federatable here.
function buildQueueParams(input, capability, federatedMedia, inputAssetParams = {}) {
  if (input.kind === 'audio') {
    return {
      prompt: input.prompt,
      lyrics: input.lyrics,
      engine: input.engine,
      modelId: input.modelId,
      ...(capability._model?.userAdded ? { repo: capability._model.repo } : {}),
      ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
      ...(input.durationMode ? { durationMode: input.durationMode } : {}),
      federatedMedia,
    };
  }
  const shared = {
    pythonPath: capability._pythonPath,
    prompt: input.prompt,
    modelId: input.modelId,
    ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
    ...(input.steps !== undefined ? { steps: input.steps } : {}),
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
    federatedMedia,
  };
  if (input.kind === 'image') {
    return {
      ...shared,
      ...(input.guidance !== undefined ? { guidance: input.guidance } : {}),
      ...inputAssetParams,
      ...(input.initImageStrength !== undefined && inputAssetParams.initImagePath
        ? { initImageStrength: input.initImageStrength }
        : {}),
    };
  }
  // video — videoGen/local.js's generateVideo takes `guidanceScale`, not
  // `guidance` (image's field name).
  return {
    ...shared,
    ...(input.numFrames !== undefined ? { numFrames: input.numFrames } : {}),
    ...(input.fps !== undefined ? { fps: input.fps } : {}),
    ...(input.guidance !== undefined ? { guidanceScale: input.guidance } : {}),
    ...inputAssetParams,
    // `mode` is normally omitted so the queue's dispatcher keeps this on the
    // LOCAL runner (only the cloud-CLI modes need an explicit one). A
    // conditioned render must name its pipeline anyway: generateVideo infers
    // `image` from a bare sourceImagePath, but first-last-frame has to be
    // explicit or the end frame is silently dropped and the clip comes back as
    // a plain image-to-video. 'image'/'fflf' are pipeline semantics, not
    // backend tokens, so neither diverts the dispatcher off the local runner.
    ...(input.audioConditioning ? { audioConditioning: input.audioConditioning, audioStartSec: 0, disableAudio: true } : {}),
    ...(inputAssetParams.audioFilePath ? { mode: 'a2v' } : inputAssetParams.lastImagePath
      ? { mode: 'fflf' }
      : inputAssetParams.sourceImagePath ? { mode: 'image' } : {}),
  };
}

export async function cancelFederatedMediaJob(callerId, jobId) {
  lookupCallerJob(callerId, jobId);
  const outcome = await cancelJob(jobId);
  if (!outcome.ok) {
    unavailable(outcome.error || 'Provider job cannot be canceled', outcome.code === 'ALREADY_TERMINAL'
      ? 'MEDIA_PROVIDER_JOB_TERMINAL'
      : 'MEDIA_PROVIDER_JOB_NOT_FOUND', outcome.code === 'ALREADY_TERMINAL' ? 409 : 404);
  }
  return describeFederatedMediaJob(callerId, jobId);
}

export async function getFederatedMediaResult(callerId, jobId) {
  const job = lookupCallerJob(callerId, jobId);
  if (job.status !== 'completed') {
    unavailable('Provider result is not ready', 'MEDIA_PROVIDER_RESULT_NOT_READY', 409);
  }
  return describeResult(job);
}

export function __resetFederatedMediaProviderForTests() {
  resultHashCache.clear();
}
