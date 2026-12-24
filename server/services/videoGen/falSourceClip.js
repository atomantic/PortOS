/** Validates a local source clip and identifies the file that fal may upload for editing or extension. */
import { lstat } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { probeVideoDuration, probeVideoStreamInfo, safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { FAL_CLIP_REFINEMENT_MODEL, getFalVideoModel } from '../../lib/falVideoModels.js';

export const invalidRefinement = (message) => new ServerError(message, { status: 422, code: 'FAL_REFINEMENT_INPUT' });
export const sourceIdentity = ({ dev, ino, size, mtimeMs, ctimeMs }) => `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

/** Check the actual selected take, not the song-window timing or guessed dimensions. */
export async function verifyFalRefinementSource(sourcePath, { sourceFilename, modelId = FAL_CLIP_REFINEMENT_MODEL, extensionDirection } = {}) {
  const model = getFalVideoModel(modelId);
  const rule = model?.clipRefinement;
  if (!rule) throw invalidRefinement('Choose a fal.ai model that supports clip refinement.');
  const path = safeUnder(PATHS.videos, sourceFilename);
  if (!path || path !== sourcePath || !/\.(mp4|mov)$/i.test(path)) {
    throw invalidRefinement(`${model.label} needs a local MP4 or MOV take.`);
  }
  const information = await lstat(path).catch(() => null);
  if (!information?.isFile()) throw invalidRefinement('The source clip is missing or is not a regular file.');
  if (!information.size || information.size > rule.maxBytes) {
    throw invalidRefinement(`${model.label} needs a source clip no larger than 200 MB.`);
  }
  const [durationSec, stream] = await Promise.all([
    probeVideoDuration(path), probeVideoStreamInfo(path),
  ]).catch(() => { throw invalidRefinement('Could not read the source clip geometry and duration.'); });
  const { width, height, fps } = stream || {};
  const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  // For a single long source fal sends only its tail, which cannot anchor a backward extension.
  const maxSec = extensionDirection === 'after' && model.bidirectionalExtension ? 120 : rule.maxSec;
  if (!within(durationSec, rule.minSec, maxSec)) {
    throw invalidRefinement(`${model.label} needs a source clip ${rule.minSec}–${maxSec} seconds long.`);
  }
  if (!within(width, rule.minSize, rule.maxSize) || !within(height, rule.minSize, rule.maxSize)
    || !within(width / height, rule.minAspect, rule.maxAspect) || !within(fps, rule.minFps, rule.maxFps)) {
    throw invalidRefinement(`${model.label} needs a source clip at ${rule.minFps}–${rule.maxFps} fps, ${rule.minSize}–${rule.maxSize} pixels per side, and an aspect ratio of ${rule.minAspect}–${rule.maxAspect}.`);
  }
  return { path, durationSec, width, height, fps, size: information.size, identity: sourceIdentity(information) };
}
