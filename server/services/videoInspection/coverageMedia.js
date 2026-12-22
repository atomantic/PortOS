/**
 * Plan coverage evidence (#25122): what a take actually says or shows, measured on the director's request.
 *
 * - `transcribeCoverageTake` sends the part of a take that plays inside the range to the install's local
 *   Whisper server (`voice/stt.js`) and returns timed words on the timeline clock. It is opt-in: the editor
 *   offers it only for Film takes with no current Dialogue track, and only a click runs it.
 * - `coverageContactSheet` samples a take into a timecoded contact sheet (`videoInspection.js`, cached
 *   regenerable thumbnails), so the director can mark a glance or an action on the frame they see.
 * Neither writes a project or calls a paid provider. Heavy modules load only when a request needs them.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { resolveGalleryVideo } from '../../lib/pathSafety.js';
import { round3 } from '../../lib/primitives/roundNumber.js';

// A Film range is a scene or two; longer audio would hold the local recognizer for minutes.
const TRANSCRIBE_MAX_SEC = 300;

function galleryVideo(filename) {
  const path = resolveGalleryVideo(filename);
  if (!path) throw new ServerError(`Video not found: ${filename}`, { status: 404, code: 'NOT_FOUND' });
  return path;
}

const sttUnavailable = (err) => {
  console.log(`🎙️ Plan coverage transcription unavailable: ${err?.message || err}`);
  return new ServerError('The local Whisper server did not transcribe the take. Check Voice settings, then try again.', { status: 503, code: 'STT_UNAVAILABLE' });
};

/**
 * Timed words for take `filename`, whose source second 0 plays at timeline `syncSec`, inside timeline `window`:
 * `{ words: [{ text, startSec, endSec }], sourceStartSec, sourceEndSec }`, words on the timeline clock.
 */
export async function transcribeCoverageTake({ filename, syncSec, window }) {
  const path = galleryVideo(filename);
  const [{ decodeSourceToWav }, core, { transcribe }] = await Promise.all([
    import('../lyricAlignment/pipeline.js'), import('../musicVideo/lyrics/lyricAlignCore.js'), import('../voice/stt.js'),
  ]);
  const wav = await decodeSourceToWav(path);
  const sourceStartSec = Math.max(0, window.startSec - syncSec);
  const sourceEndSec = Math.min(core.wavDurationSec(wav) ?? 0, window.endSec - syncSec);
  if (!(sourceEndSec > sourceStartSec)) return { words: [], sourceStartSec, sourceEndSec: Math.max(sourceStartSec, sourceEndSec) };
  if (sourceEndSec - sourceStartSec > TRANSCRIBE_MAX_SEC) {
    throw new ServerError(`Pick a range under ${TRANSCRIBE_MAX_SEC / 60} minutes to transcribe.`, { status: 400, code: 'RANGE_TOO_LONG' });
  }
  const region = core.sliceWav(wav, sourceStartSec, sourceEndSec);
  const chunks = [];
  for (const chunk of core.planAudioChunks(sourceEndSec - sourceStartSec)) {
    const { words = [] } = await transcribe(core.sliceWav(region, chunk.startSec, chunk.endSec), {
      verbose: true, prompt: '', mimeType: 'audio/wav', filename: 'coverage-take.wav',
    }).catch((err) => { throw sttUnavailable(err); });
    chunks.push({ ...chunk, words });
  }
  const offset = syncSec + sourceStartSec;
  const words = core.mergeChunkWords(chunks)
    .filter((word) => word.text.trim() && word.endSec > word.startSec)
    .map((word) => ({ text: word.text.trim().slice(0, 200), startSec: round3(offset + word.startSec), endSec: round3(offset + word.endSec) }));
  return { words, sourceStartSec: round3(sourceStartSec), sourceEndSec: round3(sourceEndSec) };
}

/**
 * A timecoded contact sheet of take `filename` (source 0 at timeline `syncSec`): the sheet image, its grid,
 * each tile's source and timeline time, and the hard cuts ffmpeg measured (null when that pass failed).
 */
export async function coverageContactSheet({ filename, syncSec, study = false }) {
  const path = galleryVideo(filename);
  const { inspectVideoVisuals, videoThumbnailUrl } = await import('../videoInspection.js');
  // Cuts in the same small room score well below the normal scene-change threshold.
  // Keep this more sensitive candidate list out of the normal coverage cache.
  const { detectVideoSceneCuts } = await import('../../lib/video/videoSceneCuts.js');
  const { meta, sheetName } = await inspectVideoVisuals(path, {
    cachePrefix: study ? 'study-sheet' : 'coverage-sheet',
    ...(study && { detectCuts: (file, options) => detectVideoSceneCuts(file, { ...options, threshold: 0.095 }) }),
    keyframeFractions: [], unreadableCode: 'VIDEO_UNREADABLE', unreadableMessage: `Could not read ${filename}`,
  });
  return {
    sheetUrl: videoThumbnailUrl(sheetName),
    columns: meta.sheetColumns,
    rows: meta.sheetRows,
    durationSec: meta.durationSec,
    tiles: meta.sheetTimesSec.map((sourceSec, index) => ({ index, sourceSec, timelineSec: round3(syncSec + sourceSec) })),
    cuts: Array.isArray(meta.cuts) ? meta.cuts.map((sec) => round3(syncSec + sec)) : null,
  };
}
