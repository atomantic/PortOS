/** A screenplay-free Film owner for an existing, machine-local nonlinear cut. */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { withTransaction } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { writersRoomStore } from '../writersRoom/store.js';
import { createImportedFilmWork, deleteWork, updateWork } from '../writersRoom/local.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { adoptProjectOwner, adoptionRevision, getProject, activeTimelineJob, listProjectSummaries } from './local.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const ownerId = id => 'wr-work-f11e-' + digest(id);
const draftId = id => 'wr-draft-' + digest(id);
const body = '';
const blocked = () => new ServerError('Another Film or deleted work occupies this timeline’s Film identity. Resolve that work before adopting the cut.', { status: 409, code: 'FILM_ADOPTION_CONFLICT' });

async function assertNotCreativeDirectorOwned(project) {
  if (project.source?.adoptedTimeline) return;
  const { listProjects } = await import('../creativeDirector/local.js');
  if ((await listProjects()).some(owner => !owner.deleted && owner.timelineProjectId === project.id)) {
    throw new ServerError('Creative Director owns this timeline. Keep using its assembly workflow for now.', { status: 409, code: 'FILM_ADOPTION_CONFLICT' });
  }
}

async function existingOwner(project) {
  const id = ownerId(project.id);
  const store = writersRoomStore();
  // PostgreSQL IDs are case-sensitive but a draft directory may not be. An
  // existing case alias (including a tombstone) must not acquire a second owner.
  const ids = await store.listWorkIds({ includeDeleted: true });
  if (ids.some(other => other !== id && other.toLowerCase() === id)) throw blocked();
  const work = await store.readWork(id, { includeDeleted: true });
  if (work && (work.id !== id || work.deleted || work.timelineImport?.projectId !== project.id || work.kind !== 'screenplay'
    || !work.drafts?.some(draft => draft.id === draftId(project.id) && draft.contentHash === digest(body)))) throw blocked();
  return work;
}

function assertAdoptable(project) {
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  if (project.source && !project.source.adoptedTimeline) throw new ServerError('This timeline already belongs to a Film.', { status: 409, code: 'FILM_ADOPTION_CONFLICT' });
}

export async function previewTimelineAdoption(id) {
  const project = await getProject(id);
  assertAdoptable(project);
  await assertNotCreativeDirectorOwned(project);
  const [existing, history] = await Promise.all([existingOwner(project), readHistorySnapshot()]);
  if (project.source && (!existing || project.source.workId !== existing.id)) throw blocked();
  return { revision: adoptionRevision(project), filmId: ownerId(id), name: project.name, adopted: !!project.source,
    rendering: !!activeTimelineJob(id), segments: project.segments.length, overlays: project.overlays.length,
    audioTracks: project.audio.tracks.length, renders: history.filter(entry => entry.timelineProjectId === id).length };
}

export async function adoptTimelineAsFilm(id, revision) {
  const source = await adoptProjectOwner(id, revision, async project => {
    assertAdoptable(project);
    await assertNotCreativeDirectorOwned(project);
    let work = await existingOwner(project);
    if (project.source) {
      if (!work || project.source.workId !== work.id) throw blocked();
      return project.source;
    }
    if (!work) {
      const id = draftId(project.id);
      const timestamp = project.createdAt || new Date().toISOString();
      const input = { id: ownerId(project.id), title: project.name, kind: 'screenplay', status: 'drafting',
        activeDraftVersionId: id, drafts: [{ id, label: 'Independent cut', contentFile: `drafts/${id}.md`, body, createdAt: timestamp, createdFromVersionId: null }],
        bibles: { characters: [], places: [], objects: [] },
        timelineImport: { projectId: project.id }, timestamp };
      work = isFileBackend() ? await createImportedFilmWork(input)
        : await withTransaction(client => createImportedFilmWork({ ...input, client }));
    }
    return { kind: 'film', workId: work.id, draftId: draftId(project.id), contentHash: digest(body),
      chapterId: null, independent: true, adoptedTimeline: true, namedByFilm: false };
  });
  return { filmId: source.workId, projectId: id };
}

// The adopted Film is part of its timeline. Its id derives from the project id and it must name that project,
// so a rename or delete here can never reach another Film.
async function adoptedFilm(projectId) {
  const work = await writersRoomStore().readWork(ownerId(projectId));
  return work?.timelineImport?.projectId === projectId ? work : null;
}

export async function renameAdoptedFilm(projectId, title) {
  const work = await adoptedFilm(projectId);
  if (work && work.title !== title) await updateWork(work.id, { title });
}

/** The normal recoverable Film delete, for a timeline that is gone. */
export async function removeAdoptedFilm(projectId) {
  const work = await adoptedFilm(projectId);
  if (!work) return;
  await deleteWork(work.id);
  const { dropLinksTo } = await import('../brain/threadLinks.js');
  await dropLinksTo({ kind: 'work', id: work.id });
}

/** Marks Films whose timeline no longer exists. An unreadable project file marks none. */
export async function flagMissingTimelines(works) {
  const projects = await listProjectSummaries().catch(error => {
    console.error(`❌ Could not check Film timelines: ${error.message}`);
    return null;
  });
  if (!projects) return works;
  const ids = new Set(projects.map(project => project.id));
  return works.map(work => !work.timelineImport || ids.has(work.timelineImport.projectId) ? work
    : { ...work, timelineImport: { ...work.timelineImport, missing: true } });
}
