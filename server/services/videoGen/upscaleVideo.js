/** Non-destructive 2x upscaling for video-history items. */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { discardUnpublishedVideo } from './generateVideoHelpers.js';

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isValidVideoHistoryId } from '../../lib/video/videoHistoryReadValidation.js';
import { PATHS, copyFileGuarded, unlinkGuarded } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  findFfmpeg, safeUnder, generateThumbnail, upscaleVideo2x,
  probeVideoStreamInfo, probeFrameCount, probeVideoDuration, hasAudioStream,
} from '../../lib/ffmpeg.js';
import {
  FFMPEG_MISSING_MESSAGE, ffmpegPrerequisiteError, ffmpegTransformError, requireFfmpeg,
} from '../../lib/ffmpeg/missing.js';
import { loadHistory, mutateVideoHistory } from './history.js';
import { omitDerivedRenderFields, renderTimingFields } from '../../lib/renderTiming.js';
import {
  resolveIcLoraWeightByKey, icLoraSpecByKey, icLoraWeightKey, readIcLoraReferenceDownscaleFactor,
} from '../../lib/icLoraWeights.js';
import { getVideoModels } from '../../lib/mediaModels.js';
import { inspectModelCache } from '../../lib/hfCache.js';
import { BYOV_RUNTIME_INFO, isByovRuntimeInstalled } from './runtimes.js';
import {
  UPSCALE_METHODS, DEFAULT_UPSCALE_METHOD, DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION,
  UPSCALE_SCALE, LANCZOS_RUNTIME_ID, FAL_SEEDVR2_RUNTIME_ID, FAL_SEEDVR2_MODEL_ID,
  LTX_UPSCALE_WEIGHT_KEY, ltxUpscaleRuntimeId, ltxUpscaleBaseModelId,
  planLtxAlignment, planTargetDimensions, estimateFalSeedvr2CostUsd, DEFAULT_REALESRGAN_MODEL,
} from './upscalePlan.js';
import { describeRealesrganRuntime } from './realesrganRuntime.js';
import { getSettings } from '../settings.js';
import { resolveFalApiKey } from '../falQueue.js';

export * from './upscalePlan.js';


// Normalize the options bag. Every pre-#6509 caller passes a bare id, so an
// absent bag and an absent `method` both mean Lanczos — the historical
// behavior — rather than an error.
const resolveMethod = (options) => {
  const method = options?.method ?? DEFAULT_UPSCALE_METHOD;
  if (!UPSCALE_METHODS.includes(method)) {
    throw new ServerError(
      `Unknown upscale method '${method}' (expected one of: ${UPSCALE_METHODS.join(', ')})`,
      { status: 400, code: 'VALIDATION_ERROR' },
    );
  }
  return method;
};

// Shared id-validate → load → find. Rendered clips use UUIDs; shared-gallery
// uploads use their `upload-<uuid8>` filename stem as the id. Keep the strict
// UUID check for render ids while allowing the upload producer's documented id
// shape. Validating the arg first surfaces a clean 400 even if the history file
// happens to contain a record with a malformed id, and it short-circuits the
// loadHistory I/O for obviously-bogus requests.
export const resolveHistoryItem = async (historyId) => {
  if (!isValidVideoHistoryId(historyId)) {
    throw new ServerError('Invalid history id', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const history = await loadHistory();
  const item = history.find((h) => h.id === historyId);
  if (!item) throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });
  return item;
};

export const resolveSourcePath = (item) => {
  const sourcePath = safeUnder(PATHS.videos, item.filename);
  if (!sourcePath) throw new ServerError('Invalid video filename', { status: 400, code: 'VALIDATION_ERROR' });
  if (!existsSync(sourcePath)) throw new ServerError('Video file not found on disk', { status: 404, code: 'NOT_FOUND' });
  return sourcePath;
};

// The BYOV runtime that would carry a generative upscale on this host, plus
// whether it is actually present. `isByovRuntimeInstalled` is a filesystem
// check, NOT the import probe — the plan endpoint must stay read-only and cheap,
// and "the venv exists" is the honest answer to "does this machine have a
// supported backend" at disclosure time.
const describeLtxRuntime = async () => {
  const id = ltxUpscaleRuntimeId();
  if (!id) {
    return { id: null, label: null, supported: false, installed: false, reason: `No generative upscale backend exists for ${process.platform}.` };
  }
  const installed = await isByovRuntimeInstalled(id);
  const label = BYOV_RUNTIME_INFO[id]?.label || id;
  return {
    id,
    label,
    supported: true,
    installed,
    reason: installed ? null : `The ${label} runtime is not installed on this machine.`,
  };
};

// Cache-only adapter lookup (#6508). `resolveIcLoraWeightByKey` reads the local
// HF cache and, for this `requiresPreDownload` spec, returns `path: null`
// instead of falling back to a repo id — so this never triggers a download,
// which #6502 forbids anywhere outside the explicit action.
const describeLtxAdapter = async () => {
  const spec = icLoraSpecByKey(LTX_UPSCALE_WEIGHT_KEY);
  const resolved = await resolveIcLoraWeightByKey(LTX_UPSCALE_WEIGHT_KEY);
  // Read off the downloaded file when there is one (#6512), so a re-pinned
  // weight is measured rather than trusted; `measured` keeps the registry's
  // declared value apart from the one this install's file actually carries.
  const { factor, measured } = await readIcLoraReferenceDownscaleFactor(spec);
  return {
    key: icLoraWeightKey(spec),
    label: spec?.label ?? null,
    repo: spec?.repo ?? null,
    filename: spec?.filename ?? null,
    sizeBytes: spec?.sizeBytes ?? null,
    gated: spec?.gated === true,
    cached: resolved?.cached === true,
    referenceDownscaleFactor: factor,
    referenceDownscaleMeasured: measured,
  };
};

// The pinned base checkpoint the backend renders against (#6512). It is a
// THIRD readiness axis alongside the runtime and the adapter: a host can have
// the venv and the 327 MB adapter and still be missing the ~68 GB pack, and
// without this the drawer would show a ready button for a job that dies minutes
// later. Cache-only by construction — `inspectModelCache` reads the local HF
// cache and never fetches, which is what keeps the plan endpoint read-only.
//
// The HOST is a fourth axis (#6537), and the only one no download can satisfy:
// the registry declares what a pack needs of the machine (`ltx25_cuda_distilled`
// asks for 64 GB of system memory), and a host below that floor cannot run it
// for an upscale either — an upscale renders at twice the source's linear
// dimensions, so it sits strictly ABOVE a plain render's peak. Without it the
// plain render is refused up front with a stated reason while the upscale queues
// a GPU job that dies seconds later inside the runtime's own loader, which is
// exactly the "ready button for a job that dies minutes later" this axis exists
// to prevent. Found on a 32 GB / RTX 3090 Windows host, where the pack's 26 GB
// text encoder cannot be mapped a second time and both LTX-2.5 CUDA runners die
// identically in `ltx_core`'s safetensors loader.
//
// The plan reports the server's `hardwareCompatibility` ANNOTATION rather than a
// flattened boolean, exactly as every other model payload does, so the consumers
// (`enqueueLtxUpscale`, the drawer) share one predicate — `isHardwareCompatible`
// — instead of each re-deriving the tri-state rule. It stays independent of
// `cached`: a pack can be fully downloaded onto a host that cannot run it, and
// reporting that as "not downloaded" would send someone to re-fetch 72 GB that
// is already on disk.
const describeLtxBaseModel = async (runtimeId) => {
  const id = ltxUpscaleBaseModelId(runtimeId);
  const model = id ? getVideoModels().find((m) => m.id === id) || null : null;
  if (!model) {
    // A registry gap is a configuration problem, not a statement about the host,
    // so it carries NO hardware verdict — an absent annotation stays compatible
    // and the existing `cached: false` refusal (UPSCALE_BASE_MODEL_UNRESOLVED)
    // remains the accurate one.
    return {
      id, name: null, repo: null, revision: null, path: null, cached: false,
      hardwareCompatibility: null,
      reason: `No base LTX-2.5 checkpoint is registered for the ${runtimeId || 'unknown'} backend.`,
    };
  }
  const cache = await inspectModelCache(model.repo, { revision: model.revision || undefined });
  const cached = !!(cache.cached && cache.snapshotPath);
  return {
    id: model.id,
    name: model.name,
    repo: model.repo,
    revision: model.revision ?? null,
    // The resolved snapshot directory the runner is handed as `--model`. Null
    // until it is cached, so a caller cannot mistake "not downloaded" for a
    // path that happens to be missing on disk.
    path: cached ? cache.snapshotPath : null,
    cached,
    hardwareCompatibility: model.hardwareCompatibility ?? null,
    reason: cached ? null : `${model.name} is not downloaded — download or repair it in Video Gen.`,
  };
};

const describeLanczosRuntime = async () => {
  try {
    requireFfmpeg(await findFfmpeg({ requiredEncoder: 'libx264' }));
    return { id: LANCZOS_RUNTIME_ID, label: 'ffmpeg (Lanczos)', supported: true, installed: true, reason: null };
  } catch (err) {
    return {
      id: LANCZOS_RUNTIME_ID,
      label: 'ffmpeg (Lanczos)',
      supported: true,
      installed: false,
      reason: err?.message || FFMPEG_MISSING_MESSAGE,
    };
  }
};

/**
 * Everything the user must see BEFORE submitting an upscale (#6509).
 *
 * Read-only by construction: it probes the source with ffprobe, reads the HF
 * cache, and stats a venv path. It queues no job and downloads nothing — the
 * explicit upscale action is the only thing allowed to do either.
 */
export async function planUpscaleHistoryItem(historyId, options = {}) {
  const method = resolveMethod(options);
  const item = await resolveHistoryItem(historyId);
  const alreadyUpscaled = !!item.upscaledFrom;
  const sourcePath = resolveSourcePath(item);

  const [stream, durationSeconds, audio] = await Promise.all([
    probeVideoStreamInfo(sourcePath),
    probeVideoDuration(sourcePath),
    hasAudioStream(sourcePath),
  ]);
  // The header frame count is absent on plenty of containers; fall back to the
  // decode-counting probe rather than reporting "unknown" for a file we can
  // measure. Kept out of the parallel batch above because that fallback can pay
  // for a full decode pass, and most sources never need it. Still nullable when
  // both paths fail.
  const frameCount = stream.frameCount ?? await probeFrameCount(sourcePath);
  const source = {
    width: stream.width,
    height: stream.height,
    fps: stream.fps,
    frameCount,
    durationSeconds,
    hasAudio: audio,
  };

  const targetResolution = method === 'fal-seedvr2' ? (options?.targetResolution || DEFAULT_FAL_SEEDVR2_TARGET_RESOLUTION) : null;
  const alignment = method === 'ltx' ? planLtxAlignment(source) : null;
  const target = planTargetDimensions({ method, ...source, alignment, targetResolution });
  const falConfigured = method === 'fal-seedvr2' ? Boolean(resolveFalApiKey(await getSettings())) : false;
  const describeRuntime = async () => {
    if (method === 'ltx') return describeLtxRuntime();
    // Stats files and reads the install receipt only — no spawn, no download (#19985).
    if (method === 'realesrgan') return describeRealesrganRuntime(options?.realesrganModel || DEFAULT_REALESRGAN_MODEL);
    if (method === 'fal-seedvr2') {
      return {
        id: FAL_SEEDVR2_RUNTIME_ID,
        label: 'fal.ai SeedVR2',
        supported: true,
        installed: falConfigured,
        reason: falConfigured ? null : 'Configure FAL_KEY in Settings → Credentials to use fal.ai SeedVR2 upscaling.',
      };
    }
    return describeLanczosRuntime();
  };
  const runtime = await describeRuntime();
  const [adapter, baseModel] = method === 'ltx'
    ? await Promise.all([describeLtxAdapter(), describeLtxBaseModel(runtime.id)])
    : [null, null];

  return {
    id: item.id,
    method,
    scale: UPSCALE_SCALE,
    alreadyUpscaled,
    source,
    target,
    alignment,
    runtime,
    adapter,
    baseModel,
    ...(method === 'fal-seedvr2' ? {
      modelId: FAL_SEEDVR2_MODEL_ID,
      targetResolution,
      estimatedCostUsd: estimateFalSeedvr2CostUsd(target),
    } : {}),
  };
}

// 2× upscale of an existing history item. Writes the upscaled clip to a new
// file (never overwrites the original) and inserts a new history entry pointing
// at it, so the user gets both versions side-by-side in the gallery. Doubles
// width and height; aspect-ratio is preserved exactly.
//
// `options.method` selects the pass: `'lanczos'` (the default, and what every
// pre-#6509 caller gets by omitting the bag) runs the historical ffmpeg filter
// inline. `'ltx'`, `'fal-seedvr2'` and `'realesrgan'` belong to the queued dispatch paths
// (upscaleJob.js / falUpscaleJob.js / realesrganUpscaleJob.js) and are refused here rather than silently falling back.
//
// Returns the new history entry on success; throws ServerError on any
// missing-input / ffmpeg / file-system failure so the route can map it to
// a clean HTTP status.
export async function upscaleHistoryItem(historyId, options = {}) {
  const method = resolveMethod(options);
  const item = await resolveHistoryItem(historyId);
  if (item.upscaledFrom) {
    throw new ServerError('Cannot upscale an already-upscaled video', { status: 400, code: 'ALREADY_UPSCALED' });
  }
  if (method !== 'lanczos') {
    throw new ServerError(
      'Generative upscale runs through the media job queue — submit it with its queue helper, not the inline pass.',
      { status: 400, code: 'UPSCALE_METHOD_NOT_INLINE' },
    );
  }
  const sourcePath = resolveSourcePath(item);
  try {
    requireFfmpeg(await findFfmpeg({ requiredEncoder: 'libx264' }));
  } catch (err) {
    throw ffmpegPrerequisiteError(err);
  }

  const newId = randomUUID();
  const newFilename = `${newId}.mp4`;
  const newPath = join(PATHS.videos, newFilename);
  // Wall-clock timing (#5878) for the pass the user actually waits through. An
  // upscale gets its own gallery card, so the ffmpeg pass is a real cost worth
  // reporting rather than leaving blank.
  const renderStartedAtMs = Date.now();
  // Copy first, then upscale-in-place — keeps the upscaler's atomic-rename
  // contract intact and means a mid-process kill leaves the source clip
  // untouched.
  await copyFileGuarded(sourcePath, newPath);
  console.log(`🔍 Upscaling video [${historyId.slice(0, 8)} → ${newId.slice(0, 8)}]: 2× ${method}`);
  const result = await upscaleVideo2x(newPath);
  if (!result.ok) {
    await unlinkGuarded(newPath).catch(() => {});
    throw ffmpegTransformError('Upscale failed', result);
  }
  return withBackupAssetPublication(async () => {
    let committed = false;
    try {
      const thumbnail = await generateThumbnail(newPath, newId);
      // Build the new history entry from the original, but bump dimensions and
      // tag with `upscaledFrom: <id>` + a reusable suffix on the prompt so the
      // gallery row reads as "<original prompt> (2×)".
      const newEntry = {
        // Strip before the spread rather than relying on the override below to win:
        // `renderTimingFields` reports `{}` when it can't measure the span, and an
        // override that contributes no keys would silently leave the SOURCE render's
        // duration on a row that only ran an ffmpeg pass.
        ...omitDerivedRenderFields(item),
        id: newId,
        filename: newFilename,
        width: (Number(item.width) || 0) * UPSCALE_SCALE,
        height: (Number(item.height) || 0) * UPSCALE_SCALE,
        thumbnail,
        createdAt: new Date().toISOString(),
        upscaledFrom: item.id,
        // Provenance (#6509): Lanczos is deterministic and seedless, and runs as an
        // ffmpeg filter rather than on a BYOV runtime. Recording both explicitly
        // keeps `upscaleMethod`/`upscaleRuntime` non-null on every upscaled row, so
        // a reader never has to infer "the old one" from an absent key once the
        // generative method starts writing its own.
        upscaleMethod: method,
        upscaleRuntime: LANCZOS_RUNTIME_ID,
        prompt: item.prompt ? `${item.prompt} (2×)` : '(upscaled 2×)',
        // Drop hidden so the upscaled version surfaces in the visible gallery
        // even when the source clip was hidden.
        hidden: false,
        ...renderTimingFields(renderStartedAtMs),
      };
      // Serialized append (re-reads inside the mutator) so a concurrent
      // download/render write can't drop the upscaled entry.
      await mutateVideoHistory((history) => { history.unshift(newEntry); return history; });
      committed = true;
      console.log(`✅ Upscaled [${newId.slice(0, 8)}]: ${newFilename} (${newEntry.width}×${newEntry.height})`);
      return newEntry;
    } catch (error) {
      if (!committed) await discardUnpublishedVideo({ jobId: newId, outputPath: newPath });
      throw error;
    }
  }, {
    timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
    onWait: () => console.log(`⏸️ Lanczos upscale [${newId.slice(0, 8)}] waiting for the backup to finish before saving`),
  });
}
