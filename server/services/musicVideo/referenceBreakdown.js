/** Local, read-only evidence for a storyboard reference clip. */
import { extname } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveContainedRegularFile, resolveGalleryVideo } from '../../lib/pathSafety.js';
import { PATHS } from '../../lib/paths.js';
import { MAX_VIDEO_SCENE_CUTS } from '../../lib/video/videoSceneCuts.js';
import { inspectDownloadedVideo } from '../videoInspection.js';

const NEAR_BEAT_MS = 120;

function nearbyBeat(at, beats) {
  let nearest = null;
  for (const beat of beats) {
    const offset = Math.round((beat - at) * 1000);
    if (offset > NEAR_BEAT_MS) break;
    if (Math.abs(offset) <= NEAR_BEAT_MS && (nearest == null || Math.abs(offset) < Math.abs(nearest))) nearest = offset;
  }
  return nearest;
}

export function referenceTimeline({ media, cuts, audio }) {
  // A failed pass must not pretend the whole clip is a single shot. At the
  // detector's limit, the unscanned tail must not look like a verified shot.
  if (cuts.status === 'failed') return { segments: [], cutLimitReached: false };
  const boundaries = (cuts.timestampsSec || []).filter(at => at > 0 && at < media.durationSec);
  const cutLimitReached = cuts.count >= MAX_VIDEO_SCENE_CUTS;
  const ends = cutLimitReached ? boundaries : [...boundaries, media.durationSec];
  const beats = audio.status === 'reliable_grid' ? audio.beats : [];
  return {
    cutLimitReached,
    segments: ends.map((endSec, index) => {
      const startSec = boundaries[index - 1] ?? 0;
      return { startSec, endSec, beatOffsetMs: index ? nearbyBeat(startSec, beats) : null };
    }),
  };
}

const pending = new Map();

export async function inspectMusicVideoReference(filename) {
  const candidate = resolveGalleryVideo(filename);
  const path = candidate && await resolveContainedRegularFile(PATHS.videos, candidate);
  if (!path) throw new ServerError('This video is not saved in the local gallery.', { status: 404, code: 'REFERENCE_NOT_FOUND' });
  const running = pending.get(path);
  if (running) return running;
  if (pending.size) throw new ServerError('Another video reference is being analyzed. Try again when it finishes.', { status: 409, code: 'REFERENCE_ANALYSIS_BUSY' });
  // Fix the demuxer and restrict it to file input; the extension alone must
  // not let a playlist or an external QuickTime data reference open other sources.
  const inputFormat = extname(path).toLowerCase() === '.webm' ? 'matroska' : 'mov';
  const analysis = inspectDownloadedVideo(path, { inputFormat }).then((record) => ({
    ...referenceTimeline(record),
    media: record.media,
    contactSheet: record.contactSheet,
    cutStatus: record.cuts.status,
    audio: { status: record.audio.status, bpm: record.audio.bpm, truncatedAtSec: record.audio.truncatedAtSec },
    audioPreviews: record.audioPreviews,
  })).finally(() => pending.delete(path));
  pending.set(path, analysis);
  return analysis;
}
