/** Shared attribution, upscale source validation and derived-video publication. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { ServerError } from '../../lib/errorHandler.js';
import { safeUnder, generateThumbnail, probeFrameCount, probeVideoStreamInfo, probeVideoDuration } from '../../lib/ffmpeg.js';
import { PATHS, unlinkGuarded } from '../../lib/fileUtils.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { omitDerivedRenderFields, renderTimingFields } from '../../lib/renderTiming.js';
import { installStagedVideo } from './videoOutputStage.js';
import { videoGenEvents } from './events.js';
import { getHistoryItem, mutateVideoHistory } from './history.js';

export function resolveUpscaleMusicVideo(item, { musicVideo, musicVideoProjectId, sceneId } = {}) {
  const projectId = musicVideoProjectId ?? item?.musicVideo?.projectId;
  const resolvedSceneId = sceneId ?? (projectId === item?.musicVideo?.projectId ? item?.musicVideo?.sceneId : null);
  const attribution = musicVideo ?? (projectId
    ? { projectId, ...(resolvedSceneId ? { sceneId: resolvedSceneId } : {}), tier: 'final' }
    : null);
  return attribution ? { musicVideo: attribution, musicVideoProjectId: attribution.projectId } : {};
}

export async function resolveQueuedUpscaleSource(historyId, sourceFilename) {
  const item = await getHistoryItem(historyId);
  if (!item) throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });
  if (item.upscaledFrom) throw new ServerError('Cannot upscale an already-upscaled video', { status: 400, code: 'ALREADY_UPSCALED' });
  // Older queued jobs may lack a pinned filename. Always validate the current
  // history filename before it reaches a renderer or cloud upload.
  if (sourceFilename !== undefined && item.filename !== sourceFilename) {
    throw new ServerError('The source clip was replaced while this upscale was queued.', { status: 409, code: 'UPSCALE_SOURCE_CHANGED' });
  }
  const sourcePath = safeUnder(PATHS.videos, item.filename);
  if (!sourcePath || !existsSync(sourcePath)) throw new ServerError('Video file not found on disk', { status: 404, code: 'NOT_FOUND' });
  return { item, sourcePath };
}

export async function removeOwnedUpscaleFile(jobId, path) {
  if (!path) return;
  try {
    await unlinkGuarded(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    maintenance.markCurrentUnsettled();
    maintenance.markResourceUnsettled('media', jobId);
    console.error(`❌ Video upscale cleanup failed [${jobId.slice(0, 8)}]: ${error.code ?? 'UNLINK_FAILED'}`);
  }
}

function buildDerivedVideoHistoryEntry(item, relationField, { duration, musicVideo, renderStartedAtMs, ...fields }) {
  // Tier and auto-selection belong to the queue, while history stores the clip's attribution.
  const attribution = musicVideo?.projectId
    ? { projectId: musicVideo.projectId, ...(musicVideo.sceneId ? { sceneId: musicVideo.sceneId } : {}) }
    : item.musicVideo;
  return {
    ...omitDerivedRenderFields(item),
    ...fields,
    createdAt: new Date().toISOString(),
    [relationField]: item.id,
    duration,
    durationSec: duration,
    ...(attribution ? { musicVideo: attribution } : {}),
    hidden: false,
    ...renderTimingFields(renderStartedAtMs),
  };
}

export const UPSCALE_PUBLICATION = {
  relationField: 'upscaledFrom',
  logLabel: 'Video upscale',
  cancelMessage: 'Upscale canceled',
  cancelCode: 'UPSCALE_CANCELED',
};

export function buildUpscaleHistoryEntry(item, fields) {
  return buildDerivedVideoHistoryEntry(item, UPSCALE_PUBLICATION.relationField, fields);
}

export function publishUpscaledVideo(options) {
  return publishDerivedVideo(options, UPSCALE_PUBLICATION);
}

// A finished file outlasts a whole backup cut; the activity event keeps its job watchdog alive.
const finishedVideoAdmission = (label, jobId) => ({
  timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
  onWait: () => {
    console.log(`⏸️ ${label} [${jobId.slice(0, 8)}] waiting for the backup to finish before saving`);
    videoGenEvents.emit('activity', { generationId: jobId });
  },
});

/**
 * Publish a finished copy of a library clip (trim, handheld, vertical, inline upscale) as a new row
 * whose length is read from the new file. The caller has already written `outputPath`, which is
 * removed along with its thumbnail on any failure, including a backup wait that runs out.
 */
export async function publishFinishedCopy({
  jobId, item, relationField, outputPath, filename, renderStartedAtMs, label, buildFields, beginPublication,
}) {
  const discard = async () => {
    await removeOwnedUpscaleFile(jobId, outputPath);
    await removeOwnedUpscaleFile(jobId, join(PATHS.videoThumbnails, `${jobId}.jpg`));
  };
  let started = false;
  try {
    return await withBackupAssetPublication(async () => {
      started = true;
      try {
        const thumbnail = await generateThumbnail(outputPath, jobId);
        const frames = await probeFrameCount(outputPath);
        const duration = await probeVideoDuration(outputPath);
        const row = buildDerivedVideoHistoryEntry(item, relationField, {
          id: jobId, filename, thumbnail, duration, renderStartedAtMs,
          ...(Number.isFinite(frames) ? { numFrames: frames } : {}),
          ...buildFields(),
        });
        beginPublication?.();
        await mutateVideoHistory(rows => { rows.unshift(row); return rows; });
        return row;
      } catch (error) {
        // Inside the lease, so a backup cut never copies a half rolled back publication.
        await discard();
        throw error;
      }
    }, finishedVideoAdmission(label, jobId));
  } catch (error) {
    // Admission never opened: no row can point at the file.
    if (!started) await discard();
    throw error;
  }
}

/**
 * The caller owns the staged mux. Roll back installed bytes and poster before releasing admission.
 * `beginPublication` closes cancellation once the history write starts, so a cancel
 * during that write (or its cleanup) cannot report success for a published row.
 */
export async function publishDerivedVideo({
  jobId, newId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
  isCanceled, buildFields, formatSuccessLog, beginPublication,
}, { relationField, logLabel, cancelMessage, cancelCode }) {
  const assertActive = () => {
    if (isCanceled()) throw new ServerError(cancelMessage, { status: 499, code: cancelCode });
  };
  assertActive();
  const [measured, duration] = await Promise.all([
    probeVideoStreamInfo(deliverablePath),
    probeVideoDuration(deliverablePath),
  ]);
  const outputPath = join(PATHS.videos, newFilename);
  const result = await withBackupAssetPublication(async () => {
    assertActive();
    await installStagedVideo(deliverablePath, outputPath);
    try {
      const thumbnail = await generateThumbnail(outputPath, newId);
      assertActive();
      const row = buildDerivedVideoHistoryEntry(item, relationField, {
        id: newId, filename: newFilename, thumbnail, duration, musicVideo, renderStartedAtMs,
        ...buildFields(measured),
      });
      beginPublication?.();
      await mutateVideoHistory(rows => { rows.unshift(row); return rows; });
      return row;
    } catch (error) {
      await removeOwnedUpscaleFile(jobId, outputPath);
      await removeOwnedUpscaleFile(jobId, join(PATHS.videoThumbnails, `${newId}.jpg`));
      throw error;
    }
  }, finishedVideoAdmission(logLabel, jobId));
  console.log(formatSuccessLog(result));
  return result;
}
