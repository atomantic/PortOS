/**
 * Writers Room — PostgreSQL leaf I/O (#1017).
 *
 * Four tables replace the bespoke file layout:
 *   writers_room_folders        ← folders.json
 *   writers_room_works          ← works/<id>/manifest.json (minus drafts[])
 *   writers_room_draft_versions ← the manifest's drafts[] array (decomposed)
 *   writers_room_exercises      ← exercises.json
 *
 * The draft PROSE BODY stays on disk at works/<id>/drafts/<draftId>.md
 * (file-primary) — only its metadata (hash, word count, segment index, lineage)
 * becomes a row here. local.js still owns the .md read/write; this module is the
 * metadata index over them.
 *
 * PURE leaf I/O — no sanitizing, no path logic, no .md access. The store facade
 * (store.js) selects this backend; local.js reassembles a manifest (work row +
 * its draft rows → the manifest shape with an embedded drafts[]) on read and
 * splits it on write, so its public API is unchanged.
 *
 * The `data` JSONB on every table holds the FULL lossless record; the typed
 * columns are a queryable mirror for projections such as work headers.
 *
 * Works FEDERATE across peers as of #1565 (record kind `writersRoomWork`, sync
 * category `writersRoomWorks`): `deleteWork` soft-deletes (tombstone) instead of
 * hard-deleting so the deletion propagates without an out-of-date peer
 * resurrecting it, and `mergeWorksFromSync` LWW-merges an incoming work the same
 * way creativeDirector/projectsDB.js does — per-record `withTransaction` +
 * `SELECT … FOR UPDATE`, conflict-journal base hash seeding, and journaling the
 * about-to-be-overwritten local version when remote wins. The `deleted`/`deletedAt`
 * columns (added in #1017) carry the tombstone; the same pair is mirrored into the
 * work row's `data` JSONB so the sync sanitizer round-trips it. Folders and
 * exercises do NOT federate yet (they lack soft-delete columns).
 */

import { query, withTransaction } from '../../lib/db.js';
import { mirrorTimestamp } from '../../lib/pgTimestamp.js';
import {
  maybeJournalBeforeOverwrite, setSyncBaseHash, contentHashForRecord, flushBaseHashes,
} from '../../lib/conflictJournal.js';
import {
  WRITERS_ROOM_WORK_KIND, mergeWorkRecord,
  WRITERS_ROOM_FOLDER_KIND, mergeFolderRecord,
  WRITERS_ROOM_EXERCISE_KIND, mergeExerciseRecord,
} from './syncLogic.js';
import { announceSyncedWorks, queueWorkWrite, queueFolderWrite, queueExerciseWrite, summarizeWork, WORK_SUMMARY_FIELDS, WORK_SUMMARY_OPTIONAL_FIELDS } from './_shared.js';
import { ServerError } from '../../lib/errorHandler.js';
import { parseWorkStatusFilter } from '../../lib/writersRoomPresets.js';
import { toPgJson } from '../../lib/pgJson.js';

const SYNC_MERGE_CHUNK_SIZE = 100;

function withSortedWorkQueues(ids, fn) {
  let run = fn;
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const id = ids[i];
    const next = run;
    run = () => queueWorkWrite(id, next);
  }
  return run();
}

/**
 * Shared chunked LWW merge for body-less Writers Room records (folder /
 * exercise) — both federate as of #1645 (follow-up to #1565). Takes the shared
 * write queue once per chunk, bulk-locks existing rows in sorted ID order,
 * folds duplicates sequentially in memory, journals diverged overwrites, and
 * persists via one UNNEST upsert. `table` is a hardcoded constant (never user
 * input). Returns `{ applied, count }`.
 */
async function mergeBodylessFromSync(table, kind, queue, mergeFn, persistManyFn, remoteRecords, source) {
  if (!Array.isArray(remoteRecords)) return { applied: false, count: 0 };
  let changed = 0;
  for (let offset = 0; offset < remoteRecords.length; offset += SYNC_MERGE_CHUNK_SIZE) {
    const chunk = remoteRecords.slice(offset, offset + SYNC_MERGE_CHUNK_SIZE);
    const ids = [...new Set(chunk.map((r) => (typeof r?.id === 'string' && r.id ? r.id : null)).filter(Boolean))].sort();
    if (ids.length === 0) continue;
    const chunkChanged = await queue(() => withTransaction(async (client) => {
      const sel = await client.query(
        `SELECT id, data FROM ${table} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      const byId = new Map();
      for (const row of sel.rows) {
        if (row.data) byId.set(row.id, row.data);
      }
      const finalById = new Map();
      const toJournal = [];
      const seenIds = new Set();
      let appliedCount = 0;
      for (const remote of chunk) {
        const local = typeof remote?.id === 'string' ? (byId.get(remote.id) ?? null) : null;
        const { next, inserted, remoteWins, changed: didChange } = mergeFn(local, remote);
        if (!next) continue; // malformed remote → dropped
        if (!inserted && (!remoteWins || !didChange)) continue; // local wins, or no-op
        if (!inserted && !seenIds.has(next.id)) {
          toJournal.push({ kind, id: next.id, local, remote: next, source });
        }
        seenIds.add(next.id);
        byId.set(next.id, next);
        finalById.set(next.id, next);
        appliedCount += 1;
      }
      if (finalById.size === 0) return 0;
      for (const entry of toJournal) {
        await maybeJournalBeforeOverwrite(entry);
      }
      const ordered = [...finalById.keys()].sort().map((id) => finalById.get(id));
      await persistManyFn(client, ordered);
      for (const record of ordered) {
        await setSyncBaseHash(kind, record.id, contentHashForRecord(kind, record));
      }
      return appliedCount;
    }));
    changed += chunkChanged;
  }
  await flushBaseHashes();
  return changed === 0 ? { applied: false, count: 0 } : { applied: true, count: changed };
}

/** Hard-remove tombstoned rows older than the cutoff; returns their ids. */
async function pruneTombstonedRows(table, olderThanMs) {
  if (!Number.isFinite(olderThanMs)) return { pruned: 0, ids: [] };
  const cutoffIso = new Date(olderThanMs).toISOString();
  const { rows } = await query(
    `DELETE FROM ${table}
     WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1
     RETURNING id`,
    [cutoffIso],
  );
  const ids = rows.map((r) => r.id);
  return { pruned: ids.length, ids };
}

// ---------- folders ----------

/** Every LIVE folder row's `data` JSONB, ordered for the library tree. */
export async function listFolders({ includeDeleted = false } = {}) {
  const { rows } = await query(
    `SELECT data FROM writers_room_folders ${includeDeleted ? '' : 'WHERE deleted = FALSE'} ORDER BY sort_order, created_at`,
  );
  return rows.map((r) => r.data);
}

/**
 * One folder's `data` JSONB, or null. Live only by default; `includeDeleted`
 * surfaces a tombstoned folder (federation reads it to compare `updatedAt` + push
 * the tombstone).
 */
export async function readFolder(id, { includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT data FROM writers_room_folders WHERE id = $1`
      : `SELECT data FROM writers_room_folders WHERE id = $1 AND deleted = FALSE`,
    [id],
  );
  return rows[0]?.data ?? null;
}

/** Every folder id — live only by default, or all (incl. tombstones) when asked. */
export async function listFolderIds({ includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT id FROM writers_room_folders`
      : `SELECT id FROM writers_room_folders WHERE deleted = FALSE`,
  );
  return rows.map((r) => r.id);
}

function prepareFolderRow(folder, now) {
  const createdAt = mirrorTimestamp(folder?.createdAt, now);
  const deleted = folder?.deleted === true;
  const deletedAt = deleted ? mirrorTimestamp(folder?.deletedAt, now) : null;
  const folderData = { ...folder, deleted, deletedAt };
  return {
    id: folder.id,
    parentId: typeof folder?.parentId === 'string' && folder.parentId ? folder.parentId : null,
    name: String(folder?.name ?? ''),
    sortOrder: Number.isInteger(folder?.sortOrder) ? folder.sortOrder : 0,
    data: toPgJson(folderData),
    createdAt,
    updatedAt: mirrorTimestamp(folder?.updatedAt, createdAt),
    deleted,
    deletedAt,
  };
}

/**
 * Upsert one folder on an open transaction client. The `data` JSONB mirrors the
 * normalized soft-delete pair so `readFolder(includeDeleted)` surfaces a tombstone
 * to the sync sanitizer (the columns alone are never read back into `data`).
 */
function persistFolderTx(client, folder) {
  const row = prepareFolderRow(folder, new Date().toISOString());
  return client.query(
    `INSERT INTO writers_room_folders (id, parent_id, name, sort_order, data, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE SET
       parent_id = EXCLUDED.parent_id,
       name = EXCLUDED.name,
       sort_order = EXCLUDED.sort_order,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [row.id, row.parentId, row.name, row.sortOrder, row.data, row.createdAt, row.updatedAt, row.deleted, row.deletedAt],
  );
}

/** Bulk-upsert folders on an open transaction client via UNNEST. */
function persistFoldersTx(client, folders) {
  if (folders.length === 0) return;
  const now = new Date().toISOString();
  const rows = folders.map((folder) => prepareFolderRow(folder, now));
  return client.query(
    `INSERT INTO writers_room_folders (id, parent_id, name, sort_order, data, created_at, updated_at, deleted, deleted_at)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[], $5::jsonb[], $6::timestamptz[], $7::timestamptz[], $8::boolean[], $9::timestamptz[])
     ON CONFLICT (id) DO UPDATE SET
       parent_id = EXCLUDED.parent_id,
       name = EXCLUDED.name,
       sort_order = EXCLUDED.sort_order,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.parentId),
      rows.map((r) => r.name),
      rows.map((r) => r.sortOrder),
      rows.map((r) => r.data),
      rows.map((r) => r.createdAt),
      rows.map((r) => r.updatedAt),
      rows.map((r) => r.deleted),
      rows.map((r) => r.deletedAt),
    ],
  );
}

/** Upsert one folder. `created_at` is preserved on conflict. */
export async function writeFolder(folder) {
  await withTransaction((client) => persistFolderTx(client, folder));
}

/**
 * Soft-delete a folder (tombstone) so the deletion federates and an out-of-date
 * peer can't resurrect it via the LWW merge (#1645). Idempotent — a missing or
 * already-deleted folder is a no-op (the caller 404s a missing folder first).
 */
export async function deleteFolder(id) {
  await withTransaction(async (client) => {
    const sel = await client.query(`SELECT deleted, data FROM writers_room_folders WHERE id = $1 FOR UPDATE`, [id]);
    const row = sel.rows[0];
    const current = row?.data;
    // A split-brain row (column FALSE, data.deleted true) must still be repairable (#17919).
    if (!row || (row.deleted === true && current?.deleted === true)) return;
    const now = new Date().toISOString();
    await persistFolderTx(client, { ...current, deleted: true, deletedAt: now, updatedAt: now });
  });
}

/** Merge an incoming batch of folder records from a peer (LWW, tombstone-aware). */
export async function mergeFoldersFromSync(remoteFolders, { source = { via: 'sync', peerId: null } } = {}) {
  return mergeBodylessFromSync('writers_room_folders', WRITERS_ROOM_FOLDER_KIND, queueFolderWrite, mergeFolderRecord, persistFoldersTx, remoteFolders, source);
}

/** Hard-remove tombstoned folders whose `deleted_at` is older than the cutoff. */
export async function pruneTombstonedFolders(olderThanMs) {
  return pruneTombstonedRows('writers_room_folders', olderThanMs);
}

// ---------- exercises ----------

/** Every LIVE exercise row's `data` JSONB, newest sprint first. */
export async function listExercises({ includeDeleted = false } = {}) {
  const { rows } = await query(
    `SELECT data FROM writers_room_exercises ${includeDeleted ? '' : 'WHERE deleted = FALSE'} ORDER BY started_at DESC NULLS LAST`,
  );
  return rows.map((r) => r.data);
}

/** One exercise's `data` JSONB, or null (tombstone surfaced when includeDeleted). */
export async function readExercise(id, { includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT data FROM writers_room_exercises WHERE id = $1`
      : `SELECT data FROM writers_room_exercises WHERE id = $1 AND deleted = FALSE`,
    [id],
  );
  return rows[0]?.data ?? null;
}

/** Every exercise id — live only by default, or all (incl. tombstones) when asked. */
export async function listExerciseIds({ includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT id FROM writers_room_exercises`
      : `SELECT id FROM writers_room_exercises WHERE deleted = FALSE`,
  );
  return rows.map((r) => r.id);
}

function prepareExerciseRow(exercise, now) {
  const deleted = exercise?.deleted === true;
  const deletedAt = deleted ? mirrorTimestamp(exercise?.deletedAt, now) : null;
  const exerciseData = { ...exercise, deleted, deletedAt };
  return {
    id: exercise.id,
    workId: typeof exercise?.workId === 'string' && exercise.workId ? exercise.workId : null,
    status: typeof exercise?.status === 'string' ? exercise.status.slice(0, 16) : null,
    data: toPgJson(exerciseData),
    startedAt: mirrorTimestamp(exercise?.startedAt, null),
    finishedAt: mirrorTimestamp(exercise?.finishedAt, null),
    deleted,
    deletedAt,
  };
}

/** Upsert one exercise on an open transaction client (mirrors the soft-delete pair into `data`). */
function persistExerciseTx(client, exercise) {
  const row = prepareExerciseRow(exercise, new Date().toISOString());
  return client.query(
    `INSERT INTO writers_room_exercises (id, work_id, status, data, started_at, finished_at, deleted, deleted_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
     ON CONFLICT (id) DO UPDATE SET
       work_id = EXCLUDED.work_id,
       status = EXCLUDED.status,
       data = EXCLUDED.data,
       started_at = EXCLUDED.started_at,
       finished_at = EXCLUDED.finished_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [row.id, row.workId, row.status, row.data, row.startedAt, row.finishedAt, row.deleted, row.deletedAt],
  );
}

/** Bulk-upsert exercises on an open transaction client via UNNEST. */
function persistExercisesTx(client, exercises) {
  if (exercises.length === 0) return;
  const now = new Date().toISOString();
  const rows = exercises.map((exercise) => prepareExerciseRow(exercise, now));
  return client.query(
    `INSERT INTO writers_room_exercises (id, work_id, status, data, started_at, finished_at, deleted, deleted_at)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::timestamptz[], $6::timestamptz[], $7::boolean[], $8::timestamptz[])
     ON CONFLICT (id) DO UPDATE SET
       work_id = EXCLUDED.work_id,
       status = EXCLUDED.status,
       data = EXCLUDED.data,
       started_at = EXCLUDED.started_at,
       finished_at = EXCLUDED.finished_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.workId),
      rows.map((r) => r.status),
      rows.map((r) => r.data),
      rows.map((r) => r.startedAt),
      rows.map((r) => r.finishedAt),
      rows.map((r) => r.deleted),
      rows.map((r) => r.deletedAt),
    ],
  );
}

/** Upsert one exercise session. */
export async function writeExercise(exercise) {
  await withTransaction((client) => persistExerciseTx(client, exercise));
}

/** Merge an incoming batch of exercise records from a peer (LWW, tombstone-aware). */
export async function mergeExercisesFromSync(remoteExercises, { source = { via: 'sync', peerId: null } } = {}) {
  return mergeBodylessFromSync('writers_room_exercises', WRITERS_ROOM_EXERCISE_KIND, queueExerciseWrite, mergeExerciseRecord, persistExercisesTx, remoteExercises, source);
}

/** Hard-remove tombstoned exercises whose `deleted_at` is older than the cutoff. */
export async function pruneTombstonedExercises(olderThanMs) {
  return pruneTombstonedRows('writers_room_exercises', olderThanMs);
}

// ---------- works + draft versions ----------

/**
 * Map a work row + its draft rows back to the manifest shape local.js expects:
 * the full work record from `data` with `drafts[]` rebuilt from the
 * draft-version rows (ordered by created_at to preserve version lineage order).
 * Returns null for a missing/soft-deleted work.
 */
function rowsToManifest(workRow, draftRows) {
  if (!workRow) return null;
  const manifest = { ...workRow.data };
  manifest.drafts = draftRows.map((d) => d.data);
  return manifest;
}

/**
 * One work's manifest (rebuilt from its row + draft rows), or null. Live works
 * only by default; `includeDeleted` surfaces a tombstoned work too (federation
 * reads it to compare `updatedAt` and to push the tombstone to peers).
 */
export async function readWork(id, { includeDeleted = false, client } = {}) {
  const run = client ? client.query.bind(client) : query;
  const work = await run(
    includeDeleted
      ? `SELECT data FROM writers_room_works WHERE id = $1`
      : `SELECT data FROM writers_room_works WHERE id = $1 AND deleted = FALSE`,
    [id],
  );
  if (!work.rows[0]) return null;
  const drafts = await run(
    `SELECT data FROM writers_room_draft_versions WHERE work_id = $1 ORDER BY created_at, id`,
    [id],
  );
  return rowsToManifest(work.rows[0], drafts.rows);
}

/** Active draft record for each live requested work id, in one query. */
export async function readActiveDraftsByWorkIds(workIds) {
  const ids = [...new Set([...(workIds || [])].filter((id) => typeof id === 'string' && id.length > 0))];
  const activeByWorkId = new Map();
  if (ids.length === 0) return activeByWorkId;
  const { rows } = await query(
    `SELECT w.id AS work_id, active.data AS active_draft
     FROM writers_room_works w
     INNER JOIN writers_room_draft_versions active
       ON active.id = w.active_draft_version_id AND active.work_id = w.id
     WHERE w.id = ANY($1::text[]) AND w.deleted = FALSE`,
    [ids],
  );
  for (const row of rows) {
    if (row.active_draft) activeByWorkId.set(row.work_id, row.active_draft);
  }
  return activeByWorkId;
}

/** Every work id — live only by default, or all (incl. tombstones) when asked. */
export async function listWorkIds({ includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT id FROM writers_room_works`
      : `SELECT id FROM writers_room_works WHERE deleted = FALSE`,
  );
  return rows.map((r) => r.id);
}

/** Snapshot membership only: no work bodies or draft history are hydrated. */
export async function listOrderedWorkIds({ kind, q, sort, status } = {}) {
  const values = [];
  const filters = ['deleted = FALSE'];
  if (kind) filters.push(`kind = $${values.push(kind)}`);
  const statuses = status ? parseWorkStatusFilter(status) : null;
  if (statuses?.include) filters.push(`status = ANY($${values.push(statuses.include)}::text[])`);
  else if (statuses) filters.push(`COALESCE(status, '') <> ALL($${values.push(statuses.exclude)}::text[])`);
  if (q) filters.push(`strpos(lower(title), lower($${values.push(q)}::text)) > 0`);
  const order = sort === 'title' ? 'lower(title) ASC' : 'updated_at DESC';
  const { rows } = await query(
    `SELECT id FROM writers_room_works WHERE ${filters.join(' AND ')} ORDER BY ${order}, id ASC`, values,
  );
  return rows.map(row => row.id);
}

const SUMMARY_KEYS = [...WORK_SUMMARY_FIELDS, ...WORK_SUMMARY_OPTIONAL_FIELDS];

/** Live summaries only. A supplied page keeps its snapshot order. */
export async function listWorkSummaries(ids) {
  if (ids?.length === 0) return [];
  const { rows } = await query(
    `SELECT (SELECT jsonb_object_agg(key, value)
             FROM jsonb_each(CASE WHEN jsonb_typeof(w.data) = 'object' THEN w.data ELSE '{}'::jsonb END)
             WHERE key = ANY($1::text[])) AS summary,
            (SELECT count(*)::int FROM writers_room_draft_versions WHERE work_id = w.id) AS draft_count,
            COALESCE(active.word_count, 0) AS word_count,
            active.data->'film' AS film
     FROM writers_room_works w
     LEFT JOIN writers_room_draft_versions active ON active.id = w.active_draft_version_id AND active.work_id = w.id
     WHERE w.deleted = FALSE
     ${ids ? 'AND w.id = ANY($2::text[]) ORDER BY array_position($2::text[], w.id) LIMIT cardinality($2::text[])' : ''}`,
    ids ? [SUMMARY_KEYS, ids] : [SUMMARY_KEYS],
  );
  return rows.map(row => summarizeWork(row.summary ?? {}, row.draft_count, row.word_count, row.film ?? null));
}

/** Live work headers without either table's JSONB or a draft join. */
export async function listWorkHeaders() {
  const { rows } = await query(
    `SELECT id, title, active_draft_version_id, updated_at, media_collection_id
     FROM writers_room_works WHERE deleted = FALSE`,
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    activeDraftVersionId: row.active_draft_version_id,
    updatedAt: row.updated_at?.toISOString() ?? null,
    mediaCollectionId: row.media_collection_id,
  }));
}

/** Every live work's manifest, rebuilt with its drafts[] — one pair of queries. */
export async function listWorks({ includeDeleted = false } = {}) {
  const works = await query(
    `SELECT id, data FROM writers_room_works ${includeDeleted ? '' : 'WHERE deleted = FALSE'}`,
  );
  return hydrateWorks(works.rows);
}

async function hydrateWorks(works) {
  if (works.length === 0) return [];
  const drafts = await query(
    `SELECT work_id, data FROM writers_room_draft_versions
     WHERE work_id = ANY($1::text[]) ORDER BY created_at, id`,
    [works.map((r) => r.id)],
  );
  const draftsByWork = new Map();
  for (const d of drafts.rows) {
    if (!draftsByWork.has(d.work_id)) draftsByWork.set(d.work_id, []);
    draftsByWork.get(d.work_id).push({ data: d.data });
  }
  return works.map((w) => rowsToManifest(w, draftsByWork.get(w.id) || []));
}

/**
 * Cheap live-work tally (#2729) — the count listWorks().length used to pay for
 * by running the drafts query and rebuilding every work's full manifest.
 *
 * `deleted` here is a real column (not a JSONB mirror), and it is the SAME
 * predicate listWorks() above filters on — so the two agree by construction.
 * Unlike universeBuilder, no sanitizer sits between the row and the caller on
 * this path, so there is no drop-on-read case to reconcile.
 */
export async function countWorks() {
  const { rows } = await query(
    `SELECT COUNT(*) AS count FROM writers_room_works WHERE deleted = FALSE`,
  );
  return parseInt(rows[0].count, 10);
}

function prepareDraftRow(workId, draft, now) {
  return {
    id: draft.id,
    workId,
    label: typeof draft?.label === 'string' ? draft.label : null,
    contentFile: String(draft?.contentFile ?? ''),
    contentHash: typeof draft?.contentHash === 'string' ? draft.contentHash : null,
    wordCount: Number.isInteger(draft?.wordCount) ? draft.wordCount : 0,
    segmentIndex: toPgJson(Array.isArray(draft?.segmentIndex) ? draft.segmentIndex : []),
    createdFromVersionId: typeof draft?.createdFromVersionId === 'string' ? draft.createdFromVersionId : null,
    data: toPgJson(draft),
    createdAt: mirrorTimestamp(draft?.createdAt, now),
  };
}

/** Bulk-upsert draft-version rows via one UNNEST statement, deduplicating by draft id. */
async function upsertDraftVersionsTx(client, draftEntries) {
  const byId = new Map();
  for (const entry of draftEntries) {
    if (!entry?.draft || typeof entry.draft.id !== 'string') continue;
    byId.set(entry.draft.id, entry);
  }
  if (byId.size === 0) return;
  const now = new Date().toISOString();
  const rows = [...byId.values()].map(({ workId, draft }) => prepareDraftRow(workId, draft, now));
  await client.query(
    `INSERT INTO writers_room_draft_versions
       (id, work_id, label, content_file, content_hash, word_count,
        segment_index, created_from_version_id, data, created_at)
     SELECT * FROM UNNEST(
       $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
       $6::int[], $7::jsonb[], $8::text[], $9::jsonb[], $10::timestamptz[]
     )
     ON CONFLICT (id) DO UPDATE SET
       work_id = EXCLUDED.work_id,
       label = EXCLUDED.label,
       content_file = EXCLUDED.content_file,
       content_hash = EXCLUDED.content_hash,
       word_count = EXCLUDED.word_count,
       segment_index = EXCLUDED.segment_index,
       created_from_version_id = EXCLUDED.created_from_version_id,
       data = EXCLUDED.data`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.workId),
      rows.map((r) => r.label),
      rows.map((r) => r.contentFile),
      rows.map((r) => r.contentHash),
      rows.map((r) => r.wordCount),
      rows.map((r) => r.segmentIndex),
      rows.map((r) => r.createdFromVersionId),
      rows.map((r) => r.data),
      rows.map((r) => r.createdAt),
    ],
  );
}

function prepareWorkRow(manifest, now) {
  const createdAt = mirrorTimestamp(manifest?.createdAt, now);
  const deleted = manifest?.deleted === true;
  const deletedAt = deleted ? mirrorTimestamp(manifest?.deletedAt, now) : null;
  const { drafts: _omit, ...rest } = manifest;
  // Mirror the tombstone trio INTO the JSONB so readWork(includeDeleted) surfaces
  // it to the sync sanitizer (the columns alone are never read back into data).
  const workData = { ...rest, deleted, deletedAt };
  return {
    id: manifest.id,
    folderId: typeof manifest?.folderId === 'string' && manifest.folderId ? manifest.folderId : null,
    title: String(manifest?.title ?? ''),
    kind: typeof manifest?.kind === 'string' ? manifest.kind.slice(0, 32) : null,
    status: typeof manifest?.status === 'string' ? manifest.status.slice(0, 32) : null,
    activeDraftVersionId: typeof manifest?.activeDraftVersionId === 'string' ? manifest.activeDraftVersionId : null,
    pipelineSeriesId: typeof manifest?.pipelineSeriesId === 'string' ? manifest.pipelineSeriesId : null,
    pipelineIssueId: typeof manifest?.pipelineIssueId === 'string' ? manifest.pipelineIssueId : null,
    cdProjectId: typeof manifest?.cdProjectId === 'string' ? manifest.cdProjectId : null,
    mediaCollectionId: typeof manifest?.mediaCollectionId === 'string' ? manifest.mediaCollectionId : null,
    data: toPgJson(workData),
    createdAt,
    updatedAt: mirrorTimestamp(manifest?.updatedAt, createdAt),
    deleted,
    deletedAt,
  };
}

/**
 * Upsert a work manifest AND its draft versions atomically. The manifest's
 * `drafts[]` array is the authoritative version set: we upsert all draft rows
 * in one UNNEST query and DELETE any draft rows for this work no longer in the
 * array (covers a version delete). `created_at` is preserved on conflict for
 * both the work and each draft. Runs in a transaction so a half-written work
 * never leaves orphan draft rows or a draft set out of sync with the manifest.
 */
export async function writeWork(manifest) {
  await withTransaction((client) => persistWorkTx(client, manifest));
  return manifest;
}

/**
 * Upsert a work manifest + its draft rows on an open transaction client. Shared
 * by `writeWork` (its own transaction) and `deleteWork`. The work row's `data`
 * holds the manifest WITHOUT the drafts[] array — the draft rows are
 * authoritative — but WITH the normalized soft-delete pair so the sync
 * sanitizer round-trips a tombstone. Honors `manifest.deleted`/`manifest.deletedAt`
 * (default live) so a tombstone merge persists the deletion instead of
 * resurrecting the row.
 */
export async function persistWorkTx(client, manifest, { insertOnly = false } = {}) {
  const row = prepareWorkRow(manifest, new Date().toISOString());
  // `drafts` absent (not an array) means "don't touch the draft rows" — the
  // soft-delete tombstone path persists only the work row and must KEEP the
  // existing draft rows (+ .md bodies) until hard-prune. An empty array still
  // means "authoritative empty set → delete all draft rows" (the original
  // behavior writeWork relied on for a version delete).
  const hasDrafts = Array.isArray(manifest?.drafts);
  const drafts = hasDrafts ? manifest.drafts : [];
  const result = await client.query(
    `INSERT INTO writers_room_works
       (id, folder_id, title, kind, status, active_draft_version_id,
        pipeline_series_id, pipeline_issue_id, cd_project_id, media_collection_id,
        data, created_at, updated_at, deleted, deleted_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
     ON CONFLICT (id) DO ${insertOnly ? 'NOTHING' : `UPDATE SET
       folder_id = EXCLUDED.folder_id,
       title = EXCLUDED.title,
       kind = EXCLUDED.kind,
       status = EXCLUDED.status,
       active_draft_version_id = EXCLUDED.active_draft_version_id,
       pipeline_series_id = EXCLUDED.pipeline_series_id,
       pipeline_issue_id = EXCLUDED.pipeline_issue_id,
       cd_project_id = EXCLUDED.cd_project_id,
       media_collection_id = EXCLUDED.media_collection_id,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`}`,
    [
      row.id,
      row.folderId,
      row.title,
      row.kind,
      row.status,
      row.activeDraftVersionId,
      row.pipelineSeriesId,
      row.pipelineIssueId,
      row.cdProjectId,
      row.mediaCollectionId,
      row.data,
      row.createdAt,
      row.updatedAt,
      row.deleted,
      row.deletedAt,
    ],
  );
  if (insertOnly && result.rowCount !== 1) throw new ServerError('Film import ID already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
  if (!hasDrafts) return; // tombstone-only persist — leave draft rows untouched
  await upsertDraftVersionsTx(
    client,
    drafts.filter((d) => d && typeof d.id === 'string').map((draft) => ({ workId: manifest.id, draft })),
  );
  // Prune draft rows that are no longer part of the manifest (version delete).
  const keepIds = drafts.map((d) => d?.id).filter((id) => typeof id === 'string');
  if (keepIds.length > 0) {
    await client.query(
      `DELETE FROM writers_room_draft_versions WHERE work_id = $1 AND id <> ALL($2::text[])`,
      [manifest.id, keepIds],
    );
  } else {
    await client.query(`DELETE FROM writers_room_draft_versions WHERE work_id = $1`, [manifest.id]);
  }
  // A removed version's Film continuity bindings go with it; the other versions keep theirs.
  const { pruneFilmDraftBindings } = await import('../continuityAudit/scopeLifecycle.js');
  await pruneFilmDraftBindings(manifest.id, keepIds, client.query.bind(client));
}

/**
 * Bulk-upsert a chunk of work manifests + their draft versions in constant SQL
 * statements per chunk. Tombstone-only manifests (where `manifest.drafts` is
 * absent) leave their existing draft rows untouched.
 */
async function persistWorksTx(client, manifests) {
  if (manifests.length === 0) return;
  const now = new Date().toISOString();
  const rows = manifests.map((manifest) => prepareWorkRow(manifest, now));
  await client.query(
    `INSERT INTO writers_room_works
       (id, folder_id, title, kind, status, active_draft_version_id,
        pipeline_series_id, pipeline_issue_id, cd_project_id, media_collection_id,
        data, created_at, updated_at, deleted, deleted_at)
     SELECT * FROM UNNEST(
       $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
       $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
       $11::jsonb[], $12::timestamptz[], $13::timestamptz[], $14::boolean[], $15::timestamptz[]
     )
     ON CONFLICT (id) DO UPDATE SET
       folder_id = EXCLUDED.folder_id,
       title = EXCLUDED.title,
       kind = EXCLUDED.kind,
       status = EXCLUDED.status,
       active_draft_version_id = EXCLUDED.active_draft_version_id,
       pipeline_series_id = EXCLUDED.pipeline_series_id,
       pipeline_issue_id = EXCLUDED.pipeline_issue_id,
       cd_project_id = EXCLUDED.cd_project_id,
       media_collection_id = EXCLUDED.media_collection_id,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.folderId),
      rows.map((r) => r.title),
      rows.map((r) => r.kind),
      rows.map((r) => r.status),
      rows.map((r) => r.activeDraftVersionId),
      rows.map((r) => r.pipelineSeriesId),
      rows.map((r) => r.pipelineIssueId),
      rows.map((r) => r.cdProjectId),
      rows.map((r) => r.mediaCollectionId),
      rows.map((r) => r.data),
      rows.map((r) => r.createdAt),
      rows.map((r) => r.updatedAt),
      rows.map((r) => r.deleted),
      rows.map((r) => r.deletedAt),
    ],
  );
  const worksWithDraftsIds = [];
  const draftEntries = [];
  const keepWorkIds = [];
  const keepDraftIds = [];
  for (const manifest of manifests) {
    if (!Array.isArray(manifest?.drafts)) continue; // tombstone-only persist — leave draft rows untouched
    worksWithDraftsIds.push(manifest.id);
    for (const draft of manifest.drafts) {
      if (!draft || typeof draft.id !== 'string') continue;
      draftEntries.push({ workId: manifest.id, draft });
      keepWorkIds.push(manifest.id);
      keepDraftIds.push(draft.id);
    }
  }
  if (worksWithDraftsIds.length === 0) return;
  await upsertDraftVersionsTx(client, draftEntries);
  await client.query(
    `DELETE FROM writers_room_draft_versions d
     WHERE d.work_id = ANY($1::text[])
       AND NOT EXISTS (
         SELECT 1 FROM UNNEST($2::text[], $3::text[]) AS keep(work_id, id)
         WHERE keep.work_id = d.work_id AND keep.id = d.id
       )`,
    [worksWithDraftsIds, keepWorkIds, keepDraftIds],
  );
  const { pruneFilmDraftBindingsBatch } = await import('../continuityAudit/scopeLifecycle.js');
  await pruneFilmDraftBindingsBatch(worksWithDraftsIds, keepWorkIds, keepDraftIds, client.query.bind(client));
}

/**
 * Soft-delete a work (tombstone) so the deletion federates and an out-of-date
 * peer can't resurrect it via the LWW merge (#1565). The work row + its draft
 * rows + the on-disk .md bodies all stay until tombstone GC hard-prunes them
 * (`pruneTombstonedWorks`); `deleted`/`deletedAt`/`updatedAt` stamp now so the
 * tombstone wins on merge. Idempotent: a missing/already-deleted work is a no-op
 * (the caller already 404s a missing work before reaching here).
 */
export async function deleteWork(id) {
  await withTransaction(async (client) => {
    const sel = await client.query(`SELECT deleted, data FROM writers_room_works WHERE id = $1 FOR UPDATE`, [id]);
    const row = sel.rows[0];
    const current = row?.data;
    // A split-brain row (column FALSE, data.deleted true) must still be repairable (#17919).
    if (!row || (row.deleted === true && current?.deleted === true)) return;
    const now = new Date().toISOString();
    await persistWorkTx(client, { ...current, drafts: undefined, deleted: true, deletedAt: now, updatedAt: now });
    // Film continuity is machine-local and does not outlive its work, as for other continuity scopes.
    const { deleteContinuityScope } = await import('../continuityAudit/scopeLifecycle.js');
    await deleteContinuityScope({ kind: 'film', id }, client.query.bind(client));
  });
}

/**
 * Merge an incoming batch of work records from a peer (per-record push). Each
 * record's read-modify-write holds `queueWorkWrite(id)`, because a local mutator
 * reads its manifest outside any transaction and the row lock alone would let it
 * write that stale snapshot over the merge; `SELECT … FOR UPDATE` covers the
 * unqueued row writers. LWW
 * on `updatedAt` (tombstone-aware) via the shared `mergeWorkRecord` decision —
 * identical to the file backend so the two can't drift. Mirrors
 * `mergeProjectsFromSync`: seeds/advances the conflict-journal base hash and
 * journals the about-to-be-overwritten local version when remote wins
 * (best-effort, never throws into the merge). When local wins but adopts the peer's
 * extra draft versions, nothing is overwritten and the base hash stays: the peer has
 * not seen the local edits, so a later divergence must still be journaled. Returns `{ applied, count }`.
 */
export async function mergeWorksFromSync(remoteWorks, { source = { via: 'sync', peerId: null }, senderSchemaVersions = null } = {}) {
  if (!Array.isArray(remoteWorks)) return { applied: false, count: 0 };
  const changedWorks = [];
  for (let offset = 0; offset < remoteWorks.length; offset += SYNC_MERGE_CHUNK_SIZE) {
    const chunk = remoteWorks.slice(offset, offset + SYNC_MERGE_CHUNK_SIZE);
    const ids = [...new Set(chunk.map((r) => (typeof r?.id === 'string' && r.id ? r.id : null)).filter(Boolean))].sort();
    if (ids.length === 0) continue;
    const chunkChanged = await withSortedWorkQueues(ids, () => withTransaction(async (client) => {
      // Lock all work rows for this chunk in sorted ID order, then hydrate all
      // existing draft rows in one query so LWW + conflict journal see full manifests.
      const sel = await client.query(
        `SELECT id, data FROM writers_room_works WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      const byId = new Map();
      if (sel.rows.length > 0) {
        const existingIds = sel.rows.map((r) => r.id);
        const draftRows = await client.query(
          `SELECT work_id, data FROM writers_room_draft_versions WHERE work_id = ANY($1::text[]) ORDER BY work_id, created_at, id`,
          [existingIds],
        );
        const draftsByWork = new Map();
        for (const row of draftRows.rows) {
          let list = draftsByWork.get(row.work_id);
          if (!list) {
            list = [];
            draftsByWork.set(row.work_id, list);
          }
          list.push({ data: row.data });
        }
        for (const workRow of sel.rows) {
          const manifest = rowsToManifest(workRow, draftsByWork.get(workRow.id) || []);
          if (manifest) byId.set(workRow.id, manifest);
        }
      }
      const finalById = new Map();
      const baseHashById = new Map();
      const toJournal = [];
      const overwrittenOrInsertedIds = new Set();
      const chunkApplied = [];
      for (const remote of chunk) {
        const local = typeof remote?.id === 'string' ? (byId.get(remote.id) ?? null) : null;
        const { next, inserted, remoteWins, combined, changed: didChange } = mergeWorkRecord(local, remote, { senderSchemaVersions });
        if (!next) continue; // malformed remote → dropped
        if (inserted) {
          byId.set(next.id, next);
          finalById.set(next.id, next);
          baseHashById.set(next.id, next);
          overwrittenOrInsertedIds.add(next.id);
          chunkApplied.push({ work: next });
          continue;
        }
        if (!didChange) continue;
        if (remoteWins && !overwrittenOrInsertedIds.has(next.id)) {
          toJournal.push({ kind: WRITERS_ROOM_WORK_KIND, id: next.id, local, remote: next, source });
        }
        byId.set(next.id, next);
        finalById.set(next.id, next);
        if (remoteWins) {
          baseHashById.set(next.id, next);
          overwrittenOrInsertedIds.add(next.id);
        }
        chunkApplied.push({ work: next, combined });
      }
      if (finalById.size === 0) return [];
      for (const entry of toJournal) {
        await maybeJournalBeforeOverwrite(entry);
      }
      const ordered = [...finalById.keys()].sort().map((id) => finalById.get(id));
      await persistWorksTx(client, ordered);
      for (const [id, work] of baseHashById) {
        await setSyncBaseHash(WRITERS_ROOM_WORK_KIND, id, contentHashForRecord(WRITERS_ROOM_WORK_KIND, work));
      }
      return chunkApplied;
    }));
    if (chunkChanged.length > 0) changedWorks.push(...chunkChanged);
  }
  await flushBaseHashes();
  announceSyncedWorks(changedWorks);
  if (changedWorks.length === 0) return { applied: false, count: 0 };
  return { applied: true, count: changedWorks.length };
}

/** Ids of works whose tombstone is older than the cutoff (GC candidates). */
export async function listPrunableWorkIds(olderThanMs) {
  if (!Number.isFinite(olderThanMs)) return [];
  const { rows } = await query(
    `SELECT id FROM writers_room_works
     WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1`,
    [new Date(olderThanMs).toISOString()],
  );
  return rows.map((r) => r.id);
}

/**
 * Hard-remove one tombstoned work (+ its draft rows) if its tombstone is STILL
 * older than the cutoff: the candidate may have been revived since it was listed.
 * Returns whether it was removed. The facade (sync.js) holds the work's write
 * queue and a backup lease, and rm's the on-disk dir.
 */
export async function pruneTombstonedWork(id, olderThanMs) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM writers_room_works
       WHERE id = $1 AND deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $2
       RETURNING id`,
      [id, new Date(olderThanMs).toISOString()],
    );
    if (rows.length === 0) return false;
    await client.query(`DELETE FROM writers_room_draft_versions WHERE work_id = $1`, [id]);
    const { deleteContinuityScope } = await import('../continuityAudit/scopeLifecycle.js');
    await deleteContinuityScope({ kind: 'film', id }, client.query.bind(client));
    return true;
  });
}

const soundtrackArray = (value) => `CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END`;
const soundtrackAudio = (value) => `'filename', ${value}->'filename', 'label', ${value}->'label', 'durationSec', ${value}->'durationSec'`;

/** The files and labels of every live draft's Film soundtrack tracks, oldest draft first. No draft is loaded whole. */
export async function listSoundtrackAudioNames() {
  const { rows } = await query(
    `SELECT jsonb_build_object(${soundtrackAudio('s.track')}, 'takes', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(${soundtrackAudio('k.take')}) ORDER BY k.n)
         FROM jsonb_array_elements(${soundtrackArray("s.track->'takes'")}) WITH ORDINALITY AS k(take, n)
       ), '[]'::jsonb)) AS track
       FROM writers_room_draft_versions v
       JOIN writers_room_works w ON w.id = v.work_id AND w.deleted = FALSE
       CROSS JOIN LATERAL jsonb_array_elements(${soundtrackArray("v.data#>'{soundtrack,tracks}'")}) WITH ORDINALITY AS s(track, n)
       ORDER BY v.created_at, v.id, s.n`,
  );
  return rows.map(({ track }) => track);
}

/**
 * Every live draft-version row (work_id + the metadata) for the restore-coherence
 * check — every row's content_file must exist on disk + content_hash must match.
 */
export async function listDraftVersionsForCoherence() {
  const { rows } = await query(
    `SELECT v.id, v.work_id, v.content_file, v.content_hash
       FROM writers_room_draft_versions v
       JOIN writers_room_works w ON w.id = v.work_id AND w.deleted = FALSE
       ORDER BY v.work_id, v.created_at`,
  );
  return rows.map((r) => ({
    id: r.id, workId: r.work_id, contentFile: r.content_file, contentHash: r.content_hash,
  }));
}
