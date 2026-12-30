/**
 * Music Video — per-shot final-look clip preview for the shot editor.
 *
 * Serves the exact timed clip for a shot (from its offset frame through the end
 * of its timeline span, with the final film look, color match and effects
 * applied) straight from whatever the final render already cached:
 *
 * - `composed` mode: reuses the shot's cached segment from `shotSegment*.js`.
 * - `document` / other modes: extracts and caches the shot's frame-accurate
 *   span from the cached final render (`project.renderHistoryId`), reporting
 *   whether this specific shot has been edited since that render.
 * - On-demand `renderShotFinalPreview`: renders just this shot's fresh final
 *   preview (`composed` segment or `document` single-shot window) so edits to
 *   film look, offset or timing can be checked without a full video re-render.
 *
 * Storage: `ephemeral-file` under `data/music-video-segments/<projectId>/`
 * (`shot-preview-<hash>.mp4`), machine-local, backup-excluded and cleaned up
 * with the project or explicit render cleanup.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { findFfmpeg, runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { isPreMusicShot } from '../../../lib/musicVideo/musicVideoColdOpen.js';
import { captureMusicVideoEvidence, musicVideoDependencyChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { resolveRenderVideoFile } from '../render/finalRenderFile.js';
import { requireProject } from '../requireProject.js';
import { shotSegmentDir } from '../render/shotSegmentPaths.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';

const SHOT_PREVIEW_VERSION = 1;
const DEFAULT_FPS = 24;
const PRE_SEEK_MARGIN_SEC = 2;
const SLICE_ENCODE_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p'];

const inFlight = new Map();

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

const previewUrl = (projectId, name) => `/api/music-video/${encodeURIComponent(projectId)}/shot-renders/${encodeURIComponent(name)}`;

const offsetFramesOf = (scene) => (Number.isInteger(scene?.offsetFrames) ? scene.offsetFrames : 0);

const hasTimedSongSpan = (scene) => Boolean(
  scene && !isPreMusicShot(scene)
  && Number.isFinite(scene.startSec) && scene.startSec >= 0
  && Number.isFinite(scene.endSec) && scene.endSec > scene.startSec,
);

const PROJECT_WIDE_ROLES = new Set(['finish', 'composition', 'song', 'unknown']);

function shotRenderStaleness(project, sceneId) {
  const changes = musicVideoDependencyChanges(project, project.renderDependencies);
  const relevant = changes.filter((change) => change.sceneId === sceneId || PROJECT_WIDE_ROLES.has(change.role));
  return {
    stale: relevant.length > 0,
    staleReasons: [...new Set(relevant.map((change) => change.reason).filter(Boolean))],
  };
}

function documentFreshPreviewKey(project, scene) {
  return hash({
    v: SHOT_PREVIEW_VERSION,
    mode: 'document',
    sceneId: scene.sceneId,
    evidence: captureMusicVideoEvidence(project, {
      sceneIds: [scene.sceneId],
      startSec: scene.startSec,
      endSec: scene.endSec,
      composition: true,
      clipFrames: false,
    }),
  });
}

function runDeduped(targetPath, work) {
  let pending = inFlight.get(targetPath);
  if (!pending) {
    pending = Promise.resolve().then(work).finally(() => {
      if (inFlight.get(targetPath) === pending) inFlight.delete(targetPath);
    });
    inFlight.set(targetPath, pending);
  }
  return pending;
}

async function extractFinalRenderSlice({ finalPath, sliceStart, sliceDuration, targetPath, signal }) {
  if (existsSync(targetPath)) return targetPath;
  return runDeduped(targetPath, async () => {
    if (existsSync(targetPath)) return targetPath;
    const ffmpeg = requireFfmpeg(await findFfmpeg());
    await mkdir(join(targetPath, '..'), { recursive: true });
    const partial = `${targetPath}.${randomUUID()}.partial.mp4`;
    const preSeek = Math.max(0, sliceStart - PRE_SEEK_MARGIN_SEC);
    const postSeek = sliceStart - preSeek;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      ...(preSeek > 0 ? ['-ss', preSeek.toFixed(6)] : []),
      '-i', finalPath,
      ...(postSeek > 0 ? ['-ss', postSeek.toFixed(6)] : []),
      '-t', sliceDuration.toFixed(6),
      '-map', '0:v:0', '-an',
      ...SLICE_ENCODE_ARGS,
      '-movflags', '+faststart',
      '-y', partial,
    ];
    try {
      const result = await runFfmpegProcess({ bin: ffmpeg, args, signal, timeoutMs: 120000 });
      signal?.throwIfAborted();
      if (!result.ok) throw new ServerError(`Could not extract shot preview: ${result.reason}`, { status: 500, code: 'SHOT_PREVIEW_EXTRACT_FAILED' });
      await rename(partial, targetPath);
      return targetPath;
    } catch (err) {
      await rm(partial, { force: true }).catch(() => {});
      throw err;
    }
  });
}

async function loadProjectAndScene(projectId, sceneId) {
  const project = await requireProject(projectId);
  const scene = (project.scenes || []).find((item) => item?.sceneId === sceneId);
  if (!scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  return { project, scene };
}

async function composedShotPreview(project, scene, options) {
const { planShotSegments } = await import('../render/shotSegmentPlan.js');
  const { segmentRendered } = await import('../render/shotSegmentActivity.js');
  const plan = await planShotSegments(project, { decode: false, ...options }).catch((err) => {
    if (!err?.status || err.status >= 500) throw err;
    return null;
  });
  if (!plan) return null;
  const segments = plan.segments.filter((segment) => segment.sceneId === scene.sceneId);
  if (!segments.length || !segments.every(segmentRendered)) return null;
  const segment = segments[segments.length - 1];
  const name = basename(segment.path);
  return {
    available: true,
    source: 'segment',
    stale: false,
    staleReasons: [],
    canRender: true,
    name,
    url: previewUrl(project.id, name),
    startSec: segment.startSec,
    endSec: segment.endSec,
    durationSec: segment.frames / plan.fps,
    offsetFrames: offsetFramesOf(scene),
    fps: plan.fps,
  };
}

async function finalRenderSlicePreview(project, scene, { canRender, signal, extract = true } = {}) {
  if (!hasTimedSongSpan(scene)) {
    return { available: false, reason: 'untimed', canRender: false };
  }
  const final = await resolveRenderVideoFile(project.renderHistoryId);
  if (!final) {
    return { available: false, reason: 'no-final-render', canRender };
  }
  const fps = Number.isFinite(final.entry.fps) && final.entry.fps > 0 ? final.entry.fps : DEFAULT_FPS;
  const leadSec = Number.isFinite(final.entry.songStartSec) ? final.entry.songStartSec : 0;
  const firstFrame = Math.floor((leadSec + scene.startSec) * fps + 1e-6);
  const lastFrame = Math.ceil((leadSec + scene.endSec) * fps - 1e-6);
  if (firstFrame < 0 || (Number.isFinite(final.entry.numFrames) && final.entry.numFrames > 0 && firstFrame >= final.entry.numFrames)) {
    return { available: false, reason: 'out-of-range', canRender };
  }
  const boundedLast = Number.isFinite(final.entry.numFrames) && final.entry.numFrames > 0
    ? Math.min(lastFrame, final.entry.numFrames)
    : lastFrame;
  const sliceFrames = Math.max(1, boundedLast - firstFrame);
  const sliceStart = firstFrame / fps;
  const sliceDuration = sliceFrames / fps;
  const info = await stat(final.path);
  const sliceKey = hash({
    v: SHOT_PREVIEW_VERSION,
    renderHistoryId: final.entry.id,
    size: info.size,
    mtimeMs: Math.round(info.mtimeMs),
    firstFrame,
    lastFrame: boundedLast,
    fps,
  });
  const name = `shot-preview-${sliceKey}.mp4`;
  const targetPath = join(shotSegmentDir(project.id), name);
  if (!existsSync(targetPath) && extract === false) {
    return { available: false, reason: 'not-cached', canRender: false };
  }
  await extractFinalRenderSlice({ finalPath: final.path, sliceStart, sliceDuration, targetPath, signal });
  const { stale, staleReasons } = shotRenderStaleness(project, scene.sceneId);
  return {
    available: true,
    source: 'final-render',
    stale,
    staleReasons,
    canRender,
    name,
    url: previewUrl(project.id, name),
    startSec: scene.startSec,
    endSec: scene.endSec,
    durationSec: sliceDuration,
    offsetFrames: offsetFramesOf(scene),
    fps,
  };
}

/**
 * Resolve a shot's playable final-look clip preview from the final render cache.
 * Never invokes an external AI provider; only reads cached segments or slices
 * the already-rendered final video on disk.
 */
export async function getShotFinalPreview(projectId, sceneId, { signal, extract = true, ...options } = {}) {
  const { project, scene } = await loadProjectAndScene(projectId, sceneId);
  const mode = project.composition?.mode || 'concat';
  if (mode === 'composed') {
    const cachedSegment = await composedShotPreview(project, scene, options);
    if (cachedSegment) return cachedSegment;
    return finalRenderSlicePreview(project, scene, { canRender: true, signal, extract });
  }
  if (mode === 'document') {
    if (!hasTimedSongSpan(scene)) {
      return { available: false, reason: 'untimed', canRender: false };
    }
    const freshKey = documentFreshPreviewKey(project, scene);
    const freshName = `shot-preview-${freshKey}.mp4`;
    const freshPath = join(shotSegmentDir(project.id), freshName);
    if (existsSync(freshPath)) {
      const fps = DEFAULT_FPS;
      const firstFrame = Math.floor(scene.startSec * fps + 1e-6);
      const lastFrame = Math.ceil(scene.endSec * fps - 1e-6);
      return {
        available: true,
        source: 'shot-preview',
        stale: false,
        staleReasons: [],
        canRender: true,
        name: freshName,
        url: previewUrl(project.id, freshName),
        startSec: scene.startSec,
        endSec: scene.endSec,
        durationSec: Math.max(1, lastFrame - firstFrame) / fps,
        offsetFrames: offsetFramesOf(scene),
        fps,
      };
    }
    return finalRenderSlicePreview(project, scene, { canRender: true, signal, extract });
  }
  return finalRenderSlicePreview(project, scene, { canRender: false, signal, extract });
}

/**
 * Render and cache just this shot's final-look clip preview so edits to film
 * look, offset, speed or color match can be previewed without re-rendering the
 * whole video.
 */
export async function renderShotFinalPreview(projectId, sceneId, { signal } = {}) {
  const { project, scene } = await loadProjectAndScene(projectId, sceneId);
  const mode = project.composition?.mode || 'concat';
  if (mode === 'composed') {
const { planShotSegments } = await import('../render/shotSegmentPlan.js');
    const { renderSegment } = await import('../render/shotSegmentRender.js');
    const plan = await planShotSegments(project);
    const segments = plan.segments.filter((segment) => segment.sceneId === scene.sceneId);
    if (!segments.length) {
      throw new ServerError('This shot is not in the cut yet. Set its start and end times and choose a take first.', {
        status: 422, code: 'SHOT_NOT_IN_CUT',
      });
    }
    for (const segment of segments) {
      await renderSegment(plan, segment, { signal });
    }
    return getShotFinalPreview(projectId, sceneId, { signal });
  }
  if (mode === 'document') {
    if (!hasTimedSongSpan(scene)) {
      throw new ServerError('Set a song start and end time for this shot before rendering its preview.', {
        status: 422, code: 'SHOT_UNTIMED',
      });
    }
    const freshKey = documentFreshPreviewKey(project, scene);
    const freshName = `shot-preview-${freshKey}.mp4`;
    const dir = shotSegmentDir(project.id);
    const freshPath = join(dir, freshName);
    await runDeduped(freshPath, async () => {
      if (existsSync(freshPath)) return freshPath;
      const { prepareDocumentRender, encodeDocumentComposition } = await import('../composition/documentRender.js');
      const plan = await prepareDocumentRender(project);
      await mkdir(dir, { recursive: true });
      const jobId = randomUUID();
      const partial = `${freshPath}.${jobId}.partial.mp4`;
      try {
        await encodeDocumentComposition({
          project,
          plan,
          jobId,
          audioPath: null,
          soundBed: null,
          outputPath: partial,
          signal,
          windowStart: scene.startSec,
          windowEnd: scene.endSec,
        });
        await rename(partial, freshPath);
        return freshPath;
      } catch (err) {
        await rm(partial, { force: true }).catch(() => {});
        throw err;
      }
    });
    return getShotFinalPreview(projectId, sceneId, { signal });
  }
  throw new ServerError('Single-shot preview rendering is available for composition-document and composed projects.', {
    status: 409, code: 'SHOT_PREVIEW_UNSUPPORTED_MODE',
  });
}
