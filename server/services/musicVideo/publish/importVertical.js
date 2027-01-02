/**
 * Attach a finished portrait edit as a selectable Music Video social cut. The
 * file is either the song alone or the whole finished video, which may open
 * before the song (`leadSec`) and run past it.
 */
import { randomUUID } from 'node:crypto';
import { constants, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { presentMusicVideoDependencies } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { probeVideoAudioPresence, probeVideoGeometry } from '../../../lib/ffmpeg.js';
import { copyFileGuarded } from '../../../lib/fileCore.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { formatTimecode } from '../../../lib/primitives/timecode.js';
import { assertFileNotMediaManifest } from '../../../lib/uploads.js';
import { getHistoryItem } from '../../videoGen/history.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { finalLeadSec } from '../publishKit.js';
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
  const finalEntry = project.renderHistoryId ? await getHistoryItem(project.renderHistoryId) : null;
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
        const songSec = current.audioAnalysis?.durationSec;
        const videoSec = current.publishKit.master.durationSec;
        const matches = sec => sec > 0 && Math.abs(durationSec - sec) <= Math.max(0.1, 1 / fps);
        // A final with no opening or ending is the song's length; that match counts as the song.
        const wholeVideo = !matches(songSec) && matches(videoSec);
        if (!matches(songSec) && !wholeVideo) {
          const accepted = [videoSec > 0 && `the whole video (${formatTimecode(videoSec)})`, songSec > 0 && `the song alone (${formatTimecode(songSec)})`].filter(Boolean);
          throw invalid(`Choose a full edit as long as ${accepted.join(' or ') || 'the analyzed song'}. This file is ${formatTimecode(durationSec)}.`);
        }
        // Without the render record the cold open is unknown; zero would put the song in the wrong place.
        if (wholeVideo && !finalEntry) throw invalid('The final render record is missing. Render the final again, or import an edit of the song alone.');
        const { project: started, excerpt } = startExcerptOnProject(current, { startSec: 0, endSec: wholeVideo ? videoSec : songSec, aspect: '9:16' });
        const saved = applyExcerptPatch(started, excerpt.id, { status: 'complete', jobId: null, filename, width, height,
          ...(wholeVideo ? { leadSec: finalLeadSec(finalEntry) } : {}) });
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
