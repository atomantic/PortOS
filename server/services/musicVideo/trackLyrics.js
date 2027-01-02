/**
 * Import the linked track's lyric sheet onto a Music Video project.
 *
 * A track in the music library carries the song's lyrics as a plain sheet
 * with `[Verse]`/`[Chorus]` headers and stage directions. The project needs
 * them as lyric cues (the sung lines) plus lyric markers (the structure), and
 * nothing else reads them off the track once the project exists. The
 * director's "Use track lyrics" button replaces the lines; the autopilot
 * kickoff imports only when the project has no lines, so a re-run never
 * overwrites lines the director edited.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { getTrack } from '../tracks/index.js';
import { getLyricCues } from '../tracks/lyricCuesStore.js';
import { updateProject as updateProjectEdit } from './projects/projectBoardEdits.js';
import { updateProject } from './projects/projects.js';
import { requireProject } from './requireProject.js';
import { lyricKey, parseLyricCues } from './timedText.js';

export const MAX_LYRIC_CUES = 2000;

// The project's `lyricAlignSource` names the audio a pass ran on, not the engine.
const PROJECT_ALIGN_SOURCE = { 'mms-fa': 'vocal-stem', whisper: 'master' };

// `startSet` belongs to the track's own editor; project cues are shared with other machines and do not have it.
const withoutStartSet = (cue) => {
  const rest = { ...cue };
  delete rest.startSet;
  return rest;
};

/**
 * The track's saved aligned cues when they still belong to the project: aligned against the
 * take that is the project's master audio, and for the lyric lines the sheet has now.
 * Null otherwise, and a track with no audio or no saved alignment imports its plain sheet.
 *
 * Each take has its own cues but the track has one sheet, so a word corrected on one take
 * leaves another take's line behind. Such a line takes the sheet's words and keeps the stored
 * line times, as long as most lines still agree and none moved: a line found at another
 * position means lines were added, removed or swapped, and the times would land on wrong lines.
 */
async function inheritableAlignedCues(track, sheetCues) {
  if (!track.audioFilename) return null;
  let stored;
  try {
    stored = await getLyricCues(track.id);
  } catch (err) {
    // A missing library file is a degraded state, not a failed import; anything else is real.
    if (err?.code !== 'TRACK_AUDIO_MISSING') throw err;
    return null;
  }
  const cues = stored?.cues;
  if (!stored || stored.audioFilename !== track.audioFilename || !Array.isArray(cues)) return null;
  if (!cues.some((cue) => typeof cue.startSec === 'number')) return null;
  if (cues.length !== sheetCues.length) return null;
  const sheetKeys = sheetCues.map((cue) => lyricKey(cue.text));
  const storedKeys = cues.map((cue) => lyricKey(cue.text));
  const same = storedKeys.map((key, index) => key === sheetKeys[index]);
  if (same.filter(Boolean).length * 2 < same.length) return null;
  const unplaced = new Set(storedKeys.filter((_key, index) => !same[index]));
  if (sheetKeys.some((key, index) => !same[index] && unplaced.has(key))) return null;
  return {
    ...stored,
    cues: cues.map((cue, index) => (same[index]
      ? withoutStartSet(cue)
      : { ...sheetCues[index], id: cue.id, startSec: cue.startSec, endSec: cue.endSec })),
  };
}

/**
 * @param {string} projectId
 * With `edit: true` the reply carries the edit result (`edit`, null when nothing was written) instead of the project.
 * @param {{ mode?: 'replace' | 'if-empty', edit?: boolean }} [options]
 * @returns {Promise<{ project?: object, edit?: object|null, imported: number, markers: number, skipped: string|null }>}
 */
export async function importTrackLyrics(projectId, { mode = 'replace', edit: answerEdit = false } = {}) {
  const project = await requireProject(projectId);
  const ifEmpty = mode === 'if-empty';
  const skip = (skipped) => ({ ...(answerEdit ? { edit: null } : { project }), imported: 0, markers: 0, skipped });
  if (ifEmpty && (project.lyricCues || []).length > 0) return skip('has-lyrics');
  if (!project.trackId) {
    if (ifEmpty) return skip('no-track');
    throw new ServerError('Link a track from the music library first', { status: 400, code: 'NO_TRACK' });
  }
  const track = await getTrack(project.trackId);
  if (!track) throw new ServerError('Linked track not found', { status: 404, code: 'NOT_FOUND' });
  const { cues, markers } = parseLyricCues(typeof track.lyrics === 'string' ? track.lyrics : '');
  if (cues.length === 0) {
    if (ifEmpty) return skip('no-track-lyrics');
    throw new ServerError('The linked track has no lyrics', { status: 422, code: 'NO_TRACK_LYRICS' });
  }
  if (cues.length > MAX_LYRIC_CUES) {
    throw new ServerError(`A project holds at most ${MAX_LYRIC_CUES} lyric cues`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  // Reuse the track's own alignment instead of re-running MMS_FA/Whisper over the same take.
  const aligned = await inheritableAlignedCues(track, cues);
  const patch = {
    lyricCues: aligned ? aligned.cues : cues,
    lyricMarkers: markers,
    ...(aligned ? {
      lyricTimingMasterFilename: track.audioFilename,
      ...(PROJECT_ALIGN_SOURCE[aligned.alignmentSource] ? { lyricAlignSource: PROJECT_ALIGN_SOURCE[aligned.alignmentSource] } : {}),
    } : {}),
  };
  const updated = await (answerEdit ? updateProjectEdit(project.id, patch) : updateProject(project.id, patch));
  console.log(`🎼 Imported ${cues.length} track lyric lines (${markers.length} markers${aligned ? ', pre-aligned' : ''}) into ${project.id}`);
  return { ...(answerEdit ? updated : { project: updated }), imported: cues.length, markers: markers.length, skipped: null, ...(aligned ? { aligned: true } : {}) };
}
