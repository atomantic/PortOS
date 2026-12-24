/**
 * User-triggered lyric alignment.
 *
 * Vocal stems use known-text MMS_FA CTC; legacy master-only callers retain Whisper until they
 * consent to separation. No models load at boot. Director cue boundaries and concurrent edits
 * survive.
 */

import { ServerError } from '../../../lib/errorHandler.js';
import { musicVideoAudioAnalysisSchema } from '../../../lib/musicVideo/musicVideoValidation.js';
import { getProject, updateProject } from '../projects/projects.js';
import { pickAlignmentPath } from './lyricAlignCore.js';
import { applyLyricAlignment, decodeSourceToWav, runLyricAlignment } from '../../lyricAlignment/index.js';
import { relabelAnalysisSections } from '../../../lib/lyricMarkers.js';
import { songSourceKey } from '../../../lib/musicVideo/musicVideoSongSource.js';

export { decodeSourceToWav };

const audioKey = (project) => `${songSourceKey(project)}\u0000${project?.vocalStemFilename ?? ''}`;
const textKey = (cues) => (cues || []).map((cue) => `${cue.id ?? ''}\u0000${cue.text ?? ''}`).join('\n');

/** The analysis with its sections named after the lyric sheet, or null when nothing changes. */
function relabeledAnalysis(project, cues) {
  const analysis = project.audioAnalysis;
  if (!analysis || !Array.isArray(analysis.sections)) return null;
  const next = relabelAnalysisSections(analysis, cues, project.lyricMarkers || []);
  if (JSON.stringify(next.sections) === JSON.stringify(analysis.sections)) return null;
  const parsed = musicVideoAudioAnalysisSchema.safeParse(next);
  return parsed.success ? parsed.data : null;
}

/**
 * Align one project's lyric cues. `cueId` re-aligns that line only: a timed
 * line uses its own slice; an untimed line uses full-song CTC context so a
 * repeated chorus keeps its own occurrence.
 */
export async function alignProjectLyrics(projectId, options = {}) {
  const onProgress = options.onProgress || (() => {});
  const checkCancel = () => {
    if (options.isCancelled?.()) throw Object.assign(new Error('cancelled'), { canceled: true });
  };
  const deps = {
    getProject,
    updateProject,
    resolveAudio: pickAlignmentPath,
    masterFilename: async (record) => (await import('../songAudio.js')).currentMasterFilename(record),
    requireCtcPlatform: async () => (await import('./lyricForcedAlign.js')).requireLyricAlignPlatform(),
    separateVocals: async (...args) => (await import('../vocalSeparation.js')).separateProjectVocals(...args),
    stemOfOldSong: async (record) => {
      if (!record.vocalStemFilename || !record.vocalStemMasterFilename) return false;
      const { resolveMasterAudioPath } = await import('../masterAudioPath.js');
      const { vocalStemMasterChanged } = await import('../vocalStem.js');
      return vocalStemMasterChanged(record, await resolveMasterAudioPath(record));
    },
    ...options.deps,
  };
  const cueId = options.cueId || null;
  let project = await deps.getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const cues = Array.isArray(project.lyricCues) ? project.lyricCues : [];
  if (cues.length === 0) {
    throw new ServerError('Add lyric lines before aligning words.', { status: 400, code: 'NO_LYRICS' });
  }
  const cue = cueId ? cues.find((entry) => entry.id === cueId) : null;
  if (cueId && !cue) throw new ServerError('That lyric line is no longer on the project.', { status: 404, code: 'NOT_FOUND' });

  const expectedTextKey = textKey(cues);
  // Explicit separation commits to CTC; refuse before provisioning Demucs.
  if (options.separateVocals === true) await deps.requireCtcPlatform();
  // A stem of the song's previous file is re-separated from the current one.
  if (options.separateVocals === true && (!project.vocalStemFilename || await deps.stemOfOldSong(project))) {
    onProgress({ stage: 'separating' });
    project = await deps.separateVocals(projectId, { onProgress, isCancelled: options.isCancelled });
    checkCancel();
  }
  const expectedAudioKey = audioKey(project);
  // A take replaced in place keeps the same track link, so audioKey cannot see it (#14793).
  const expectedMaster = await deps.masterFilename(project);
  onProgress({ stage: 'decoding' });
  const { path: audioPath, source } = await deps.resolveAudio(project);
  if (source === 'vocal-stem' && options.separateVocals !== true) await deps.requireCtcPlatform();
  const raw = await runLyricAlignment({
    audioPath, source, cues, cue, onProgress, isCancelled: options.isCancelled,
    deps: { decodeAudio: deps.decodeAudio, resolveTranscriber: deps.resolveTranscriber, forceAlign: deps.forceAlign },
  });
  checkCancel();

  const fresh = await deps.getProject(projectId);
  if (!fresh || audioKey(fresh) !== expectedAudioKey || (await deps.masterFilename(fresh)) !== expectedMaster) {
    throw new ServerError('The song changed while lyrics were aligning. Run Align words again.', { status: 409, code: 'MUSIC_VIDEO_AUDIO_CHANGED' });
  }
  const freshCues = Array.isArray(fresh.lyricCues) ? fresh.lyricCues : [];
  if (textKey(freshCues) !== expectedTextKey) {
    throw new ServerError('The lyric lines changed while they were aligning. Run Align words again.', { status: 409, code: 'LYRIC_ALIGN_TEXT_CHANGED' });
  }

  checkCancel();
  onProgress({ stage: 'saving', percent: 100 });
  const { cues: nextCues, silentWords } = applyLyricAlignment(raw, freshCues, { cueId });
  const stemPcm = raw.stemPcm;
  const kind = raw.kind;
  const matched = nextCues.reduce((sum, entry) => sum + (entry.words || []).filter((word) => word.conf === 'matched' || word.conf === 'manual').length, 0);
  console.log(`🎤 Aligned lyric words from the ${source} via ${kind} (${matched} words matched)`);
  // Provenance is project-wide, so only a whole-song pass may change it; one
  // re-aligned line leaves the other lines' timings as stale as they were.
  const patch = { lyricCues: nextCues, ...(cueId ? {} : { lyricAlignSource: source, ...(expectedMaster ? { lyricTimingMasterFilename: expectedMaster } : {}) }) };
  if (stemPcm) patch.lyricAlignSilentWords = silentWords.length;
  if (!cueId) {
    const analysis = relabeledAnalysis(fresh, nextCues);
    if (analysis) patch.audioAnalysis = analysis;
  }
  return deps.updateProject(projectId, patch);
}
