/**
 * Aligned lyric cues of a Track take (#23603).
 *
 * The cues ride on the take's `track_audio_intel` row (`lyricCues`), so they are keyed by
 * (track, audio filename) and drop with the row when the audio bytes change. Everything
 * that reads or writes them goes through here, so the storage can move without a route change.
 */

import { getTrackIntel, saveTrackIntelData } from '../trackAudioIntel/index.js';
import { normalizeLyricCues } from '../musicVideo/timedText.js';

/** The stored `{ cues, alignmentSource, audioFilename, updatedAt }` for a take, or null when none was saved. */
export async function getLyricCues(trackId, renderId) {
  const stored = (await getTrackIntel(trackId, renderId))?.lyricCues;
  return stored && Array.isArray(stored.cues) ? stored : null;
}

/**
 * Save a take's cues. `alignmentSource` is 'mms-fa' | 'whisper' for machine alignment and
 * 'manual' for an edit; an edit keeps the source it started from.
 */
export async function saveLyricCues(trackId, renderId, { cues, alignmentSource }) {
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
