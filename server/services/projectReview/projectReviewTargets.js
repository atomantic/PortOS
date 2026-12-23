/**
 * Per-kind adapters for director reviews: load a Film or Music Video project, store its review list, and apply an accepted edit.
 *
 * Storage: `db-primary` through the owning record — `directorReviews` lives on
 * the Music Video project row and on the Writers Room work manifest, written
 * under each store's own write serialization (`mutateProjectRecord`,
 * `queueWorkWrite`). It rides the record's backup and peer sync; an older peer
 * keeps the field verbatim. A Film review write does not bump the work's
 * `updatedAt` (the federation LWW key) or announce it, so a local review can
 * never win over a peer's screenplay edit.
 *
 * Each adapter applies only the edit types `DIRECT_EDIT_TYPES` names for its
 * kind, through the same board and draft writes the editors use, so an
 * accepted edit lands with the same undo, conflict and clean-up rules.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { DIRECT_EDIT_TYPES } from '../../lib/projectReview/projectReviewRecords.js';

const editError = (message, code = 'DIRECTOR_REVIEW_EDIT_FAILED') => new ServerError(message, { status: 409, code });

const musicVideo = {
  kind: 'music-video',
  label: 'music video',
  skills: ['portos-music-video', 'portos-music-video-blender'],
  readEndpoint: (id) => `GET /api/music-video/${id}`,
  pagePath: (id) => `/music-video/${encodeURIComponent(id)}`,
  async load(id) {
    const { requireProject } = await import('../musicVideo/requireProject.js');
    const project = await requireProject(id);
    return { name: project.name || 'Untitled music video', reviews: project.directorReviews };
  },
  async mutate(id, transform) {
    const { requireProject } = await import('../musicVideo/requireProject.js');
    const { mutateProjectRecord } = await import('../musicVideo/projects/projects.js');
    await requireProject(id);
    let outcome;
    await mutateProjectRecord(id, (current) => {
      const list = Array.isArray(current.directorReviews) ? current.directorReviews : [];
      outcome = transform(list);
      if (outcome.list === list) return { project: current, skipPersist: true };
      return { project: { ...current, directorReviews: outcome.list } };
    }, { presentProject: false });
    return outcome;
  },
  async applyEdit(id, edit) {
    const edits = await import('../musicVideo/projects/projectBoardEdits.js');
    if (edit.type === 'shot-text') {
      await edits.updateScene(id, edit.sceneId, { [edit.field]: edit.value });
    } else if (edit.type === 'retime-shot') {
      await edits.updateScene(id, edit.sceneId, { startSec: edit.startSec, endSec: edit.endSec });
    } else if (edit.type === 'remove-shot') {
      await edits.deleteScene(id, edit.sceneId);
    } else if (edit.type === 'reorder-shots') {
      await edits.reorderProjectScenes(id, edit.sceneIds);
    }
  },
};

const film = {
  kind: 'film',
  label: 'film',
  skills: ['portos-film'],
  readEndpoint: (id) => `GET /api/writers-room/works/${id}`,
  pagePath: (id) => `/film/${encodeURIComponent(id)}`,
  async load(id) {
    const { getWork } = await import('../writersRoom/workManifest.js');
    const work = await getWork(id);
    if (work.deleted) throw new ServerError('Work not found', { status: 404, code: 'NOT_FOUND' });
    return { name: work.title || 'Untitled film', reviews: work.directorReviews };
  },
  async mutate(id, transform) {
    const [{ queueWorkWrite }, { getWork, saveManifest }] = await Promise.all([
      import('../writersRoom/_shared.js'), import('../writersRoom/workManifest.js'),
    ]);
    return queueWorkWrite(id, async () => {
      const work = await getWork(id);
      const list = Array.isArray(work.directorReviews) ? work.directorReviews : [];
      const outcome = transform(list);
      if (outcome.list !== list) await saveManifest(id, { ...work, directorReviews: outcome.list }, { announce: false });
      return outcome;
    });
  },
  async applyEdit(id, edit) {
    const [{ getWork }, { editActiveDraftBody }] = await Promise.all([
      import('../writersRoom/workManifest.js'), import('../writersRoom/drafts.js'),
    ]);
    const work = await getWork(id);
    if (!work.activeDraftVersionId) throw editError('This film has no script yet');
    let matches = 0;
    const result = await editActiveDraftBody(id, work.activeDraftVersionId, (body) => {
      matches = body.split(edit.find).length - 1;
      return matches === 1 ? body.replace(edit.find, () => edit.replace) : body;
    });
    if (result.status === 'text-pending') throw editError('The latest script text is not on this machine yet. Accept this edit when it has arrived.', 'DRAFT_TEXT_PENDING');
    if (result.status === 'inactive') throw editError('The script changed versions while applying this edit; try again', 'DIRECTOR_REVIEW_EDIT_STALE');
    if (matches === 0) throw editError('The script no longer contains the text this edit replaces. Edit it by hand or hand it to an agent.', 'DIRECTOR_REVIEW_EDIT_STALE');
    if (matches > 1) throw editError('The text this edit replaces appears more than once in the script. Edit it by hand or hand it to an agent.', 'DIRECTOR_REVIEW_EDIT_AMBIGUOUS');
  },
};

const TARGETS = { 'music-video': musicVideo, film };

/** The adapter for a review kind (validated by the route schema). */
export function reviewTarget(kind) {
  const target = TARGETS[kind];
  if (!target) throw new ServerError(`Unknown project kind: ${kind}`, { status: 400, code: 'VALIDATION_ERROR' });
  return target;
}

/** Whether PortOS can apply this edit itself for this kind. */
export const isDirectEdit = (kind, edit) => Boolean(edit && DIRECT_EDIT_TYPES[kind]?.includes(edit.type));
