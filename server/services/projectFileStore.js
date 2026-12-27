import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { readJSONFile, atomicWrite, ensureDir } from '../lib/fileUtils.js';
import { ServerError } from '../lib/errorHandler.js';
import { makeSyncKind } from '../lib/projectStoreKit.js';
import {
  maybeJournalBeforeOverwrite,
  setSyncBaseHash,
  contentHashForRecord,
  flushBaseHashes,
  deleteSyncBaseHash,
  withBaseHashFlushBatch,
} from '../lib/conflictJournal.js';

export function createProjectFileStore({ file, kind, idPrefix, logEmoji, logLabel, logic }) {
  const sync = makeSyncKind(kind);
  const summaryOmissions = logic.summaryReadOmissions;
  const summarizeProject = typeof logic.summarizeProject === 'function' ? logic.summarizeProject : null;

  function omitSummaryFields(project) {
    if (!summaryOmissions) return project;
    const { field, keys } = summaryOmissions;
    const value = project?.[field];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return project;
    const kept = Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
    return { ...project, [field]: kept };
  }

  function compareProjectsByUpdatedDesc(a, b) {
    const aTime = Date.parse(a?.updatedAt || a?.createdAt || '') || 0;
    const bTime = Date.parse(b?.updatedAt || b?.createdAt || '') || 0;
    if (aTime !== bTime) return bTime - aTime;
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  }

  async function loadStoredProjects() {
    const raw = await readJSONFile(file, [], { strict: true });
    return Array.isArray(raw) ? raw : [];
  }

  async function readProjects(summary = false) {
    const raw = await loadStoredProjects();
    if (summary && summarizeProject) {
      const loaded = logic.afterLoad ? raw.map((project) => logic.afterLoad(project)) : raw;
      return loaded.map(summarizeProject);
    }
    const projects = summary ? raw.map(omitSummaryFields) : raw;
    return logic.afterLoad ? projects.map((project) => logic.afterLoad(project)) : projects;
  }

  const loadAll = () => readProjects();

  async function saveAll(projects) {
    await ensureDir(dirname(file));
    const prepared = logic.beforeSave ? projects.map((project) => logic.beforeSave(project)) : projects;
    // `toStored` encodes only the bytes on disk (#16210); callers keep the record `afterLoad` reads back.
    await atomicWrite(file, logic.toStored ? prepared.map((project) => logic.toStored(project)) : prepared);
    return prepared;
  }

  async function loadAllAndIndex(id) {
    const all = await loadAll();
    const idx = all.findIndex((project) => project.id === id);
    if (idx < 0 || all[idx].deleted) {
      throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    }
    return { all, idx };
  }

  function resolveExcludedStatuses(excludeStatuses, statusFilter) {
    if (excludeStatuses?.length) return excludeStatuses;
    if (statusFilter && typeof logic.excludedStatusesForFilter === 'function') {
      return logic.excludedStatusesForFilter(statusFilter);
    }
    return null;
  }

  async function readLiveProjects({ includeDeleted = false, statusFilter, excludeStatuses } = {}, summary = false) {
    const excluded = resolveExcludedStatuses(excludeStatuses, statusFilter);
    const excludedSet = excluded?.length ? new Set(excluded) : null;
    const raw = await loadStoredProjects();
    const live = includeDeleted ? raw : raw.filter((project) => !project.deleted);
    const eligible = excludedSet ? live.filter((project) => !excludedSet.has(project.status)) : live;
    if (summary && summarizeProject) {
      const loaded = logic.afterLoad ? eligible.map((project) => logic.afterLoad(project)) : eligible;
      return loaded.map(summarizeProject);
    }
    const projects = summary ? eligible.map(omitSummaryFields) : eligible;
    return logic.afterLoad ? projects.map((project) => logic.afterLoad(project)) : projects;
  }

  const listProjects = (options) => readLiveProjects(options);
  const listProjectSummaries = (options) => readLiveProjects(options, true);

  async function listProjectPage({ includeDeleted = false, limit = 50, offset = 0, compare, filter, sort, statusFilter, excludeStatuses, summary = false } = {}) {
    const all = await readLiveProjects({ includeDeleted, statusFilter, excludeStatuses }, summary);
    const projects = filter ? all.filter(filter) : all;
    const comparator = compare || (sort === 'updated' ? compareProjectsByUpdatedDesc : null);
    if (comparator) projects.sort(comparator);
    return { items: projects.slice(offset, offset + limit), total: projects.length, limit, offset };
  }

  async function getProject(id, { includeDeleted = false, summary = false } = {}) {
    const all = await loadAll();
    const found = all.find((project) => project.id === id);
    if (!found) return null;
    if (!includeDeleted && found.deleted) return null;
    if (!summary) return found;
    return summarizeProject ? summarizeProject(found) : omitSummaryFields(found);
  }

  async function projectExists(id, { includeDeleted = false } = {}) {
    const all = await loadStoredProjects();
    const found = all.find((project) => project.id === id);
    return Boolean(found && (includeDeleted || !found.deleted));
  }

  async function readProjectsByIds(ids, options, summary = false) {
    const wanted = new Set((ids || []).filter(Boolean));
    if (wanted.size === 0) return [];
    const selected = (await loadStoredProjects()).filter((project) => wanted.has(project.id) && (options?.includeDeleted || !project.deleted));
    return selected.map(project => {
      if (summary && summarizeProject) {
        return summarizeProject(logic.afterLoad ? logic.afterLoad(project) : project);
      }
      const record = summary ? omitSummaryFields(project) : project;
      return logic.afterLoad ? logic.afterLoad(record) : record;
    });
  }

  const getProjectsByIds = (ids, options) => readProjectsByIds(ids, options);
  const getProjectSummariesByIds = (ids, options) => readProjectsByIds(ids, options, true);

  async function getProjectStatusesByIds(ids, options) {
    const wanted = new Set((ids || []).filter(Boolean));
    if (wanted.size === 0) return [];
    const selected = (await loadStoredProjects()).filter((project) => wanted.has(project.id) && (options?.includeDeleted || !project.deleted));
    return selected.map((project) => ({
      id: project.id,
      status: project.status ?? null,
      failureReason: project.failureReason || null,
    }));
  }

  async function listProjectIds({ includeDeleted = false } = {}) {
    const all = await loadAll();
    return (includeDeleted ? all : all.filter((project) => !project.deleted)).map((project) => project.id);
  }

  async function listProjectNames({ excludeArchived = false } = {}) {
    return (await listProjects()).filter(project => !excludeArchived || project.libraryArchived !== true)
      .map(({ id, name }) => ({ id, name: name ?? null }));
  }

  async function createProject(input, buildOptions = {}) {
    const id = `${idPrefix}-${randomUUID()}`;
    const extra = typeof buildOptions === 'function'
      ? await buildOptions({ id, input })
      : buildOptions;
    const project = logic.buildProjectRecord(input, { id, now: new Date().toISOString(), ...extra });
    const all = await loadAll();
    all.push(project);
    const persisted = await saveAll(all);
    console.log(`${logEmoji} Created ${logLabel} project: ${id} (${input.name})`);
    return persisted[persisted.length - 1];
  }

  async function updateProject(id, patch) {
    const { all, idx } = await loadAllAndIndex(id);
    all[idx] = logic.applyProjectPatch(all[idx], patch);
    const persisted = await saveAll(all);
    return persisted[idx];
  }

  async function deleteProject(id, { validate } = {}) {
    const { all, idx } = await loadAllAndIndex(id);
    validate?.(all[idx]);
    const now = new Date().toISOString();
    all[idx] = { ...all[idx], deleted: true, deletedAt: now, updatedAt: now };
    await saveAll(all);
    return { ok: true };
  }

  async function mergeProjectsFromSync(remoteProjects, { source = { via: 'sync', peerId: null } } = {}) {
    if (!Array.isArray(remoteProjects)) return { applied: false, count: 0 };
    const all = await loadAll();
    const { byId, changes } = sync.applySyncMerge({
      byId: new Map(all.map((project) => [project.id, project])),
      remoteProjects,
      source,
      mergeProjectRecord: logic.mergeProjectRecord,
    });
    for (const change of changes) {
      if (!change.inserted) await maybeJournalBeforeOverwrite(change);
      await setSyncBaseHash(kind, change.id, contentHashForRecord(kind, change.remote));
    }
    if (changes.length > 0) await saveAll([...byId.values()]);
    await flushBaseHashes();
    return { applied: changes.length > 0, count: changes.length };
  }

  async function pruneTombstonedProjects(olderThanMs) {
    const all = await loadAll();
    const { survivors, prunedIds } = sync.selectExpiredTombstones(all, olderThanMs);
    if (prunedIds.length === 0) return { pruned: 0 };
    await saveAll(survivors);
    await withBaseHashFlushBatch(async () => {
      for (const id of prunedIds) await deleteSyncBaseHash(kind, id);
    });
    return { pruned: prunedIds.length };
  }

  return {
    loadStoredProjects,
    loadAll,
    saveAll,
    loadAllAndIndex,
    listProjects,
    listProjectSummaries,
    listProjectPage,
    getProject,
    projectExists,
    getProjectsByIds,
    getProjectSummariesByIds,
    getProjectStatusesByIds,
    listProjectIds,
    listProjectNames,
    createProject,
    updateProject,
    deleteProject,
    mergeProjectsFromSync,
    pruneTombstonedProjects,
  };
}
