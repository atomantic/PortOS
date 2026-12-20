/**
 * Music Video — start a project from a library track with the track's cached audio intelligence already on it.
 *
 * Music Video — start a project from a library track with the track's cached audio intelligence
 * already on it: beat/section/key analysis, an aligned lyric sheet, the Demucs vocal stem and the
 * MuScriptor MIDI transcription. Nothing is measured here; each piece the track does not have yet is
 * skipped and reported in `seeded`, so the director's own Analyze / Align / Separate steps stay available.
 */

import { ServerError } from '../../../lib/errorHandler.js';
import { relabelAnalysisSections } from '../../../lib/lyricMarkers.js';
import { listSeparatedStems } from '../../stemSeparation/index.js';
import { getTrackIntel, resolveTrackAudio } from '../../trackAudioIntel/index.js';
import { statMusicTrack } from '../../pipeline/musicLibrary.js';
import { requireTrack } from '../../tracks/requireTrack.js';
import { createProject, deleteProject, mutateProjectRecord, setProjectAnalysis } from '../projects.js';
import { setMidiTranscription } from '../projectsLogic.js';
import { requireProject } from '../requireProject.js';
import { importTrackLyrics } from '../trackLyrics.js';
import { attachLibraryVocalStem } from '../vocalStem.js';

// The 4-stem and 6-stem vocal is the cleaner isolation; the 2-stem split is the fallback.
const VOCAL_STEM_MODES = ['4-stem', '6-stem', 'vocals-2'];

async function cachedVocalStem(audioPath) {
  const modes = await listSeparatedStems(audioPath);
  for (const mode of VOCAL_STEM_MODES) {
    const filename = modes[mode]?.vocals;
    if (filename && await statMusicTrack(filename)) return filename;
  }
  return null;
}

/** @returns {Promise<{ project: object, seeded: { analysis: boolean, lyrics: boolean, lyricsAligned: boolean, vocalStem: boolean, midi: boolean } }>} */
export async function createProjectFromTrack({ trackId, name }) {
  const track = await requireTrack(trackId);
  if (!track.audioFilename) throw new ServerError('Give the track audio before making a music video from it', { status: 409, code: 'NO_AUDIO' });
  const audio = await resolveTrackAudio(trackId);
  const [intel, vocalStem] = await Promise.all([getTrackIntel(trackId), cachedVocalStem(audio.path)]);

  const created = await createProject({ name: name || track.title, trackId });
  const seeded = { analysis: false, lyrics: false, lyricsAligned: false, vocalStem: false, midi: false };
  try {
    if (typeof track.lyrics === 'string' && track.lyrics.trim()) {
      const imported = await importTrackLyrics(created.id, { mode: 'if-empty' });
      seeded.lyrics = imported.imported > 0;
      seeded.lyricsAligned = imported.aligned === true;
    }
    if (intel?.audioAnalysis) {
      const current = await requireProject(created.id);
      const analysis = { ...intel.audioAnalysis, ...(intel.waveformPeaks && { waveformPeaks: intel.waveformPeaks }) };
      await setProjectAnalysis(created.id, relabelAnalysisSections(analysis, current.lyricCues, current.lyricMarkers), current);
      seeded.analysis = true;
    }
    if (vocalStem) {
      await attachLibraryVocalStem(created.id, { filename: vocalStem, sourcePath: audio.path });
      seeded.vocalStem = true;
    }
    const midi = intel?.midiTranscription;
    if (midi?.filename && await statMusicTrack(midi.filename)) {
      const { filename, model, createdAt } = midi;
      await mutateProjectRecord(created.id, (current) => ({
        project: setMidiTranscription(current, { filename, ...(model && { model }), ...(createdAt && { createdAt }) }),
      }), { presentProject: false });
      seeded.midi = true;
    }
  } catch (err) {
    // A half-seeded record is worse than none: the director would not know which pieces it lacks.
    await deleteProject(created.id).catch((cleanup) => console.warn(`⚠️ Could not remove the half-made project ${created.id}: ${cleanup.message}`));
    throw err;
  }
  return { project: await requireProject(created.id), seeded };
}
