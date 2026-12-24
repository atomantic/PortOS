/** Explicit audio revisions: a song edited elsewhere mapped piecewise, or a range removed here (`removeSongRange`).
 *
 * Preview never persists or calls a provider. Apply saves the edit it replaces as a cut; receipts live on the
 * existing db-primary project, under its write lock.
 */
import { sha256File as sourceHash } from '../../lib/fileCore.js';
import { basename, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { canonicalSnapshotChecksum as checksum } from '../../lib/snapshotChecksum.js';
import { PATHS } from '../../lib/fileUtils.js';
import { formatTimecode } from '../../lib/primitives/timecode.js';
import { assertSongAudioCurrent } from '../../lib/musicVideo/musicVideoSongAudio.js';
import { MIN_REMOVED_SEC, songRangeCut } from '../../lib/musicVideo/musicVideoSongRange.js';
import { presentMusicVideoDependencies } from '../../lib/musicVideo/musicVideoDependencies.js';
import { withOwnSpan } from '../../lib/musicVideo/musicVideoLayers.js';
import { isPerformanceScene } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { getProject, mutateProjectRecord } from './projects/projects.js';
import { requireProject } from './requireProject.js';
import { saveCutOf } from './cuts/cuts.js';
import { musicVideoEvents } from './events.js';
import { cutSongFile } from './songCut.js';
import { deleteMusicTrack } from '../pipeline/musicLibrary.js';
import { checkAudioTrackGrowth } from '../videoTimeline/audioTrackLimit.js';
import { applyProjectPatch, CLEARED_VOCAL_STEM } from './projects/projectsLogic.js';

const refuse = (message, status = 409) => new ServerError(message, { status, code: 'AUDIO_TIMING_INVALID' });
const projectBasis = (project) => checksum(presentMusicVideoDependencies(project));
const MIN_SONG_SEC = 1;
const time = (value) => Math.round(value * 1000) / 1000;

function mapWindow(intervals, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const pieces = intervals.filter((row) => row.oldStartSec < end && row.oldEndSec > start);
  if (!pieces.length || pieces[0].oldStartSec > start || pieces.at(-1).oldEndSec < end) return null;
  const offset = pieces[0].newStartSec - pieces[0].oldStartSec;
  for (let i = 0; i < pieces.length; i++) {
    if (Math.abs(pieces[i].newStartSec - pieces[i].oldStartSec - offset) > 0.0001
      || (i && pieces[i].oldStartSec !== pieces[i - 1].oldEndSec)) return null;
  }
  return { startSec: time(start + offset), endSec: time(end + offset) };
}

function mapTimed(items, intervals) {
  return (items || []).map((item) => {
    const mapped = mapWindow(intervals, item.startSec, item.endSec);
    return { ...item, ...(mapped || { startSec: null, endSec: null }),
      ...(item.words ? { words: mapped ? mapTimed(item.words, intervals).filter((word) => word.startSec != null) : [] } : {}),
      ...(!mapped && 'matched' in item ? { matched: 0 } : {}) };
  });
}

// What stops any change to the song's timing now.
async function timingBlockers(project) {
  const { songWorkBlocker } = await import('./songRevision.js');
  const blockers = [];
  if (['code', 'document'].includes(project.composition?.mode)) blockers.push('Authored code/document compositions need manual timing revision.');
  if (project.composition?.mode === 'blender') blockers.push('A Blender film is timed in its scripts: retime the shots there, then sync shots from scripts.');
  if ((project.revisions || []).some((revision) => !['complete', 'completed', 'canceled', 'failed'].includes(revision.status))) blockers.push('Finish or cancel the active repair before changing audio timing.');
  if (project.status === 'rendering' || (project.productionRuns || []).some((run) => ['running', 'queued'].includes(run.status))) blockers.push('Wait for active production to finish.');
  else if (songWorkBlocker(project)) blockers.push(`${songWorkBlocker(project)}.`);
  if ((project.audioTimingRevisions || []).length >= 100) blockers.push('This project has reached 100 timing revisions; clone it to continue.');
  return blockers;
}

const clock = (sec) => formatTimecode(sec, 1);

// Board Undo holds shots timed on the previous song; the cut is the way back to them.
async function announceSavedCut(projectId) {
  (await import('./boardUndo.js')).clearBoardUndo(projectId);
  musicVideoEvents.emit('cuts', { projectId });
}

async function prepare(project, input) {
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const { resolveMasterAudioPath } = await import('./masterAudioPath.js');
  const { analyzeAudioFile } = await import('../../lib/audioAnalysis.js');
  const oldPath = await resolveMasterAudioPath(project);
  const newPath = await resolveMasterAudioPath({ trackId: input.targetTrackId });
  if (oldPath === newPath) throw refuse('Choose a separate edited track so the original audio remains available.');
  const [oldHash, newHash, oldAnalysis, analysis] = await Promise.all([
    sourceHash(oldPath), sourceHash(newPath),
    analyzeAudioFile(oldPath), analyzeAudioFile(newPath),
  ]);
  const [oldAfter, newAfter] = await Promise.all([sourceHash(oldPath), sourceHash(newPath)]);
  if (oldHash !== oldAfter || newHash !== newAfter) throw refuse('Audio changed during analysis. Preview again.');
  if (!oldAnalysis?.durationSec || !analysis?.durationSec) throw refuse('Both source audio files must decode before timing can be mapped.');
  if (oldAnalysis.truncatedAtSec || analysis.truncatedAtSec) throw refuse('Full audio analysis is required; these files exceed the analyzer duration limit.');
  const intervals = input.intervals.map((row) => ({ ...row,
    newEndSec: time(row.newStartSec + row.oldEndSec - row.oldStartSec),
    status: row.newStartSec === row.oldStartSec ? 'unchanged' : 'moved',
  }));
  let oldEnd = 0;
  let newEnd = 0;
  const gaps = [];
  for (const row of intervals) {
    if (row.oldEndSec <= row.oldStartSec || row.oldStartSec < oldEnd || row.newStartSec < newEnd
      || row.oldEndSec > oldAnalysis.durationSec || row.newEndSec > analysis.durationSec) {
      throw refuse('Intervals must be ordered, non-overlapping, positive, and inside both audio files.', 400);
    }
    if (row.oldStartSec > oldEnd) gaps.push({ status: 'deleted', oldStartSec: oldEnd, oldEndSec: row.oldStartSec });
    if (row.newStartSec > newEnd) gaps.push({ status: 'inserted', newStartSec: newEnd, newEndSec: row.newStartSec });
    oldEnd = row.oldEndSec;
    newEnd = row.newEndSec;
  }
  if (oldEnd < oldAnalysis.durationSec) gaps.push({ status: 'deleted', oldStartSec: oldEnd, oldEndSec: oldAnalysis.durationSec });
  if (newEnd < analysis.durationSec) gaps.push({ status: 'inserted', newStartSec: newEnd, newEndSec: analysis.durationSec });
  const scenes = (project.scenes || []).map((scene) => {
    const mapped = mapWindow(intervals, scene.startSec, scene.endSec);
    return { ...scene, ...(mapped || {}) };
  });
  const { findStalePerformanceTakes } = await import('./performanceShot.js');
  const stale = await findStalePerformanceTakes({ ...project, scenes }, newPath);
  const affectedShots = (project.scenes || []).map((scene) => {
    const mapped = mapWindow(intervals, scene.startSec, scene.endSec);
    const performance = isPerformanceScene(scene);
    const moved = mapped && (mapped.startSec !== scene.startSec || mapped.endSec !== scene.endSec);
    const repair = stale.find((entry) => entry.sceneId === scene.sceneId);
    return { sceneId: scene.sceneId, label: scene.label, oldStartSec: scene.startSec, oldEndSec: scene.endSec,
      newStartSec: mapped?.startSec ?? null, newEndSec: mapped?.endSec ?? null,
      status: !mapped ? 'ambiguous' : moved ? 'moved' : 'unchanged',
      takeIds: (scene.takes || []).map((take) => take.takeId),
      selectedAssetId: scene.videoHistoryId || scene.referenceImageId || null,
      repairRequired: Boolean(performance && (moved || repair)),
      reason: !mapped ? 'Split or retime this shot before applying: its source window crosses an edit or has no timing.'
        : performance && moved ? 'Moved performance requires a supported source-audio repair; no footage will be stretched.'
          : repair?.reason || null };
  });
  const blockers = [...affectedShots.filter((shot) => shot.status === 'ambiguous').map((shot) => `${shot.label || shot.sceneId}: ${shot.reason}`),
    ...await timingBlockers(project)];
  const basis = checksum({ project: projectBasis(project), input, oldHash, newHash });
  const repairs = affectedShots.filter((shot) => shot.repairRequired);
  return { basis, intervals, gaps, affectedShots, blockers, canApply: blockers.length === 0,
    estimate: { minGenerations: 0, maxGenerations: repairs.length, maxSeconds: time(repairs.reduce((sum, shot) => sum + (shot.newEndSec - shot.newStartSec || 0), 0)), costUsd: null },
    oldDurationSec: oldAnalysis.durationSec, newDurationSec: analysis.durationSec,
    analysis, scenes };
}

export async function previewAudioTiming(id, input) {
  const preview = await prepare(await getProject(id), input);
  const { analysis, scenes, ...publicPreview } = preview;
  return publicPreview;
}

export async function applyAudioTiming(id, { basis, ...input }) {
  const before = await requireProject(id);
  const receipt = (before.audioTimingRevisions || []).find((revision) => revision.basis === basis);
  if (receipt) {
    if (checksum(receipt.input) !== checksum(input)) throw refuse('The applied preview belongs to another mapping.');
    return { project: before, revision: receipt, alreadyApplied: true };
  }
  const preview = await prepare(before, input);
  if (preview.basis !== basis) throw refuse('Project or source audio changed. Preview this mapping again.');
  if (!preview.canApply) throw refuse(preview.blockers.join(' '));
  const applied = await mutateProjectRecord(id, async (current, { storedProject, client }) => {
    const existing = (current.audioTimingRevisions || []).find((revision) => revision.basis === basis);
    if (existing) return { project: current, revision: existing, alreadyApplied: true };
    if (projectBasis(current) !== projectBasis(before)) throw refuse('Project changed while preparing Apply. Preview again.');
    const revision = { version: 1, basis, input, appliedAt: new Date().toISOString(), affectedShots: preview.affectedShots };
    const next = applyProjectPatch(current, { trackId: input.targetTrackId, uploadedAudioFilename: null,
      ...(current.trackRenderId ? { trackRenderId: null } : {}) });
    const cut = await saveCutOf(storedProject, { label: 'Before the edited song' }, { client });
    return { cut, project: { ...next, scenes: preview.scenes.map((scene) => withOwnSpan({ ...scene, beatAligned: false, sectionIndex: null })), previousSongCuts: null,
      audioAnalysis: preview.analysis, status: 'analyzed', renderHistoryId: null,
      midiTranscription: null, ...CLEARED_VOCAL_STEM, performanceConditioningSource: 'master',
      lyricTimingMasterFilename: preview.analysis.masterFilename || null,
      lyricCues: mapTimed(current.lyricCues, preview.intervals), phrases: mapTimed(current.phrases, preview.intervals),
      ...(current.composition ? { composition: { ...next.composition, posterSec: null, textCues: mapTimed(current.composition.textCues, preview.intervals) } } : {}),
      audioTimingRevisions: [...(current.audioTimingRevisions || []), revision] }, revision, alreadyApplied: false };
  });
  if (applied.alreadyApplied) return applied;
  await announceSavedCut(id);
  return { ...applied, project: await getProject(id) };
}

async function prepareRemoval(project, range) {
  const analysis = project.audioAnalysis;
  if (!analysis?.durationSec) throw new ServerError('Analyze the song before removing a part of it', { status: 422, code: 'NOT_ANALYZED' });
  if (analysis.features?.truncatedAtSec) throw refuse('Full audio analysis is required; this song exceeds the analyzer duration limit.');
  const { resolveMasterAudioPath } = await import('./masterAudioPath.js');
  const masterPath = await resolveMasterAudioPath(project);
  assertSongAudioCurrent(project, basename(masterPath));
  const cut = songRangeCut(range, analysis.durationSec);
  if (cut.lengthSec < MIN_REMOVED_SEC) throw refuse('Choose a range inside the song, at least 0.1 seconds long.', 400);
  if (cut.durationSec < MIN_SONG_SEC) throw refuse(`Leave at least ${MIN_SONG_SEC} second of the song.`, 400);
  const fromSha256 = await sourceHash(masterPath);
  const blockers = await timingBlockers(project);
  if (['pending', 'running', 'failed'].includes(project.songRevision?.retime?.status)) blockers.push('Finish timing the lyrics to the new song first.');
  return { cut, masterPath, fromSha256, blockers, basis: checksum({ project: projectBasis(project), input: range, oldHash: fromSha256 }) };
}

/** The song and vocal stem without the range, filed where the project plays them: a take of its track, or a new upload. */
async function makeEditedSong(project, { cut, masterPath }) {
  const files = [];
  let take = null;
  const discard = async () => {
    if (take) {
      const { mutateTrackRenders, deleteRenderPatch } = await import('../tracks/index.js');
      await mutateTrackRenders(project.trackId, (track) => {
        const patch = deleteRenderPatch(track, take.renderId);
        return patch && { renders: patch.renders };
      });
    }
    await Promise.all(files.map(deleteMusicTrack));
  };
  const make = async () => {
    const add = async (path) => { const filename = await cutSongFile(path, cut); files.push(filename); return filename; };
    const song = await add(masterPath);
    const { resolveVocalStemPath, vocalStemMasterChanged } = await import('./vocalStem.js');
    const stem = project.vocalStemFilename && !vocalStemMasterChanged(project, masterPath) ? await add(resolveVocalStemPath(project)) : null;
    const toSha256 = await sourceHash(join(PATHS.music, song));
    if (project.trackId) {
      const { appendImportedTake } = await import('../tracks/importTake.js');
      take = await appendImportedTake(project.trackId, { audioFilename: song, title: 'Video edit', durationSec: cut.durationSec });
    }
    return { song, stem, toSha256, discard, source: take ? { trackRenderId: take.renderId } : { uploadedAudioFilename: song } };
  };
  return make().catch(async (err) => { await discard(); throw err; });
}

/** `current` playing the edited song, with everything on its timeline moved over the removed range. */
async function withoutRange(current, plan, edited, input) {
  const { removeRangeFromProject } = await import('./rangeRemoval.js');
  const { alignmentBasisMatches, carryStoryboardApproval, productionAlignmentBasis } = await import('./productionReview.js');
  const { assertBoardHoldsShotLengths } = await import('../storyboards/followShots.js');
  const { fields, changes } = removeRangeFromProject(current, plan.cut, { masterFilename: edited.song });
  assertBoardHoldsShotLengths(current, fields.scenes);
  const revision = { version: 1, basis: plan.basis, input, appliedAt: new Date().toISOString(),
    removed: { startSec: plan.cut.startSec, endSec: plan.cut.endSec, fromSha256: plan.fromSha256, toSha256: edited.toSha256 } };
  const next = { ...applyProjectPatch(current, edited.source), ...fields, previousSongCuts: null,
    status: current.status === 'complete' ? 'ready' : current.status, renderHistoryId: null,
    ...(current.lyricTimingMasterFilename ? { lyricTimingMasterFilename: edited.song } : {}),
    ...(edited.stem ? { vocalStemFilename: edited.stem, vocalStemMasterFilename: edited.song, vocalStemDerived: current.vocalStemDerived ?? null,
      performanceConditioningSource: current.performanceConditioningSource ?? null } : {}),
    audioTimingRevisions: [...(current.audioTimingRevisions || []), revision] };
  // Word times verified by ear are still right: the words and the song moved together.
  if (alignmentBasisMatches(current, current.productionReview?.alignmentBasis)) {
    next.productionReview = { ...next.productionReview, alignmentBasis: productionAlignmentBasis(next) };
  }
  return { project: carryStoryboardApproval(current, next, 'Removed part of the song'), revision, changes };
}

/**
 * Take `{ startSec, endSec }` out of the song and close the gap across the whole edit. The video gets its own
 * take of the song (`trackRenderId`), so its library track and other videos on it keep their audio. `preview`
 * answers what would change and a `basis`; sent back, the basis makes a retry of an applied removal a no-op.
 */
export async function removeSongRange(id, { preview = false, basis = null, ...input }) {
  const before = await requireProject(id);
  const receiptOf = (project) => (basis ? (project.audioTimingRevisions || []).find((revision) => revision.basis === basis) : undefined);
  if (!preview && receiptOf(before)) return { project: before, revision: receiptOf(before), alreadyApplied: true };
  const plan = await prepareRemoval(before, input);
  const { cut, blockers } = plan;
  if (preview) {
    const { removeRangeFromProject } = await import('./rangeRemoval.js');
    return { basis: plan.basis, startSec: cut.startSec, endSec: cut.endSec, removedSec: cut.lengthSec, newDurationSec: cut.durationSec,
      ...removeRangeFromProject(before, cut, { masterFilename: basename(plan.masterPath) }).changes, blockers, canApply: !blockers.length };
  }
  if (basis && basis !== plan.basis) throw refuse('The project or its song changed. Check the range again.');
  if (blockers.length) throw refuse(blockers.join(' '));
  const edited = await makeEditedSong(before, plan);
  const applied = await mutateProjectRecord(id, async (current, { storedProject, client }) => {
    const receipt = receiptOf(current);
    if (receipt) return { project: current, revision: receipt, alreadyApplied: true };
    if (projectBasis(current) !== projectBasis(before)) throw refuse('The project changed while the song was cut. Try again.');
    const next = await withoutRange(current, plan, edited, input);
    await checkAudioTrackGrowth(current.audioLayers?.length || 0, next.project.audioLayers?.length || 0, 'AUDIO_LAYER_LIMIT');
    return { ...next, alreadyApplied: false,
      cut: await saveCutOf(storedProject, { label: `Before removing ${clock(cut.startSec)} to ${clock(cut.endSec)}` }, { client }) };
  }).catch(async (err) => { await edited.discard(); throw err; });
  if (applied.alreadyApplied) {
    await edited.discard();
    return applied;
  }
  await announceSavedCut(id);
  console.log(`✂️ Music Video ${id.slice(0, 11)}: removed ${cut.lengthSec}s of the song, previous edit kept as ${applied.cut.id}`);
  await followOnBoard(before, applied.project);
  return { ...applied, project: await getProject(id) };
}

/** Give a storyboard that times the shots their new lengths, or its next edit would put the old ones back. */
async function followOnBoard(before, project) {
  const { applyShotEditToBoard, boardFollowsShots, panelLength } = await import('../storyboards/followShots.js');
  if (!boardFollowsShots(project)) return;
  const lengths = (scenes) => new Map(scenes.map(panelLength).filter(Boolean));
  const [was, now] = [lengths(before.scenes), lengths(project.scenes)];
  await applyShotEditToBoard(project, { lengths: [...now].filter(([panelId, seconds]) => was.get(panelId) !== seconds),
    remove: [...was.keys()].filter((panelId) => !now.has(panelId)) });
}
