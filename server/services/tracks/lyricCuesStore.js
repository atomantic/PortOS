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
import { keepHandStart } from '../lyricAlignment/pipeline.js';
import { normalizeLyricCues } from '../musicVideo/timedText.js';
import { mutateTrackRenders } from './index.js';
import { requireTrack } from './requireTrack.js';
import { correctSheetLine } from './trackLyricSheet.js';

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

/**
 * Save an edited cue list; it keeps the alignment source it started from. A line whose text
 * changed is corrected in the track's lyrics too, so the two texts stay the same. With `lineId`
 * only that line is taken from `cues`, so an editor with an old list cannot undo other lines.
 */
export function saveLyricEdit(trackId, renderId, { cues, lineId }) {
  return queue(trackId, async () => {
    const stored = (await getLyricCues(trackId, renderId))?.cues ?? [];
    let next = cues;
    if (lineId) {
      const line = cues.find((cue) => cue.id === lineId);
      if (!line || !stored.some((cue) => cue.id === lineId)) {
        throw new ServerError('This lyric line was changed by a newer alignment. Reload the lyrics, then edit it again.', { status: 409, code: 'LYRIC_LINE_CHANGED' });
      }
      next = stored.map((cue) => (cue.id === lineId ? line : cue));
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
 * Save a finished alignment of `lyrics` ('mms-fa' | 'whisper'). Starts set by hand while the model
 * ran are kept; lyrics edited meanwhile refuse the result rather than bring the old words back.
 */
export function saveAlignedLyricCues(trackId, renderId, { cues, alignmentSource, lyrics }) {
  return queue(trackId, async () => {
    if (sungLines((await requireTrack(trackId)).lyrics) !== sungLines(lyrics)) {
      throw new ServerError('The lyrics changed while they were aligning. Run Align again.', { status: 409, code: 'TRACK_LYRICS_CHANGED' });
    }
    const stored = new Map(((await getLyricCues(trackId, renderId))?.cues ?? []).map((cue) => [cue.id, cue]));
    return writeCues(trackId, renderId, { cues: cues.map((cue) => keepHandStart(stored.get(cue.id), cue)), alignmentSource });
  });
}
