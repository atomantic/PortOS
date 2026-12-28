/** Attach a finished portrait edit on the song clock as a selectable Music Video social cut. */
import { randomUUID } from 'node:crypto';
import { constants, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { presentMusicVideoDependencies } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { probeVideoAudioPresence, probeVideoGeometry } from '../../../lib/ffmpeg.js';
import { copyFileGuarded } from '../../../lib/fileCore.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { assertFileNotMediaManifest } from '../../../lib/uploads.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { applyExcerptPatch, startExcerptOnProject } from '../render/excerpt.js';

const invalid = message => new ServerError(message, { status: 422, code: 'INVALID_VERTICAL_EDIT' });

export async function importVertical(id, path) {
  const project = await requireProject(id);
  await assertFileNotMediaManifest(path);
  const options = { inputOptions: ['-protocol_whitelist', 'file', '-f', 'mov'] };
  const video = await probeVideoGeometry(path, options);
  if (!video || video.width * 16 !== video.height * 9 || !await probeVideoAudioPresence(path, options)) {
    throw invalid('Choose a 9:16 MP4 with audio.');
  }
  const { width, height, durationSec, fps } = video;
  const filename = `music-video-excerpt-${randomUUID()}.mp4`;
  const output = join(PATHS.videos, filename);
  return withBackupAssetPublication(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await copyFileGuarded(path, output, constants.COPYFILE_EXCL);
    try {
      const result = await mutateProjectRecord(id, current => {
        if (!current.renderHistoryId || current.renderHistoryId !== project.renderHistoryId || current.publishKit?.master?.renderHistoryId !== current.renderHistoryId) {
          throw invalid('Build the publishing kit for the current render before importing a vertical edit.');
        }
        const endSec = current.audioAnalysis?.durationSec;
        if (!(endSec > 0) || Math.abs(durationSec - endSec) > Math.max(0.1, 1 / fps)) {
          throw invalid('Choose the full edit with the same duration as the song.');
        }
        const { project: started, excerpt } = startExcerptOnProject(current, { startSec: 0, endSec, aspect: '9:16' });
        const saved = applyExcerptPatch(started, excerpt.id, { status: 'complete', jobId: null, filename, width, height });
        return { project: saved, cutId: excerpt.id };
      });
      return { ...result, project: presentMusicVideoDependencies(result.project) };
    } catch (error) {
      const latest = await requireProject(id);
      if (!latest.excerpts?.some(e => e.filename === filename)) await unlink(output);
      throw error;
    }
  });
}
