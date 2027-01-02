/**
 * Aligned lyric cues of a Track take (#23603).
 *
 * The cues ride on the take's `track_audio_intel` row (`lyricCues`), so they are keyed by
 * (track, audio filename) and drop with the row when the audio bytes change. Everything
 * that reads or writes them goes through here, so the storage can move without a route change.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { getTrackIntel, saveTrackIntelData } from '../trackAudioIntel/index.js';
import { cuesFromLyricsText } from '../lyricAlignment/index.js';
import { keepHandStart, settleAroundHandStarts } from '../lyricAlignment/pipeline.js';
import { normalizeLyricCues } from '../musicVideo/timedText.js';
import { mutateTrackRenders } from './index.js';
import { requireTrack } from './requireTrack.js';
import { correctSheetLine, takeIdOf } from './trackLyricSheet.js';

// One tail per track: an edit and a finishing alignment both write the cues and depend on the track's lyrics.
const queue = createRecordWriteQueue();

/** The stored `{ cues, alignmentSource, audioFilename, updatedAt }` for a take, or null when none was saved. */
export async function getLyricCues(trackId, renderId) {
  const stored = (await getTrackIntel(trackId, renderId))?.lyricCues;
  return stored && Array.isArray(stored.cues) ? stored : null;
}

async function writeCues(trackId, renderId, { cues, alignmentSource }) {
  const normalized = normalizeLyricCues(cues);
  const row = await saveTrackIntelData(trackId, renderId, (record) => ({
    lyricCues: {
      cues: normalized,
      alignmentSource: alignmentSource ?? record.lyricCues?.alignmentSource ?? 'manual',
      audioFilename: record.audioFilename,
      updatedAt: new Date().toISOString(),
    },
  }));
  return row.lyricCues;
}

/** One line with only the edited field changed; its word timings fit neither new text nor a new start. */
function editLine(cue, { text, startSec }) {
  if (startSec === undefined && text === cue.text) return cue;
  const next = { ...cue, ...(text === undefined ? {} : { text }) };
  for (const field of ['words', 'matched', 'suspect', 'unconfirmed', 'silentWords']) delete next[field];
  if (startSec !== undefined) Object.assign(next, { startSec, startSet: true, endSec: cue.endSec > startSec ? cue.endSec : null });
  return next;
}

/**
 * Save an edit: a whole list (`cues`), or the `text` or `startSec` of one stored `line`, so an
 * editor showing an old list cannot undo a field it did not change. The cues keep the alignment
 * source they started from. A line whose text changed is corrected in the track's lyrics too, so
 * the two texts stay the same.
 */
export function saveLyricEdit(trackId, renderId, { cues, line }) {
  return queue(trackId, async () => {
    const stored = (await getLyricCues(trackId, renderId))?.cues ?? [];
    let next = cues;
    if (line) {
      if (!stored.some((cue) => cue.id === line.id)) {
        throw new ServerError('A newer alignment replaced this lyric line, so nothing was saved. The list now shows the current lines: make the change again.', { status: 409, code: 'LYRIC_LINE_CHANGED' });
      }
      next = stored.map((cue) => (cue.id === line.id ? editLine(cue, line) : cue));
    }
    const edited = new Map(normalizeLyricCues(next).map((cue) => [cue.id, cue.text]));
    const corrected = stored.flatMap((cue, index) => (edited.has(cue.id) && edited.get(cue.id) !== cue.text ? [index] : []));
    if (corrected.length) {
      // Lyrics first: if the cues then fail to save, the same edit can be sent again.
      await mutateTrackRenders(trackId, (track) => {
        const before = [...stored];
        let lyrics = track.lyrics ?? '';
        for (const index of corrected) {
          const text = edited.get(before[index].id);
          lyrics = correctSheetLine(lyrics, before, index, text);
          before[index] = { ...before[index], text };
        }
        return lyrics === (track.lyrics ?? '') ? null : { patch: { lyrics } };
      });
    }
    return writeCues(trackId, renderId, { cues: next });
  });
}

const sungLines = (lyrics) => cuesFromLyricsText(lyrics ?? '').cues.map((cue) => cue.text).join('\n');

/**
 * Save a finished alignment of `lyrics` ('mms-fa' | 'whisper') to the take of `audioFilename`, even
 * when another take became active meanwhile. Starts set by hand while the model ran are kept, and
 * the lines that cross one are timed again or left without a start;
 * lyrics edited meanwhile refuse the result rather than bring the old words back.
 */
export function saveAlignedLyricCues(trackId, audioFilename, { cues, alignmentSource, lyrics, songEndSec }) {
  return queue(trackId, async () => {
    const track = await requireTrack(trackId);
    if (sungLines(track.lyrics) !== sungLines(lyrics)) {
      throw new ServerError('The lyrics changed while they were aligning. Run Align again.', { status: 409, code: 'TRACK_LYRICS_CHANGED' });
    }
    const renderId = takeIdOf(track, audioFilename);
    // A track can play a file that is in no take; that file is reachable only while it is active.
    if (!renderId && track.audioFilename !== audioFilename) {
      throw new ServerError('The take was removed while its lyrics were aligning. Run Align again.', { status: 409, code: 'TRACK_AUDIO_CHANGED' });
    }
    const stored = new Map(((await getLyricCues(trackId, renderId))?.cues ?? []).map((cue) => [cue.id, cue]));
    const kept = cues.map((cue) => keepHandStart(stored.get(cue.id), cue));
    return writeCues(trackId, renderId, { cues: settleAroundHandStarts(kept, { songEndSec }), alignmentSource });
  });
}
