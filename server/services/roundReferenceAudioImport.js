/**
 * Round reference-audio import (#2120) — the deferred convenience path from the
 * reference-audio analysis feature (#2106). Download + extract the audio from a
 * reference URL (a layered TikTok performance, a YouTube clip, …) via yt-dlp and
 * land it in the uploads dir, so it can be attached to a round reference and
 * analyzed exactly like an uploaded file or a mic capture.
 *
 * Reuses the shared yt-dlp download core (`ytdlpAudioImport.js`) — same job/SSE
 * shape as the YouTube track import (#1945). The two differences from that path:
 *   1. URL scope — ANY public http(s) URL (SSRF-guarded), not YouTube-only. yt-dlp
 *      decides what it can actually extract; a scrape failure degrades to a clear
 *      error (upload/mic capture remain the primary attach paths). Because yt-dlp
 *      and ffmpeg follow redirects and playlists themselves, the run is confined
 *      to a per-job egress proxy that re-vets every fetch (#23782).
 *   2. Output — lands in PATHS.uploads and returns a `filename` for the
 *      reference's `audioFilename`, rather than the music library + a Track.
 */

import { shortId } from '../lib/fileUtils.js';
import { importFileToUploads } from '../lib/uploads.js';
import { assertPublicHttpUrl } from '../lib/safeUrlFetch.js';
import { logSafeUrl } from '../lib/egress/logSafeUrl.js';
import { attachReferenceAudio } from './rounds.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../lib/backupPublicationWait.js';
import { createAudioImportJobRunner } from './audioImportJobRunner.js';

// Reference performances are short clips — bound resource use so a mistyped
// link to a long archive/livestream can't download + transcode unbounded.
export const REFERENCE_AUDIO_MAX_BYTES = 60 * 1024 * 1024; // 60MB
export const REFERENCE_AUDIO_MAX_DURATION_SEC = 20 * 60; // 20 minutes

const runner = createAudioImportJobRunner({
  renderKind: 'reference-audio-import',
  renderNoun: 'reference audio import',
  logName: 'Reference-audio import',
  killLabel: 'yt-dlp reference audio',
  tempPrefixBase: 'portos-refaudio',
  maxBytes: REFERENCE_AUDIO_MAX_BYTES,
  maxDurationSec: REFERENCE_AUDIO_MAX_DURATION_SEC,
  useEgressProxy: true,
  // SSRF guard: http(s) only, reject loopback/link-local/metadata AND private
  // LAN hosts (blockPrivate). This vets only the first hop, so a bad URL is a
  // clean 400; the egress proxy enforces the same posture on every redirect,
  // playlist and segment yt-dlp/ffmpeg fetch afterwards.
  validateStart: (url) => assertPublicHttpUrl(url, { blockPrivate: true }),
  // Signed media links carry tokens in the query; logs get origin + path only.
  formatStartLog: (url, jobId) => `🎧 Reference-audio import ${shortId(jobId)} — ${logSafeUrl(url)}`,
  onLand: async ({ result, jobId, options: { roundId = null, referenceId = null } = {} }) => {
    const { title, outPath } = result;
    const { filename } = await importFileToUploads(outPath, `${title || 'Reference Audio'}.mp3`);

    // A failed attach must not turn a finished download into an error frame:
    // the file is in uploads and the client can still attach it on Save. The
    // round row first names the imported file, so it commits under the backup
    // lease (#9982): a row that waits out a cut names only bytes it copied.
    const attached = roundId && referenceId
      ? await withBackupAssetPublication(() => attachReferenceAudio(roundId, referenceId, filename), {
          timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
          onWait: () => console.log(`⏸️ Reference-audio import ${shortId(jobId)} waiting for the backup to finish before attaching`),
        }).catch((err) => {
          console.error(`❌ Reference-audio import ${shortId(jobId)} could not attach ${filename}: ${err?.message || err}`);
          return false;
        })
      : false;

    console.log(`🎧 Reference-audio import ${shortId(jobId)} complete — ${filename}${attached ? ' (attached)' : ''}`);
    return { filename, title: title || null, attached };
  },
});

export const attachReferenceAudioSseClient = (jobId, res) => runner.attachSseClient(jobId, res);

// The job map is module-private, which left cancelReferenceAudioImport
// untestable. Exposing it lets a test register a fake job and actually run the
// cancel — same rationale as videoDownload.js's __testing export.
export const __testing = { importJobs: runner.importJobs };

/**
 * Cancel an in-flight import. A retained finished or canceled job reports a conflict.
 */
export function cancelReferenceAudioImport(jobId) {
  return runner.cancel(jobId);
}

/**
 * Kick off a reference-audio download. Returns `{ jobId }` immediately; the
 * download+extract runs detached and streams progress over SSE. Terminal
 * frames: `{ type: 'complete', filename, attached }`, `{ type: 'error', error }`, or
 * `{ type: 'canceled' }`. Throws (before returning a jobId) on an unsafe URL or
 * a missing yt-dlp/ffmpeg binary, so those surface as real HTTP errors.
 *
 * Given the round + reference the download is for, the finished file is attached
 * to that saved reference server-side (#9943) rather than left for the client to
 * carry until Save — `attached` reports whether that happened. A reference that
 * is still an unsaved draft has nothing server-side to attach to, so it stays the
 * client's job (`attached: false`).
 */
export function startReferenceAudioImport(url, { roundId = null, referenceId = null } = {}) {
  return runner.start(url, { roundId, referenceId });
}
