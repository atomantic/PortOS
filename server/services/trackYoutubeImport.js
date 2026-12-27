/**
 * Track YouTube import (#1945) — download + extract just the audio track from
 * a YouTube URL via yt-dlp, land it in the shared music library (data/music/),
 * and create a Track record pointing at it.
 *
 * Mirrors the render.js job pattern: kickoff returns a
 * jobId immediately, the download runs detached, progress streams over the
 * shared SSE helpers, and the client attaches with useSseProgress. The yt-dlp
 * download+extract itself is the shared core in `ytdlpAudioImport.js` (reused
 * by the round reference-audio import #2120); this module owns the YouTube-only
 * URL scope, the music-library landing, and the Track creation.
 */

import { join } from 'node:path';
import { YOUTUBE_VIDEO_URL_RE } from '../lib/youtubeUrl.js';
import { assertYoutubeVideoUrl } from '../lib/youtubeUrlAssert.js';
import { shortId, PATHS } from '../lib/fileUtils.js';
import { probeVideoDuration } from '../lib/ffmpeg.js';
import { importUploadedTrack, MUSIC_UPLOAD_MAX_BYTES } from './pipeline/musicLibrary.js';
import { createTrack, DURATION_MAX_SEC } from './tracks/index.js';
import { RENDER_SOURCES } from './tracks/logic.js';
import { appendImportedTake, suggestTakeTarget } from './tracks/importTake.js';
import { requireTrack } from './tracks/requireTrack.js';
import { createAudioImportJobRunner } from './audioImportJobRunner.js';

// YouTube-only by design (issue #1945 scope: "start narrow" — other video hosts
// are explicitly out of scope). This also constrains what a shelled-out yt-dlp
// will touch, even though args are passed as an array (no shell interpolation).
// The rule itself is canonical in `lib/youtubeUrl.js` (#6014) — importing it is
// what taught this path to accept music.youtube.com, shorts, live, and embed
// links, which the brain ingest and the Takeout importer already handled.
export {
  YOUTUBE_VIDEO_URL_RE as YOUTUBE_URL_RE,
};

const runner = createAudioImportJobRunner({
  renderKind: 'track-youtube-import',
  renderNoun: 'YouTube track import',
  logName: 'YouTube import',
  killLabel: 'yt-dlp import',
  tempPrefixBase: 'portos-ytimport',
  maxBytes: MUSIC_UPLOAD_MAX_BYTES,
  maxDurationSec: DURATION_MAX_SEC,
  validateStart: async (url, { trackId } = {}) => {
    assertYoutubeVideoUrl(url);
    if (trackId) await requireTrack(trackId);
  },
  formatStartLog: (url, jobId) => `📺 YouTube import ${shortId(jobId)} — host=${URL.parse(url)?.hostname}`,
  onLand: async ({ result, jobId, options: { trackId } = {} }) => {
    const { title, outPath } = result;
    const { filename } = await importUploadedTrack(outPath, `${title || 'YouTube Import'}.mp3`);
    const durationSec = await probeVideoDuration(join(PATHS.music, filename)).catch(() => null);
    // The take records its provenance (#8967) so the library can say where it came from.
    const take = { audioFilename: filename, durationSec, source: RENDER_SOURCES.YOUTUBE, ...(title ? { title } : {}) };
    let landed;
    if (trackId) landed = await appendImportedTake(trackId, take);
    else {
      const track = await createTrack({ title: title || 'YouTube Import', audioFilename: filename, durationSec, renders: [take] });
      const takeCandidate = await suggestTakeTarget(track).catch(() => null);
      landed = { track, renderId: track.renders?.[0]?.id, ...(takeCandidate ? { takeCandidate } : {}) };
    }

    console.log(`📺 YouTube import ${shortId(jobId)} complete — track=${shortId(landed.track.id)}`);
    return { trackId: landed.track.id, ...landed, source: 'youtube' };
  },
});

export const attachImportSseClient = (jobId, res) => runner.attachSseClient(jobId, res);

// The job map is module-private, which left cancelYoutubeImport untestable.
// Exposing it lets a test register a fake job and actually run the cancel —
// same rationale as videoDownload.js's __testing export.
export const __testing = { importJobs: runner.importJobs };

/**
 * Cancel an in-flight import. A retained finished or canceled job reports a conflict.
 */
export function cancelYoutubeImport(jobId) {
  return runner.cancel(jobId);
}

/**
 * Kick off a YouTube audio import. Returns `{ jobId }` immediately; the
 * download+extract runs detached and streams progress over SSE. Terminal
 * frames: `{ type: 'complete', trackId, track, renderId, takeCandidate? }`,
 * `{ type: 'error', error }`, or `{ type: 'canceled' }`. With `trackId` the
 * audio becomes a new take of that track instead of a new track.
 */
export function startYoutubeImport(url, { trackId } = {}) {
  return runner.start(url, { trackId });
}
