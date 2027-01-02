/**
 * Track lyric alignment as a detached SSE job (#23603).
 *
 * Aligns the track's lyric sheet to one take with the shared file-level pipeline
 * (services/lyricAlignment) and saves the cues through `lyricCuesStore`. Same job
 * lifecycle as the Music Video alignment: `POST` returns `{ jobId }`, stages stream
 * as `progress` frames, then one of `{ type: 'complete', lyricCues }`,
 * `{ type: 'error', error, code? }` or `{ type: 'canceled' }`. One job per track;
 * a second request reuses the running job. Runs only on an explicit request.
 */

import { lstat } from 'node:fs/promises';
import { PATHS, sha256File, shortId } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isSafeMusicFilename } from '../../lib/musicFilename.js';
import { safeUnder } from '../../lib/pathContainment.js';
import { createProjectJobRunner } from '../musicVideo/projects/projectJobRunner.js';
import { trackedRenderMap } from '../renderActivity.js';
import { alignLyricsToAudio, cuesFromLyricsText } from '../lyricAlignment/index.js';
import { getTrackIntel } from '../trackAudioIntel/index.js';
import { requireTrack } from './requireTrack.js';
import { saveAlignedLyricCues } from './lyricCuesStore.js';
import { carryHandWork, takeIdOf } from './trackLyricSheet.js';

const active = trackedRenderMap('track-lyric-align', {
  noun: 'track lyric alignment',
  link: () => '/music/daw',
});

const runner = createProjectJobRunner({
  label: 'Track lyric alignment',
  onBusy: 'reuse',
  active,
  onError: (err, job) => {
    // Unsupported lyric text, and lyrics or a take changed mid-run, are the user's to handle, not an incident.
    if (err?.code === 'LYRIC_ALIGN_CTC_UNSUPPORTED_TEXT') console.log(`🚫 Track lyric alignment ${shortId(job.id)} refused unsupported text`);
    else if (err?.code === 'TRACK_LYRICS_CHANGED') console.log(`⏭️ Track lyric alignment ${shortId(job.id)} not saved: the lyrics changed meanwhile`);
    else if (err?.code === 'TRACK_AUDIO_CHANGED') console.log(`⏭️ Track lyric alignment ${shortId(job.id)} not saved: the take changed or was removed meanwhile`);
    else console.error(`❌ Track lyric alignment ${shortId(job.id)} failed: ${err?.message || err}`);
  },
});

export const attachTrackLyricAlignSseClient = runner.attachClient;
export const cancelTrackLyricAlign = runner.cancel;

async function existingFile(filename) {
  if (!isSafeMusicFilename(filename)) return null;
  const path = safeUnder(PATHS.music, filename);
  if (!path) return null;
  const stat = await lstat(path).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  return stat?.isFile() ? path : null;
}

/** The isolated vocal of a take that stem separation already cached (any mode; the two-stem split is cheapest), or null. */
async function cachedVocalStemPath(audioPath) {
  const { listSeparatedStems } = await import('../stemSeparation/index.js');
  const modes = await listSeparatedStems(audioPath);
  const filename = (modes['vocals-2'] ?? Object.values(modes)[0])?.vocals;
  return existingFile(filename);
}

/**
 * Start aligning a track's lyrics to one take. Resolves `{ jobId }` (plus `reused: true`
 * when one already runs for the track). Refuses before a job exists when the track has no
 * lyrics, no audio, or `separateVocals` asks for a vocal stem the track does not have.
 */
export async function startTrackLyricAlign(trackId, { renderId, separateVocals = false, align = alignLyricsToAudio } = {}) {
  const running = runner.activeJobId(trackId);
  if (running) return { jobId: running, reused: true };
  const track = await requireTrack(trackId);
  const filename = renderId ? track.renders?.find((render) => render.id === renderId)?.audioFilename : track.audioFilename;
  const audioPath = await existingFile(filename);
  if (!audioPath) throw new ServerError('Track audio could not be found in the music library.', { status: 404, code: 'TRACK_AUDIO_MISSING' });
  const sheet = cuesFromLyricsText(typeof track.lyrics === 'string' ? track.lyrics : '');
  if (sheet.cues.length === 0) throw new ServerError('Add lyrics to the track before aligning them.', { status: 400, code: 'NO_LYRICS' });
  const intel = await getTrackIntel(trackId, takeIdOf(track, filename));
  const cues = carryHandWork(sheet.cues, intel?.lyricCues?.cues);
  const vocalStemPath = await cachedVocalStemPath(audioPath);
  if (separateVocals && !vocalStemPath) {
    throw new ServerError('This take has no separated vocal stem. Separate its vocals first, or align the full mix.', { status: 409, code: 'TRACK_VOCAL_STEM_MISSING' });
  }
  const audioSha256 = await sha256File(audioPath);
  return runner.start(trackId, async ({ jobId, signal, broadcast }) => {
    console.log(`🎤 Track lyric alignment ${shortId(jobId)} started for ${trackId}${vocalStemPath ? ' (vocal stem)' : ''}`);
    broadcast({ type: 'progress', stage: 'preparing' });
    const result = await align({
      audioPath, vocalStemPath, cues, markers: sheet.markers, analysis: intel?.audioAnalysis ?? null,
      isCancelled: () => signal.aborted,
      onProgress: (frame) => broadcast({ type: 'progress', ...frame }),
    });
    if (signal.aborted) throw Object.assign(new Error('cancelled'), { canceled: true });
    // A take replaced in place keeps its filename, so compare the bytes before saving cues against them.
    if (await sha256File(audioPath) !== audioSha256) {
      throw new ServerError('Track audio changed while lyrics were aligning. Run Align again.', { status: 409, code: 'TRACK_AUDIO_CHANGED' });
    }
    broadcast({ type: 'progress', stage: 'saving', percent: 100 });
    const lyricCues = await saveAlignedLyricCues(trackId, filename, { cues: result.cues, alignmentSource: result.alignmentSource, lyrics: track.lyrics, songEndSec: result.durationSec });
    console.log(`✅ Track lyric alignment ${shortId(jobId)} complete (${result.alignmentSource})`);
    return { lyricCues, usedVocalStem: result.usedVocalStem, sectionLabels: result.sectionLabels };
  });
}
