/**
 * Music Video scene i2v-clip attach hook (issue #1760, Phase 1).
 *
 * Subscribes to mediaJobEvents and, for each completed VIDEO job that carries
 * `params.musicVideo`, appends the resulting history id to that project scene's
 * immutable takes (#8965) — server-side, independent of any mounted client. The
 * take becomes the scene's `videoHistoryId` only while that slot is still
 * unselected. An explicitly requested upscale can replace its source clip. This is the
 * i2v counterpart to the Phase 1b reference-frame hook
 * (`musicVideoSceneImageHook`): a scene's video is generated from its chosen
 * reference frame via the video route's `image` (i2v) mode, and a long local/
 * Codex render that completes after the director navigated away, refreshed, or
 * moved on still lands on the scene (otherwise the clip reaches the video history
 * but the scene link is lost).
 *
 * Video jobs always ride the mediaJobQueue this hook listens to (there is no
 * synchronous video lane), so — unlike the image hook — there's no inline-attach
 * fallback; every scene clip lands through here.
 *
 * The video history record's id IS the job id (videoGen/local.js: meta.id =
 * jobId), and the `videoGenEvents` 'completed' payload the queue stores as
 * `job.result` carries it as `generationId`. `extractResult` reads
 * `job.result.generationId` and falls back to `job.id` so a runtime that doesn't
 * echo the field still attaches the right clip.
 *
 * The shared completion-hook scaffold (tag-decode, per-project serialization,
 * best-effort error handling, idempotent init/reset) lives in `createMediaJobImageHook` (#1791) — generalized to the video
 * `kind` in #1760 Phase 1. This file is just the music-video-video config,
 * structurally identical to its scene-image sibling. Mounted once at server boot
 * from server/index.js (after the media job queue is running).
 */

import { createMediaJobImageHook } from './mediaJobImageHook.js';
import { basename } from 'node:path';
import { appendSceneTakes } from './musicVideo/projects/projects.js';
import { musicVideoEvents } from './musicVideo/events.js';
import { recordSceneLastFailure } from './musicVideo/sceneFailure.js';
import { alignPerformanceInstruction } from './musicVideo/takeAudioAlignment.js';
import { getHistoryItem } from './videoGen/history.js';
import { clipTravelOf } from './videoGen/clipTravel.js';
import { PATHS } from '../lib/fileUtils.js';
import { extendTakeInPointFrames } from '../lib/musicVideo/musicVideoSequenceTake.js';
import { storyboardFirstFrameFile } from '../lib/storyboard/storyboardGuidance.js';
import { safeUnder } from '../lib/ffmpeg.js';

// #11210: a provider that pads the clip's start (fal OmniHuman) would sing
// late at the planned in-point; the clip's own audio says where the song is.
async function alignedShotInstruction(instruction, videoHistoryId) {
  if (instruction?.shotMode !== 'performance') return instruction ?? null;
  const entry = await getHistoryItem(videoHistoryId).catch(() => null);
  const clipPath = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
  const aligned = await alignPerformanceInstruction(instruction, clipPath).catch((err) => {
    console.warn(`⚠️ music-video take ${videoHistoryId.slice(0, 8)}: could not align its audio to the song: ${err.message}`);
    return instruction;
  });
  if (aligned.alignment?.offsetSec) console.log(`🎤 music-video take ${videoHistoryId.slice(0, 8)} aligned to the song: speech starts ${aligned.alignment.offsetSec.toFixed(3)}s into the clip (r=${aligned.alignment.correlation})`);
  return aligned;
}

// #24585: how far the delivered clip fell short of its request, copied from its history entry onto the take.
async function clipDeliveryShortfall(videoHistoryId) {
  const entry = await getHistoryItem(videoHistoryId).catch(() => null);
  return entry?.deliveryShortfall ?? null;
}

// #16150: a hosted extension lands as an unselected child take. Whether fal returned the extension alone or
// the source joined with it is read off the delivered length, which sets the in-point of the new footage.
async function extendRecord(extend, videoHistoryId) {
  if (!extend?.parentTakeId) return null;
  // Seedance output has already been verified and trimmed to the new interval by the fal adapter.
  if (extend.direction) return { parentTakeId: extend.parentTakeId, direction: extend.direction, offsetFrames: 0 };
  const entry = await getHistoryItem(videoHistoryId).catch(() => null);
  return { parentTakeId: extend.parentTakeId, offsetFrames: extendTakeInPointFrames({ deliveredSec: entry?.durationSec, extensionSec: extend.extensionSec }) };
}

const hook = createMediaJobImageHook({
  label: 'music-video scene-video',
  initLog: '🎬 Music Video scene-video hook initialized',
  kind: ['video', 'video-upscale', 'video-erase'],
  tagKey: 'musicVideo',
  // History id = the completed video job's id (or `result.id` for derived video jobs,
  // which mint a new history id distinct from the queue job id).
  extractResult: (job) => {
    const videoHistoryId = (job.kind === 'video-upscale' || job.kind === 'video-erase')
      ? job.result?.id
      : job.result?.generationId || job.id;
    return typeof videoHistoryId === 'string' && videoHistoryId ? { videoHistoryId } : null;
  },
  // Require both ids; the tag is otherwise ambiguous about which scene to file.
  identify: (tag) => (tag?.projectId && tag.sceneId
    ? { projectId: tag.projectId, sceneId: tag.sceneId }
    : null),
  // Serialize per PROJECT: two scene clips for the same project completing close
  // together would otherwise both load→modify→save the one project record (file
  // backend) and the later write would clobber the earlier scene's
  // `videoHistoryId`. Different projects still attach concurrently.
  serializeKey: ({ projectId }) => projectId,
  // Keep every out-of-order clip as a take. A requested upscale may replace only its source.
  describe: ({ projectId, sceneId }) => `${projectId}/${sceneId}`,
  // A deleted project/scene 404s here, so a late completion can't resurrect it.
  attach: async ({ projectId, sceneId, videoHistoryId, job }) => {
    // #25030: which way the clip travels, measured once here so the take carries it (null when unreadable).
    const clipTravel = await clipTravelOf(videoHistoryId);
    if (job.kind === 'video-upscale' && job.params.musicVideo?.selectOnComplete) {
      return appendSceneTakes(projectId, sceneId, [{
        kind: 'video', assetId: videoHistoryId, source: 'generated', provider: 'portos',
        upscaledFrom: job.params.historyId, tier: 'final', jobId: job.id, clipTravel,
        costUsd: job.params.musicVideoCostUsd, costModelId: job.params.musicVideoCostModelId,
      }]);
    }
    if (job.kind === 'video-erase') {
      return appendSceneTakes(projectId, sceneId, [{
        kind: 'video', assetId: videoHistoryId, source: 'generated', provider: 'portos',
        erasedFrom: job.params.historyId, tier: 'final', jobId: job.id, clipTravel,
        prompt: typeof job.params?.prompt === 'string' ? job.params.prompt : null,
        autoSelect: Boolean(job.params.musicVideo?.selectOnComplete),
        costUsd: job.params.musicVideoCostUsd ?? null, costModelId: job.params.musicVideoCostModelId ?? null,
      }]);
    }
    if (job.params?.refinement) {
      return appendSceneTakes(projectId, sceneId, [{
        kind: 'video', assetId: videoHistoryId, source: 'generated', provider: job.params.mode,
        jobId: job.id, prompt: job.params.prompt, autoSelect: false,
        deliveryShortfall: await clipDeliveryShortfall(videoHistoryId), clipTravel,
        costUsd: job.params.musicVideoCostUsd ?? null, costModelId: job.params.musicVideoCostModelId ?? null,
      }]);
    }
    const firstFrame = storyboardFirstFrameFile(job.result);
    const extend = await extendRecord(job.params?.musicVideoExtend, videoHistoryId);
    return appendSceneTakes(projectId, sceneId, [
    // A clip rendered from a storyboard panel files the first frame it was animated
    // from as a still take too (a new take fills only an empty slot).
    ...(firstFrame ? [{ kind: 'image', assetId: firstFrame, source: 'generated', provider: 'portos',
      jobId: typeof job.id === 'string' ? job.id : null, prompt: typeof job.params?.prompt === 'string' ? job.params.prompt : null }] : []),
    {
    kind: 'video',
    assetId: videoHistoryId,
    source: 'generated',
    provider: 'portos',
    jobId: typeof job.id === 'string' ? job.id : null,
    prompt: typeof job.params?.prompt === 'string' ? job.params.prompt : null,
    deliveryShortfall: await clipDeliveryShortfall(videoHistoryId),
    clipTravel,
    // The frame this clip was generated from — a basename only; job params
    // carry the server's absolute path, which never belongs on a synced record.
    sourceImageId: firstFrame || job.params?.musicVideoDependencies?.references?.find(ref => ref.role === 'plate')?.assetId || (typeof job.params?.sourceImagePath === 'string' ? basename(job.params.sourceImagePath) : null),
    // #8977: a performance take keeps the immutable record of the song slice,
    // edit in/out points and capability it was generated against — the
    // renderer places the take by it, so a later retime can't misalign lips.
    shotInstruction: await alignedShotInstruction(job.params?.shotInstruction, videoHistoryId),
    dependencies: job.params?.musicVideoDependencies ?? null,
    // The character references the clip was sent (#16473); absent for a clip sent none.
    ...(job.params?.musicVideoCastInputs ? { castInputs: job.params.musicVideoCastInputs } : {}),
    // Cast guide catalog data is outside the project snapshot. Keep a take
    // that used an untracked guide as a candidate until a director selects it.
    ...(extend ? { extend } : {}),
    // An extension is a candidate until the director picks it.
    autoSelect: !extend && !job.params?.musicVideoDependencies?.references?.some((ref) => ref.role === 'clipReferences' && ref.untrackedCastGuides),
    // #10157: the estimate this clip was priced at; a revision-tagged job is
    // an auto-review generation, the rest are manual takes.
    costUsd: job.params?.musicVideoCostUsd ?? null,
    costModelId: job.params?.musicVideoCostModelId ?? null,
    spendKind: job.params?.musicVideo?.revisionId ? 'autoReview' : 'manual',
    // #16136: the shot card's Render draft / Render final.
    tier: job.params?.musicVideo?.tier ?? null,
  }]);
  },
  onAttached: ({ projectId, sceneId, videoHistoryId }, { scene, appended }) => {
    const still = appended.find((take) => take.kind === 'image');
    if (still) {
      musicVideoEvents.emit('scene-image', {
        projectId, sceneId, referenceImageId: scene.referenceImageId ?? null, endImageId: scene.endImageId ?? null,
        takes: scene.takes, lastFailure: scene.lastFailure ?? null, takeId: still.takeId,
      });
    }
    musicVideoEvents.emit('scene-video', {
      projectId,
      sceneId,
      videoHistoryId: scene.videoHistoryId ?? null,
      takes: scene.takes,
      // A landed clip retires this lane's recorded failure (takes.js).
      lastFailure: scene.lastFailure ?? null,
      takeId: appended.find((take) => take.kind === 'video')?.takeId ?? null,
    });
    console.log(`🎬 music-video scene clip take ${projectId.slice(0, 8)}/${sceneId} ← ${videoHistoryId.slice(0, 8)}`);
  },
  // A render that FAILED (a cancel is not a failure) is recorded on the scene
  // so the board can say which scene failed and why, including after a reload.
  onTerminal: (ctx, status, job) => job.kind === 'video-upscale' && job.params?.musicVideo?.selectOnComplete
    ? null : recordSceneLastFailure(ctx, status, job, 'video'),
});

export function initMusicVideoSceneVideoHook() {
  hook.init();
}

// Test-only reset so suites that re-init can do so cleanly.
export const __testing = hook.__testing;
