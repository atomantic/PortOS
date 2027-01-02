/** "Make it vertical": a library clip re-framed onto a tall blurred-fill canvas, as a new gallery row. */

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { filterVideoFrames, findFfmpeg, probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { ffmpegMissingError, ffmpegTransformError } from '../../lib/ffmpeg/missing.js';
import { isAlreadyTallEnough, verticalFilterGraph, verticalTargetSize } from '../../lib/verticalReframe.js';
import { discardUnpublishedVideo } from './generateVideoHelpers.js';
import { publishFinishedCopy } from './upscaleJobHelpers.js';
import { resolveHistoryItem, resolveSourcePath } from './upscaleVideo.js';

/**
 * Re-frame history item `historyId` to `ratioId` (lib/verticalReframe.js) into a
 * NEW gallery row; the source is untouched. Returns the new history entry.
 */
export async function verticalReframeHistoryItem(historyId, ratioId, { id = randomUUID(), signal, beginPublication } = {}) {
  const item = await resolveHistoryItem(historyId);
  const sourcePath = resolveSourcePath(item);
  const { width, height } = await probeVideoStreamInfo(sourcePath);
  if (!(width > 0) || !(height > 0)) {
    if (!await findFfmpeg()) throw ffmpegMissingError();
    throw new ServerError('Could not read the clip size', { status: 422, code: 'SIZE_UNKNOWN' });
  }
  if (isAlreadyTallEnough(width, height, ratioId)) {
    throw new ServerError(`This clip is already as tall as ${ratioId}`, { status: 400, code: 'ALREADY_VERTICAL' });
  }
  const target = verticalTargetSize(ratioId);

  const newFilename = `${id}.mp4`;
  const newPath = join(PATHS.videos, newFilename);
  const renderStartedAtMs = Date.now();
  console.log(`📱 Vertical [${item.id.slice(0, 8)} → ${id.slice(0, 8)}] ${ratioId} ${target.width}x${target.height}`);
  const result = await filterVideoFrames(sourcePath, newPath, { filterComplex: verticalFilterGraph(ratioId), signal, label: 'vertical' });
  if (!result.ok) {
    await discardUnpublishedVideo({ jobId: id, outputPath: newPath });
    throw ffmpegTransformError('Vertical export failed', result);
  }
  const newEntry = await publishFinishedCopy({
    jobId: id,
    item,
    relationField: 'verticalFrom',
    outputPath: newPath,
    filename: newFilename,
    renderStartedAtMs,
    label: 'Vertical',
    buildFields: () => ({ width: target.width, height: target.height, vertical: { ratio: ratioId, fill: 'blur' } }),
    beginPublication,
  });
  console.log(`✅ Vertical [${id.slice(0, 8)}]: ${newFilename}`);
  return newEntry;
}
