/** Named cuts of a Music Video (#25763): save the current edit, list, restore and delete saved ones. */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { trimTo } from '../../../lib/textUtils.js';
import { CUT_LABEL_MAX } from '../../../lib/musicVideo/routeValidation/cuts.js';
import { sameSongSource } from '../../../lib/musicVideo/musicVideoSongSource.js';
import { TAKE_SLOT } from '../../../lib/musicVideo/musicVideoLayers.js';
import { projectAudioLayers } from '../audioLayers.js';
import { musicVideoEvents } from '../events.js';
import { missingMediaSelections, KIND_OF_SLOT } from '../mediaPool.js';
import { getStoredProjectRecord, mutateProjectRecord, withProjectMediaMutation } from '../projects/projects.js';
import { cutDataOf, restoreCutRecord } from './cutRecord.js';
import { cutSummary, getCut, insertCut, listCutRows, removeCut } from './cutStore.js';

const notFound = (what) => new ServerError(`${what} not found`, { status: 404, code: 'NOT_FOUND' });

async function requireStoredProject(projectId) {
  const project = await getStoredProjectRecord(projectId);
  if (!project) throw notFound('Project');
  return project;
}

async function requireCut(projectId, cutId) {
  const cut = await getCut(projectId, cutId);
  if (!cut) throw notFound('Cut');
  return cut;
}

/**
 * Save `project` (the stored record) as a cut and answer its list row. Call it inside the project
 * mutation that is about to change the edit, with that mutation's `client`.
 */
export async function saveCutOf(project, { label, note = null }, { client = null } = {}) {
  const cut = {
    id: `mvcut-${randomUUID()}`, projectId: project.id, label: trimTo(label, CUT_LABEL_MAX), note: note || null,
    createdAt: new Date().toISOString(), data: cutDataOf(project),
  };
  await insertCut(cut, { client });
  return cutSummary(cut);
}

export async function listCuts(projectId) {
  await requireStoredProject(projectId);
  return listCutRows(projectId);
}

/** Save the current edit. Held under the project write queue, so it never captures half of another edit. */
export async function saveCut(projectId, input) {
  const cut = await withProjectMediaMutation(async () => saveCutOf(await requireStoredProject(projectId), input));
  console.log(`🎬 Music Video ${projectId.slice(0, 11)}: saved cut ${cut.id} (${cut.shotCount} shots)`);
  musicVideoEvents.emit('cuts', { projectId });
  return cut;
}

// A still or clip deleted since the cut was saved leaves its slot empty; the rest of the edit still comes back.
async function withoutMissingMedia(stored, data) {
  const missing = new Set(await missingMediaSelections(stored, data));
  let next = data;
  if (missing.size) {
    next = { ...data, scenes: data.scenes.map((scene) => ({ ...scene, ...Object.fromEntries(Object.entries(TAKE_SLOT)
      .filter(([slot, field]) => scene[field] && missing.has(`${KIND_OF_SLOT[slot]}:${scene[field]}`)).map(([, field]) => [field, null])) })) };
  }
  let renderDependencies = null;
  if (data.renderHistoryId && data.renderHistoryId !== stored.renderHistoryId) {
    const { resolveRenderVideoFile } = await import('../render/finalRenderFile.js');
    const resolved = await resolveRenderVideoFile(data.renderHistoryId);
    if (!resolved) {
      missing.add(`video:${data.renderHistoryId}`);
      next = { ...next, renderHistoryId: null };
    } else if (resolved.entry.musicVideoProjectId === stored.id) renderDependencies = resolved.entry.musicVideoRenderDependencies || null;
  }
  return { data: next, renderDependencies, missing: [...missing] };
}

/**
 * Put a cut's edit back on the board. The edit it replaces is saved first, as "Before restoring …",
 * in the same transaction: a restore that fails leaves the project as it was. Answers that cut, the
 * media keys the restore could not bring back, and why a new song analysis is missing when it is.
 */
export async function restoreCut(projectId, cutId) {
  const cut = await requireCut(projectId, cutId);
  const { songWorkBlocker } = await import('../songRevision.js');
  const { before, missing, needsAnalysis, storyboardSyncStopped } = await mutateProjectRecord(projectId, async (_current, { storedProject, client = null }) => {
    const blocker = songWorkBlocker(storedProject);
    if (blocker) throw new ServerError(blocker, { status: 409, code: 'MUSIC_VIDEO_CUT_BUSY' });
    const { data, renderDependencies, missing } = await withoutMissingMedia(storedProject, cut.data);
    const project = restoreCutRecord(storedProject, data, { renderDependencies });
    return {
      project, missing, needsAnalysis: !project.audioAnalysis && !sameSongSource(storedProject, project),
      storyboardSyncStopped: storedProject.storyboardSync === true && project.storyboardSync !== true,
      before: await saveCutOf(storedProject, { label: `Before restoring ${cut.label}` }, { client }),
    };
  }, { verbatim: true, presentProject: false });
  const { clearBoardUndo } = await import('../boardUndo.js');
  clearBoardUndo(projectId);
  musicVideoEvents.emit('cuts', { projectId });
  console.log(`🎬 Music Video ${projectId.slice(0, 11)}: restored cut ${cut.id}, previous edit kept as ${before.id}`);
  const analysisError = needsAnalysis ? await analyzeRestoredSong(projectId) : null;
  return { before, missing, storyboardSyncStopped, analysisError };
}

// The edit is already back; a song that cannot be read is offered for analysis on the Song step.
async function analyzeRestoredSong(projectId) {
  const { analyzeProjectSong } = await import('../projects/projectAudio.js');
  return analyzeProjectSong(projectId).then(() => null, (err) => {
    console.error(`❌ Music Video ${projectId.slice(0, 11)}: could not analyze the restored song: ${err.message}`);
    return err.message;
  });
}

/** Delete a cut, and any audio-layer file only it still named. */
export async function deleteCut(projectId, cutId) {
  await requireStoredProject(projectId);
  const { data } = await requireCut(projectId, cutId);
  if (!await removeCut(projectId, cutId)) throw notFound('Cut');
  musicVideoEvents.emit('cuts', { projectId });
  const { releaseUnreferencedLayerFiles } = await import('../audioLayerEdits/audioLayerEdits.js');
  await releaseUnreferencedLayerFiles(projectId, projectAudioLayers(data));
}
