/**
 * Shared, project-free lyric alignment (#23603).
 *
 * One audio file plus its lyric text in, timed cues out: MMS_FA CTC on a vocal
 * stem (with per-line repair), Whisper on a full mix, then vocable spreading,
 * voiced-end extension, silent-word flagging and section relabeling. Music
 * Video projects and Tracks both build on this; each owns its own persistence.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { relabelAnalysisSections } from '../../lib/lyricMarkers.js';
import { normalizeLyricCues, parseLyricCues } from '../musicVideo/timedText.js';
import { applyLyricAlignment, runLyricAlignment } from './pipeline.js';

export { applyLyricAlignment, decodeSourceToWav, runLyricAlignment } from './pipeline.js';

/** Cues from a lyric sheet (plain, LRC, SRT or VTT), with the sheet's section markers. */
export function cuesFromLyricsText(lyricsText, format = 'auto') {
  const { cues, markers } = parseLyricCues(lyricsText, format);
  return { cues: normalizeLyricCues(cues), markers };
}

/**
 * Align lyric text to an audio file.
 *
 * @param {object} options
 * @param {string} options.audioPath  full mix, used when there is no stem
 * @param {string} [options.vocalStemPath]  isolated vocal; selects MMS_FA CTC over Whisper
 * @param {string} [options.lyricsText]  the lyric sheet (any `parseLyricCues` format)
 * @param {object[]} [options.cues]  already-normalized cues, used instead of `lyricsText`
 * @param {string} [options.format]  `parseLyricCues` format hint for `lyricsText`
 * @param {string} [options.cueId]  re-align this line only
 * @param {object} [options.analysis]  audio analysis whose sections are relabeled from the lyric sheet
 * @param {object[]} [options.markers]  section markers for the relabeling (default: the sheet's own)
 * @returns {Promise<{ cues: object[], alignmentSource: 'mms-fa'|'whisper', usedVocalStem: boolean, sectionLabels: object[] }>}
 */
export async function alignLyricsToAudio({
  audioPath, vocalStemPath = null, lyricsText = '', cues: given = null, format = 'auto', cueId = null,
  analysis = null, markers = null, onProgress = () => {}, isCancelled, deps,
}) {
  const sheet = Array.isArray(given) ? { cues: given, markers: [] } : cuesFromLyricsText(lyricsText, format);
  const cues = sheet.cues;
  if (cues.length === 0) throw new ServerError('Add lyric lines before aligning words.', { status: 400, code: 'NO_LYRICS' });
  const cue = cueId ? cues.find((entry) => entry.id === cueId) : null;
  if (cueId && !cue) throw new ServerError('That lyric line is not in the lyrics.', { status: 404, code: 'NOT_FOUND' });
  const usedVocalStem = Boolean(vocalStemPath);
  onProgress({ stage: 'decoding' });
  const raw = await runLyricAlignment({
    audioPath: usedVocalStem ? vocalStemPath : audioPath,
    source: usedVocalStem ? 'vocal-stem' : 'master',
    cues, cue, onProgress, isCancelled, deps,
  });
  const aligned = applyLyricAlignment(raw, cues, { cueId });
  const sections = analysis && Array.isArray(analysis.sections)
    ? relabelAnalysisSections(analysis, aligned.cues, markers ?? sheet.markers).sections
    : [];
  return {
    cues: aligned.cues,
    alignmentSource: usedVocalStem ? 'mms-fa' : 'whisper',
    usedVocalStem,
    sectionLabels: sections.map(({ startSec, endSec, label }) => ({ startSec, endSec, label })),
    durationSec: raw.durationSec,
  };
}
