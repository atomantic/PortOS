/**
 * Writers Room — storage backend dispatcher (#1017).
 *
 * Delegates PostgreSQL (`writers_room_*` tables) and dev/test file-backend
 * dispatch (legacy `folders.json`, `exercises.json`, and per-work
 * `manifest.json`) to `createDualCollectionStore`. Draft prose `.md` bodies
 * stay file-primary in `local.js`; works, folders, and exercises federate via
 * per-record peer sync using shared LWW/tombstone logic (`syncLogic.js`).
 */

import { readFile, readdir } from 'node:fs/promises';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { mirrorTimestamp } from '../../lib/pgTimestamp.js';
import { atomicWrite, ensureDir, readJSONFile, safeJSONParse } from '../../lib/fileUtils.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { createDualCollectionStore, isTombstoneBefore } from '../../lib/dualCollectionStore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { parseWorkStatusFilter, workMatchesStatusFilter } from '../../lib/writersRoomPresets.js';
import {
  maybeJournalBeforeOverwrite, setSyncBaseHash, contentHashForRecord, flushBaseHashes,
} from '../../lib/conflictJournal.js';
import {
  WRITERS_ROOM_WORK_KIND, mergeWorkRecord,
  WRITERS_ROOM_FOLDER_KIND, mergeFolderRecord,
  WRITERS_ROOM_EXERCISE_KIND, mergeExerciseRecord,
} from './syncLogic.js';
import {
  WORK_ID_RE, wrRoot, wrFoldersFile, wrExercisesFile, wrWorksDir, wrManifestPath,
  queueWorkWrite, queueFolderWrite, queueExerciseWrite, summarizeWork, announceSyncedWorks,
} from './_shared.js';

// Shared CRUD/LWW/tombstone primitives for body-less JSON-array collections
// (folders.json and exercises.json) on the dev/test file backend.
function makeBodylessArrayOps({ getPath, kind, mergeFn, queueWrite }) {
  const load = async () => {
    await ensureDir(wrRoot());
    const raw = await readJSONFile(getPath(), [], { strict: true });
    return Array.isArray(raw) ? raw : [];
  };
  const save = async (items) => {
    await ensureDir(wrRoot());
    await atomicWrite(getPath(), items);
  };
  return {
    list: async ({ includeDeleted = false } = {}) =>
      (await load()).filter((r) => includeDeleted || r.deleted !== true),
    read: async (id, { includeDeleted = false } = {}) => {
      const item = (await load()).find((r) => r.id === id) ?? null;
      if (!item || (!includeDeleted && item.deleted === true)) return null;
      return item;
    },
    listIds: async ({ includeDeleted = false } = {}) =>
      (await load()).filter((r) => includeDeleted || r.deleted !== true).map((r) => r.id),
    write: async (item) => {
      const all = await load();
      const idx = all.findIndex((r) => r.id === item.id);
      if (idx >= 0) all[idx] = item; else all.push(item);
      await save(all);
    },
    softDelete: async (id) => {
      const all = await load();
      const idx = all.findIndex((r) => r.id === id);
      if (idx < 0 || all[idx].deleted === true) return;
      const now = new Date().toISOString();
      all[idx] = { ...all[idx], deleted: true, deletedAt: now, updatedAt: now };
      await save(all);
    },
    mergeFromSync: (remoteRecords, { source = { via: 'sync', peerId: null } } = {}) => queueWrite(async () => {
      if (!Array.isArray(remoteRecords)) return { applied: false, count: 0 };
      const all = await load();
      let changed = 0;
      for (const remote of remoteRecords) {
        const idx = all.findIndex((r) => r.id === remote?.id);
        const local = idx >= 0 ? all[idx] : null;
        const { next, inserted, remoteWins, changed: didChange } = mergeFn(local, remote);
        if (!next || (!inserted && (!remoteWins || !didChange))) continue;
        if (!inserted) {
          await maybeJournalBeforeOverwrite({ kind, id: next.id, local, remote: next, source });
        }
        if (idx >= 0) all[idx] = next; else all.push(next);
        await setSyncBaseHash(kind, next.id, contentHashForRecord(kind, next));
        changed += 1;
      }
      if (changed > 0) await save(all);
      await flushBaseHashes();
      return changed === 0 ? { applied: false, count: 0 } : { applied: true, count: changed };
    }),
    pruneTombstoned: async (olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return { pruned: 0, ids: [] };
      const all = await load();
      const ids = all.filter((r) => isTombstoneBefore(r, olderThanMs)).map((r) => r.id);
      if (ids.length > 0) {
        const dropped = new Set(ids);
        await save(all.filter((r) => !dropped.has(r.id)));
      }
      return { pruned: ids.length, ids };
    },
  };
}

// --- File backend (escape hatch / tests): legacy on-disk JSON format ---
function makeFileBackend() {
  const folders = makeBodylessArrayOps({
    getPath: wrFoldersFile, kind: WRITERS_ROOM_FOLDER_KIND, mergeFn: mergeFolderRecord, queueWrite: queueFolderWrite,
  });
  const exercises = makeBodylessArrayOps({
    getPath: wrExercisesFile, kind: WRITERS_ROOM_EXERCISE_KIND, mergeFn: mergeExerciseRecord, queueWrite: queueExerciseWrite,
  });

  const loadManifest = async (workId) => {
    const path = wrManifestPath(workId);
    const content = await readFile(path, 'utf-8').catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (content === null) return null;
    const parsed = safeJSONParse(content, null, { allowArray: false, logError: true, context: path });
    if (parsed === null || typeof parsed !== 'object') {
      console.warn(`⚠️ wr: corrupted manifest at ${path} (work ${workId})`);
      throw new ServerError(`Corrupted writers-room manifest for ${workId}`, {
        status: 500, code: 'CORRUPTED_MANIFEST', context: { workId },
      });
    }
    return parsed;
  };
  const saveManifest = async (workId, manifest) => {
    await ensureDir(`${wrWorksDir()}/${workId}/drafts`);
    await atomicWrite(wrManifestPath(workId), manifest);
  };
  const listWorkDirIds = async () => {
    await ensureDir(wrWorksDir());
    const entries = await readdir(wrWorksDir(), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && WORK_ID_RE.test(e.name)).map((e) => e.name);
  };
  // Drop corrupted manifests on listing (pre-#1017 behavior); rethrow I/O errors.
  const loadLiveManifests = async ({ includeDeleted = false, strict = false } = {}) => {
    const ids = await listWorkDirIds();
    const manifests = await Promise.all(ids.map((id) => loadManifest(id).catch((err) => {
      if (!strict && err?.code === 'CORRUPTED_MANIFEST') {
        console.warn(`⚠️ wr: dropped work ${id} from listing — corrupted manifest`);
        return null;
      }
      throw err;
    })));
    return manifests.filter((m) => m != null && (includeDeleted || m.deleted !== true));
  };

  return {
    listFolders: folders.list,
    readFolder: folders.read,
    listFolderIds: folders.listIds,
    writeFolder: folders.write,
    deleteFolder: folders.softDelete,
    mergeFoldersFromSync: folders.mergeFromSync,
    pruneTombstonedFolders: folders.pruneTombstoned,

    listExercises: exercises.list,
    readExercise: exercises.read,
    listExerciseIds: exercises.listIds,
    writeExercise: exercises.write,
    mergeExercisesFromSync: exercises.mergeFromSync,
    pruneTombstonedExercises: exercises.pruneTombstoned,

    readWork: async (id, { includeDeleted = false } = {}) => {
      const manifest = await loadManifest(id);
      if (!manifest || (!includeDeleted && manifest.deleted === true)) return null;
      return manifest;
    },
    readActiveDraftsByWorkIds: async (workIds) => {
      const ids = [...new Set([...(workIds || [])].filter((id) => typeof id === 'string' && id.length > 0))];
      const activeByWorkId = new Map();
      if (ids.length === 0) return activeByWorkId;
      const manifests = await mapWithConcurrency(ids, 16, (id) => loadManifest(id));
      for (let i = 0; i < ids.length; i++) {
        const manifest = manifests[i];
        if (!manifest || manifest.deleted === true) continue;
        const active = manifest.drafts?.find((draft) => draft.id === manifest.activeDraftVersionId);
        if (active) activeByWorkId.set(ids[i], active);
      }
      return activeByWorkId;
    },
    listWorkIds: async ({ includeDeleted = false } = {}) => {
      const ids = await listWorkDirIds();
      if (includeDeleted) return ids;
      const manifests = await Promise.all(ids.map((id) => loadManifest(id).catch(() => null)));
      return ids.filter((_, i) => manifests[i] && manifests[i].deleted !== true);
    },
    listWorks: loadLiveManifests,
    listWorkHeaders: async () => (await loadLiveManifests()).map((work) => ({
      id: work.id,
      title: String(work.title ?? ''),
      activeDraftVersionId: typeof work.activeDraftVersionId === 'string' ? work.activeDraftVersionId : null,
      updatedAt: mirrorTimestamp(work.updatedAt, mirrorTimestamp(work.createdAt, null)),
      mediaCollectionId: typeof work.mediaCollectionId === 'string' ? work.mediaCollectionId : null,
    })),
    listOrderedWorkIds: async ({ kind, q, sort, status } = {}) => (await loadLiveManifests())
      .filter(work => (!kind || kind === work.kind) && (!q || work.title.toLowerCase().includes(q.toLowerCase()))
        && (!status || workMatchesStatusFilter(work, parseWorkStatusFilter(status))))
      .sort((a, b) => (sort === 'title'
        ? a.title.toLowerCase().localeCompare(b.title.toLowerCase())
        : (b.updatedAt || '').localeCompare(a.updatedAt || '')) || a.id.localeCompare(b.id))
      .map((work) => work.id),
    listWorkSummaries: async (ids) => {
      const works = ids
        ? (await Promise.all(ids.map((id) => loadManifest(id).catch(() => null)))).filter((work) => work && !work.deleted)
        : await loadLiveManifests();
      return works.map((work) => summarizeWork(work));
    },
    countWorks: async () => (await loadLiveManifests()).length,
    writeWork: async (manifest) => { await saveManifest(manifest.id, manifest); return manifest; },
    deleteWork: async (id) => {
      const manifest = await loadManifest(id).catch(() => null);
      if (!manifest || manifest.deleted === true) return;
      const now = new Date().toISOString();
      await saveManifest(id, { ...manifest, deleted: true, deletedAt: now, updatedAt: now });
    },
    mergeWorksFromSync: async (remoteWorks, { source = { via: 'sync', peerId: null }, senderSchemaVersions = null } = {}) => {
      if (!Array.isArray(remoteWorks)) return { applied: false, count: 0 };
      const changedWorks = [];
      for (const remote of remoteWorks) {
        const applied = await queueWorkWrite(remote?.id, async () => {
          const local = await loadManifest(remote?.id).catch(() => null);
          const { next, inserted, remoteWins, combined, changed: didChange } = mergeWorkRecord(local, remote, { senderSchemaVersions });
          if (!next || !didChange) return false;
          if (!inserted && remoteWins) {
            await maybeJournalBeforeOverwrite({ kind: WRITERS_ROOM_WORK_KIND, id: next.id, local, remote: next, source });
          }
          await saveManifest(next.id, next);
          // Local won and only adopted versions: the peer has not seen the local edits, so keep the old base.
          if (remoteWins) await setSyncBaseHash(WRITERS_ROOM_WORK_KIND, next.id, contentHashForRecord(WRITERS_ROOM_WORK_KIND, next));
          return { work: next, combined };
        });
        if (applied) changedWorks.push(applied);
      }
      await flushBaseHashes();
      announceSyncedWorks(changedWorks);
      return changedWorks.length === 0 ? { applied: false, count: 0 } : { applied: true, count: changedWorks.length };
    },
    listPrunableWorkIds: async (olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return [];
      const ids = await listWorkDirIds();
      const manifests = await Promise.all(ids.map((id) => loadManifest(id).catch(() => null)));
      return ids.filter((_, i) => isTombstoneBefore(manifests[i], olderThanMs));
    },
    pruneTombstonedWork: async (id, olderThanMs) => isTombstoneBefore(await loadManifest(id), olderThanMs),
    listSoundtrackAudioNames: async () => {
      const audio = ({ filename, label, durationSec }) => ({ filename: filename ?? null, label: label ?? null, durationSec: durationSec ?? null });
      return (await loadLiveManifests())
        .flatMap((work) => work.drafts ?? [])
        .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id))
        .flatMap((draft) => draft.soundtrack?.tracks ?? [])
        .map((track) => ({ ...audio(track), takes: (track.takes ?? []).map(audio) }));
    },
    listDraftVersionsForCoherence: async () => {
      const ids = await listWorkDirIds();
      const out = [];
      for (const id of ids) {
        const m = await loadManifest(id).catch(() => null);
        if (!m || m.deleted === true) continue;
        for (const d of m?.drafts || []) {
          out.push({ id: d.id, workId: id, contentFile: d.contentFile, contentHash: d.contentHash });
        }
      }
      return out;
    },
  };
}

const DELEGATE_METHODS = [
  'listFolders', 'readFolder', 'listFolderIds', 'writeFolder', 'deleteFolder',
  'mergeFoldersFromSync', 'pruneTombstonedFolders',
  'listExercises', 'readExercise', 'listExerciseIds', 'writeExercise',
  'mergeExercisesFromSync', 'pruneTombstonedExercises',
  'readWork', 'readActiveDraftsByWorkIds', 'listWorkIds', 'listWorks', 'listWorkHeaders', 'listOrderedWorkIds', 'listWorkSummaries',
  'countWorks', 'writeWork', 'deleteWork', 'mergeWorksFromSync',
  'listPrunableWorkIds', 'pruneTombstonedWork', 'listDraftVersionsForCoherence',
  'listSoundtrackAudioNames',
];

const facade = createDualCollectionStore({
  type: 'writersRoom',
  requirement: `Writers Room requires PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  migrate: async () => {
    const { migrateWritersRoomToDB } = await import('../../scripts/migrateWritersRoomToDB.js');
    await migrateWritersRoomToDB();
  },
  loadDb: () => import('./db.js'),
  extendFileBackend: makeFileBackend,
  delegateMethods: DELEGATE_METHODS,
});

export function _resetWritersRoomStore() {
  facade.reset();
}

/** The Writers Room metadata store — backend resolved lazily per call. */
export function writersRoomStore() {
  return facade;
}
