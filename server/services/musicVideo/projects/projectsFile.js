/** Music Video file-backed project store (test/development escape hatch). */

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PATHS } from '../../../lib/fileUtils.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { createProjectFileStore } from '../../projectFileStore.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import * as logic from './projectsLogic.js';
import { compareMusicVideoProjectsNewestFirst, lyricsSearchText, projectPickerHeader, toProjectSearchRow } from '../../../lib/musicVideo/musicVideoSummary.js';
import { projectionFor } from './projectFieldProjections.js';
import { invalidateProjectCards } from './projectCardCache.js';

const store = createProjectFileStore({
  file: join(PATHS.data, 'music-video-projects.json'),
  kind: 'musicVideoProject',
  idPrefix: 'mv',
  logEmoji: '🎞️',
  logLabel: 'Music Video',
  logic,
});

export const {
  loadAll, loadAllAndIndex, listProjects, listProjectSummaries, listProjectPage, getProject, projectExists, getProjectsByIds, listProjectIds, listProjectNames,
} = store;

const needsCompletionCheck = ({ renderHistoryId, renderDependencies, composition }) => Boolean(
  (renderHistoryId && renderDependencies) || composition?.mode === 'blender',
);

export async function listProjectCardHeaders({ completion = false, archive = false } = {}) {
  return (await store.loadStoredProjects()).filter(project => !project.deleted)
    .map(project => {
      const { id, name, createdAt, updatedAt, status, completion: mark, renderHistoryId, rootProjectId } = project;
      return { id, name, createdAt, updatedAt, status,
        ...(archive ? { libraryArchived: project.libraryArchived === true } : {}),
        ...(completion ? { completion: mark, renderHistoryId, rootProjectId, needsCompletionCheck: needsCompletionCheck(project) } : {}),
      };
    });
}

export async function listProjectSearchRows() {
  return (await store.loadStoredProjects()).filter(project => !project.deleted).map(({ id, name, concept, description, lyricCues, updatedAt }) => toProjectSearchRow({
    id, name, description, updatedAt,
    lyricsText: lyricsSearchText(lyricCues),
    conceptPrompt: concept?.prompt,
    conceptStyle: concept?.style,
    legacyConcept: typeof concept === 'string' ? concept : null,
  }));
}

export async function listProjectFields(name) {
  const { pick } = projectionFor(name);
  return (await store.loadStoredProjects()).filter(project => !project.deleted).map(pick);
}

export const refreshProjectFields = (name) => listProjectFields(name);

export async function getProjectSummariesByIds(ids, options) {
  const projects = await store.getProjectSummariesByIds(ids, options);
  return options?.withRevision ? projects.map(project => ({ project })) : projects;
}

export async function listProjectPickerPage({ limit, offset }) {
  const rows = (await store.loadStoredProjects()).filter(project => !project.deleted).sort(compareMusicVideoProjectsNewestFirst);
  return { items: rows.slice(offset, offset + limit).map(projectPickerHeader), total: rows.length, limit, offset };
}

export async function saveAll(projects, changedId) {
  const saved = await store.saveAll(projects);
  invalidateProjectCards(changedId);
  return saved;
}

export async function listProjectVersionPage(rootId, { limit, offset }) {
  const family = (await store.loadStoredProjects())
    .filter(project => !project.deleted && (project.rootProjectId || project.id) === rootId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || a.id.localeCompare(b.id));
  const items = family.slice(offset, offset + limit)
    .map(({ id, name, version }) => ({ id, name, version: version || 1, rootProjectId: rootId }));
  return { items, total: family.length, limit, offset };
}

export async function listMidiSourceRows() {
  return (await store.loadStoredProjects())
    .filter(project => !project.deleted && project.trackId !== undefined && project.midiTranscription?.filename !== undefined)
    .map(({ id, name, trackId, midiTranscription }) => ({
      id, name, trackId,
      midiTranscription: {
        filename: midiTranscription.filename,
        model: midiTranscription.model,
        createdAt: midiTranscription.createdAt,
      },
    }));
}

export async function listCompletionCandidateIds(ingredientIds) {
  const wanted = ingredientIds && new Set(ingredientIds);
  return (await store.loadStoredProjects()).filter((project) => {
    if (project.deleted || project.status !== 'complete' || !needsCompletionCheck(project)) return false;
    return !wanted || (project.castAndSets?.source === 'catalog'
      && Array.isArray(project.renderDependencies?.references)
      && project.renderDependencies.references.some(({ role }) => role === 'clipReferences')
      && project.concept?.subjects?.some(({ ingredientId }) => wanted.has(ingredientId)));
  }).map(({ id }) => id);
}

// Every mutator below is a load → modify → save of the ONE projects file, so
// they all share a single write tail: a render-completion hook appending a take
// can't interleave with a director's select/reject (or any other edit) and
// persist a stale pre-image over it. The PG backend gets the same guarantee
// from its row lock (projectsDB.js withLockedProject).
const queueWrite = createFileWriteQueue();
const serialized = (fn, invalidatedId) => (...args) => queueWrite(async () => {
  const outcome = await fn(...args);
  if (invalidatedId) invalidateProjectCards(invalidatedId(...args));
  return outcome;
});

export const createProject = serialized(store.createProject);
export const updateProject = serialized(store.updateProject, id => id);
export const deleteProject = serialized(store.deleteProject, id => id);
export const mergeProjectsFromSync = serialized(store.mergeProjectsFromSync, () => undefined);
export const pruneTombstonedProjects = serialized(store.pruneTombstonedProjects);

async function cloneProjectUnqueued(id, options = {}) {
  const all = await loadAll();
  const source = all.find((project) => project.id === id && !project.deleted);
  if (!source) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const clone = logic.cloneProjectRecord(source, {
    ...options,
    // The service names the id when it already placed files under it (a Blender film's scripts).
    id: options.id || `mv-${randomUUID()}`,
    now: new Date().toISOString(),
  });
  all.push(clone);
  await saveAll(all, clone.id);
  return clone;
}

async function setProjectAnalysisUnqueued(id, analysis, sourceProject) {
  const { all, idx } = await loadAllAndIndex(id);
  all[idx] = logic.setAudioAnalysis(all[idx], analysis, sourceProject);
  await saveAll(all, id);
  return all[idx];
}

async function mutateProject(id, transform) {
  const { all, idx } = await loadAllAndIndex(id);
  const outcome = await transform(all[idx]);
  if (outcome.skipPersist) return outcome;
  all[idx] = outcome.project;
  await saveAll(all, id);
  return outcome;
}

export const cloneProject = serialized(cloneProjectUnqueued);
export const setProjectAnalysis = serialized(setProjectAnalysisUnqueued);
// Generic pure-transform mutation (#8980 treatment ops): `transform(project)`
// returns `{ project, ...result }`; resolves to that outcome.
export const mutateProjectRecord = serialized(mutateProject);

/** Hold the same file tail as every writer; cleanup uses the unqueued mutation. */
export function withProjectMutation(work) {
  return queueWrite(() => work({ mutateProjectRecord: mutateProject }));
}

// Browser suites stub projects.js with projectsFile.js directly, so mirror its
// stored-read and mutation-boundary aliases here.
export const getStoredProjectRecord = getProject;
export const withProjectMediaMutation = withProjectMutation;
