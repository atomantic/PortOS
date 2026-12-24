/**
 * Measure music-video takes and store the shot color match (lib/shotColorMatch.js).
 * The picture files stay as they are; a later segment render reads the numbers.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConcurrencyGate } from '../../../lib/concurrencyGate.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { FFMPEG_FRAME_TIMEOUT_MS, findFfmpeg, probeVideoDuration, runFfmpegProcess, safeUnder } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { TAKE_SLOT } from '../../../lib/musicVideo/musicVideoLayers.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import {
  COLOR_MATCH_IDENTITY,
  averageColorStats,
  colorMatchGroupOf,
  measureRgbStats,
  solveProjectColorMatch,
} from '../../../lib/shotColorMatch.js';
import { getHistoryItem } from '../../videoGen/history.js';
import { getStoredProjectRecord, mutateProjectRecord } from '../projects/projects.js';
import { ensureSceneTakes } from '../takes.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';

const measurementReaders = createConcurrencyGate(3);
const measuringProjects = new Set();

const readImageStats = async (path) => {
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(path).rotate().resize(160, 90, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return measureRgbStats(data, info.width, info.height, info.channels);
};

async function frameStats(ffmpeg, file, atSec) {
  const png = join(tmpdir(), `portos-shot-color-match-${randomUUID()}.png`);
  try {
    const result = await runFfmpegProcess({
      bin: ffmpeg,
      args: ['-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, atSec)), '-i', file, '-frames:v', '1', '-y', png],
      timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
    });
    if (!result.ok || !existsSync(png)) return null;
    return await readImageStats(png);
  } finally {
    await rm(png, { force: true }).catch(() => {});
  }
}

async function readVideoStats(file, ffmpeg) {
  const duration = await probeVideoDuration(file);
  const times = duration ? [0, duration / 2, Math.max(0, duration - 0.05)] : [0];
  const frames = [];
  for (const at of times) {
    const stats = await frameStats(ffmpeg, file, at);
    if (stats) frames.push(stats);
  }
  return averageColorStats(frames);
}

function videoPath(item) {
  if (!item?.filename) return null;
  return safeUnder(PATHS.videos, item.filename);
}

function withMaterializedTakes(project) {
  let changed = false;
  const scenes = (project.scenes || []).map((scene) => {
    const takes = ensureSceneTakes(scene);
    if (takes === scene.takes) return scene;
    changed = true;
    return { ...scene, takes };
  });
  return changed ? { ...project, scenes } : project;
}

function isMeasurable(take) {
  return (take?.kind === 'image' || take?.kind === 'video')
    && take.use !== 'motion-reference' && take.assetId && take.takeId;
}

/**
 * Read pixels against a snapshot. Legacy selections have no persistent take
 * ID yet, so remember their scene and slot to match when materializing them.
 */
export async function _collectColorMatchMeasurements(project, {
  sceneId, readImage = readImageStats, readVideo = null, ffmpeg = null,
  resolveImage = resolveGalleryImage, resolveVideo = null,
} = {}) {
  const targets = [];
  for (const scene of project.scenes || []) {
    if (sceneId && scene.sceneId !== sceneId) continue;
    if (!colorMatchGroupOf(scene, project.cameras || [])) continue;
    const storedCount = Array.isArray(scene.takes) ? scene.takes.length : 0;
    for (const [index, take] of ensureSceneTakes(scene).entries()) {
      if (!isMeasurable(take)) continue;
      targets.push({ sceneId: scene.sceneId, kind: take.kind, assetId: take.assetId, takeId: index < storedCount ? take.takeId : null });
    }
  }
  let videoBin;
  const read = async ({ kind, assetId }) => {
    if (kind === 'image') {
      const path = resolveImage(assetId);
      return path ? readImage(path) : null;
    }
    const path = resolveVideo ? await resolveVideo(assetId) : videoPath(await getHistoryItem(assetId));
    if (!path) return null;
    if (readVideo) return readVideo(path);
    videoBin ??= ffmpeg || findFfmpeg();
    const bin = await videoBin;
    return readVideoStats(path, requireFfmpeg(bin));
  };
  // Drain readers even on error before allowing a retry for this project.
  const results = await Promise.allSettled(targets.map(target => measurementReaders.run(() => read(target))));
  return results.flatMap((result, index) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value ? [{ ...targets[index], stats: result.value }] : [];
  });
}

const legacyKey = ({ sceneId, kind }) => JSON.stringify([sceneId, kind]);

function currentMeasurements(project, sampled) {
  const byTake = new Map();
  const bySlot = new Map();
  for (const entry of sampled) {
    if (entry.takeId) byTake.set(entry.takeId, entry);
    else bySlot.set(legacyKey(entry), entry);
  }
  const measurements = {};
  for (const scene of project.scenes || []) {
    if (!colorMatchGroupOf(scene, project.cameras || [])) continue;
    for (const take of scene.takes) {
      if (!isMeasurable(take)) continue;
      const legacy = scene[TAKE_SLOT[take.kind]] === take.assetId
        ? bySlot.get(legacyKey({ sceneId: scene.sceneId, kind: take.kind })) : null;
      const entry = byTake.get(take.takeId) || legacy;
      if (entry?.assetId === take.assetId && entry.kind === take.kind) measurements[take.takeId] = entry.stats;
    }
  }
  return measurements;
}

function resultOf(outcome) {
  return {
    scenes: outcome.project.scenes,
    colorMatch: outcome.project.colorMatch || null,
    updatedAt: outcome.project.updatedAt,
  };
}

/** Measure takes and solve each group's corrections. One shot, or the whole video. */
export async function measureShotColorMatch(projectId, { sceneId } = {}, readers = {}) {
  if (measuringProjects.has(projectId)) {
    throw new ServerError('Shots are already being measured for this project', { status: 409, code: 'COLOR_MATCH_IN_PROGRESS' });
  }
  measuringProjects.add(projectId);
  try {
    const project = await getStoredProjectRecord(projectId);
    if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    const sampled = await _collectColorMatchMeasurements(project, { ...readers, sceneId });
    const outcome = await mutateProjectRecord(projectId, (current) => {
      const ready = withMaterializedTakes(current);
      const measurements = currentMeasurements(ready, sampled);
      if (!Object.keys(measurements).length) {
        throw new ServerError('No measured still or clip is available in a color-match group', { status: 422, code: 'COLOR_MATCH_NOTHING' });
      }
      const solved = solveProjectColorMatch(ready, measurements, new Date().toISOString());
      return { project: { ...ready, scenes: solved.scenes, colorMatch: solved.colorMatch } };
    });
    return resultOf(outcome);
  } finally {
    measuringProjects.delete(projectId);
  }
}

function findTake(project, sceneId, takeId) {
  const scene = (project.scenes || []).find((entry) => entry.sceneId === sceneId);
  if (!scene) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  const take = (scene.takes || []).find((entry) => entry.takeId === takeId);
  if (!take) throw new ServerError('Take not found', { status: 404, code: 'NOT_FOUND' });
  return { scene, take };
}

/** Edit one take's match: on/off, strength, or the numbers (which are then kept across a re-measure). A number left out keeps its value. */
export async function updateTakeColorMatch(projectId, sceneId, takeId, patch) {
  const outcome = await mutateProjectRecord(projectId, (project) => {
    findTake(project, sceneId, takeId);
    const scenes = project.scenes.map((scene) => {
      if (scene.sceneId !== sceneId) return scene;
      return {
        ...scene,
        takes: scene.takes.map((take) => {
          if (take.takeId !== takeId) return take;
          const prev = take.colorMatch || { enabled: true, strength: 1, correction: { ...COLOR_MATCH_IDENTITY }, outlier: false };
          const next = { ...prev };
          if ('enabled' in patch) next.enabled = patch.enabled;
          if ('strength' in patch) next.strength = patch.strength;
          if (patch.correction) {
            next.correction = { ...COLOR_MATCH_IDENTITY, ...prev.correction, ...patch.correction };
            next.edited = true;
            next.outlier = false;
          }
          return { ...take, colorMatch: next };
        }),
      };
    });
    return { project: { ...project, scenes }, scene: scenes.find((scene) => scene.sceneId === sceneId) };
  });
  return { scene: outcome.scene, colorMatch: outcome.project.colorMatch || null, updatedAt: outcome.project.updatedAt };
}

function groupReference(project, sceneId, clear) {
  const scene = (project.scenes || []).find((entry) => entry.sceneId === sceneId);
  const group = colorMatchGroupOf(scene, project.cameras || []);
  if (!group) throw new ServerError('This shot is not in a color-match group', { status: 422, code: 'COLOR_MATCH_UNGROUPED' });
  const text = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  const references = (project.colorMatch?.references || []).filter((reference) => !(reference.cameraId === group.cameraId
    && text(reference.location) === group.locationKey
    && text(reference.timeOfDay) === group.timeKey));
  if (!clear) references.push({ cameraId: group.cameraId, location: group.locationKey, timeOfDay: group.timeKey, sceneId });
  return references.length ? { references } : null;
}

/** Match a group to one shot, or back to the median, and re-solve from the stored stats. */
export async function setShotColorMatchReference(projectId, { sceneId, clear = false }) {
  const outcome = await mutateProjectRecord(projectId, (project) => {
    const ready = withMaterializedTakes(project);
    const colorMatch = groupReference(ready, sceneId, clear);
    const solved = solveProjectColorMatch({ ...ready, colorMatch }, {}, new Date().toISOString());
    return { project: { ...ready, scenes: solved.scenes, colorMatch } };
  });
  return resultOf(outcome);
}
