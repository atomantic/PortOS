/** What a Music Video cut keeps from a project, and the project record a restore of it makes (pure). */
import { assertMusicVideoMediaSelections } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { sameSongSource, SONG_SOURCE_FIELDS } from '../../../lib/musicVideo/musicVideoSongSource.js';
import { applyProjectPatch } from '../projects/projectRecordLogic.js';
import { shotsLeaveBoard } from '../projects/projectRestore.js';
import { touchProjectRecord } from '../projects/projectRecordUpdate.js';
import { ensureSceneTakes, TAKE_SLOT } from '../takes.js';

// What was made from the song a cut plays, put back with it so a hand-set tempo, the section names and the vocal stem
// survive a change of song. `audioTimingRevisions` is what the approvals and lip-sync takes were checked against.
const SONG_STATE_FIELDS = ['audioAnalysis', 'midiTranscription', 'vocalStemFilename', 'vocalStemMasterFilename', 'vocalStemDerived',
  'performanceConditioningSource', 'audioTimingRevisions'];
// `lyricMarkers` point into `lyricCues`, and `lyricTimingMasterFilename` names the file those cues were timed on.
const EDIT_FIELDS = [...SONG_SOURCE_FIELDS, 'audioLayers', 'soundBed', 'lyricCues', 'lyricMarkers', 'lyricTimingMasterFilename',
  'phrases', 'composition', 'filmLook', 'renderHistoryId', 'previousSongCuts'];
// Timed on the song beside the shots; removing a range moves and trims them too (rangeRemoval.js).
const TIMED_FIELDS = ['titleCard', 'voiceOverLines', 'previz'];
// The basis names the timing `draft.timingStatus` was verified on; it matches only that timing again.
const REVIEW_FIELDS = ['draft', 'alignmentBasis'];

// Only fields the record has: approvals hash the edit, where a missing field and an empty one differ.
const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));
// `target` with each of `keys` as `source` has it, or gone when `source` does not have it.
const putBack = (target, source, keys) => ({ ...Object.fromEntries(Object.entries(target || {}).filter(([key]) => !keys.includes(key))), ...pick(source, keys) });

const settled = (revision) => (revision?.status === 'selected' ? revision : null);

/** The edit of `project` a cut stores: no takes, approvals or history. */
export function cutDataOf(project) {
  return structuredClone({
    ...pick(project, [...EDIT_FIELDS, ...SONG_STATE_FIELDS]),
    timed: pick(project, TIMED_FIELDS),
    audioTimingRevisions: project.audioTimingRevisions ?? [],
    scenes: (project.scenes || []).map(({ takes: _takes, lastFailure: _lastFailure, ...shot }) => shot),
    productionReview: pick(project.productionReview, REVIEW_FIELDS),
    // The song's own style and the song change these shots were re-timed for. Candidates still being chosen are not part of an edit.
    songStyle: project.concept?.songStyle ?? null,
    songRevision: settled(project.songRevision),
  });
}

// A shot keeps every take it has now, plus one for each selection it no longer lists.
function restoreShot(shot, current, now) {
  const kept = current ? ensureSceneTakes(current, now) : [];
  const takes = ensureSceneTakes({ ...shot, takes: kept }, now, 'manual').map((take) => (
    take.status === 'rejected' && TAKE_SLOT[take.kind] && shot[TAKE_SLOT[take.kind]] === take.assetId ? { ...take, status: 'candidate' } : take));
  return {
    ...shot,
    ...(takes.length || current?.takes ? { takes } : {}),
    ...(current?.lastFailure !== undefined ? { lastFailure: current.lastFailure } : {}),
  };
}

/** The number of a project's next song revision, above every one it has recorded: open pages drop revision events numbered at or below the last they saw. */
export const nextRevisionSequence = (project) => Math.max(0, ...[project.songRevision, ...(project.songRevisionHistory || [])].map((entry) => entry?.sequence || 0)) + 1;

// Songs still being generated or chosen were paid for and stay; a song already in use gives way to the cut's.
function restoreSongRevision(project, saved) {
  const current = project.songRevision ?? null;
  if (current && !settled(current) && current.status !== 'canceled') return {};
  if (!current && !saved) return {};
  const history = project.songRevisionHistory || [];
  return {
    songRevision: saved && { ...saved, sequence: nextRevisionSequence(project) },
    ...(current && current.id !== saved?.id && !history.some((entry) => entry.id === current.id)
      ? { songRevisionHistory: [...history, current] } : {}),
  };
}

// The project on the cut's song. A cut from before it kept what was made from its song leaves that to be made again.
function onCutSong(project, data) {
  const base = applyProjectPatch(project, { ...Object.fromEntries(SONG_SOURCE_FIELDS.map((key) => [key, data[key] ?? null])), soundBed: data.soundBed ?? null });
  if (!data.audioTimingRevisions) return base;
  return { ...putBack(base, data, SONG_STATE_FIELDS), ...(data.audioAnalysis ? { status: project.status === 'draft' ? 'analyzed' : project.status } : {}) };
}

function restoredStatus(project, base, renderHistoryId, songChanged) {
  if (renderHistoryId) return songChanged || renderHistoryId !== project.renderHistoryId ? 'complete' : base.status;
  if (base.status !== 'complete') return base.status;
  return base.audioAnalysis ? 'ready' : 'draft';
}

/**
 * The next record with a cut's edit on the board. `renderDependencies` is what the cut's final was
 * rendered from, given only when that final replaces the current one.
 */
export function restoreCutRecord(project, data, { renderDependencies = null, now = new Date().toISOString() } = {}) {
  // Another song drops everything made from the current one first; the cut's own timing then goes on top.
  const songChanged = !sameSongSource(project, data);
  const base = songChanged ? onCutSong(project, data) : project;
  const shots = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const scenes = data.scenes.map((shot) => restoreShot(shot, shots.get(shot.sceneId), now));
  // A cut from before it kept `timed` says nothing about those fields, so the current ones stay.
  const edit = data.timed ? putBack(base, data.timed, TIMED_FIELDS) : base;
  const next = touchProjectRecord(putBack(edit, data, EDIT_FIELDS), structuredClone({
    scenes,
    status: restoredStatus(project, base, data.renderHistoryId, songChanged),
    ...restoreSongRevision(project, data.songRevision),
    ...(songChanged && base.concept ? { concept: { ...base.concept, songStyle: data.songStyle ?? '' } } : {}),
    ...(project.productionReview || data.productionReview.draft ? { productionReview: putBack(base.productionReview, data.productionReview, REVIEW_FIELDS) } : {}),
    ...((data.renderHistoryId ?? null) !== (project.renderHistoryId ?? null) ? { renderDependencies } : {}),
    // A board that times the shots would write over the returned ones at its next edit, so stop following it.
    ...(project.storyboardSync === true && shotsLeaveBoard(project.scenes, scenes) ? { storyboardSync: false } : {}),
  }));
  assertMusicVideoMediaSelections(next);
  return next;
}
