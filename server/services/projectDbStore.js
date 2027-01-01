import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { query, withTransaction } from '../lib/db.js';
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
import { toPgJson } from '../lib/pgJson.js';

// Every write rewrites the whole JSONB document, so a record this large makes each edit slow (#16210).
const LARGE_PROJECT_RECORD_BYTES = 5 * 1024 * 1024;
const MB = 1024 * 1024;
const JSON_FIELD = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const SYNC_MERGE_CHUNK_SIZE = 100;

export function createProjectDbStore({ table, kind, idPrefix, logEmoji, logLabel, logic, continuityKind, pageHeaderFields = {}, largeRecordBytes = LARGE_PROJECT_RECORD_BYTES }) {
  if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error(`Invalid project table: ${table}`);
  const extraHeaderColumns = Object.entries(pageHeaderFields).map(([field, column]) => {
    if (![field, column].every(name => JSON_FIELD.test(name))) throw new Error(`Invalid project page header field: ${field}`);
    return `, ${column} AS "${field}"`;
  }).join('');
  let summaryData = 'data';
  if (logic.summaryProjectionSql) {
    summaryData = `(${logic.summaryProjectionSql}) AS data`;
  } else if (logic.summaryReadOmissions) {
    const { field, keys } = logic.summaryReadOmissions;
    if (![field, ...keys].every(key => JSON_FIELD.test(key))) throw new Error('Invalid project summary field');
    // Replace the nested object once, and preserve older rows with a missing or non-object value.
    summaryData = `CASE WHEN jsonb_typeof(data->'${field}') = 'object'
      THEN jsonb_set(data, '{${field}}', (data->'${field}') - ARRAY[${keys.map(key => `'${key}'`).join(', ')}]::text[])
      ELSE data END AS data`;
  }
  const sync = makeSyncKind(kind);
  // Highest whole MB already logged per record, so a large record logs once per MB it grows, not on every edit.
  const loggedLargeMb = new Map();

  function noteRecordSize(id, json) {
    const bytes = Buffer.byteLength(json);
    if (bytes < largeRecordBytes) {
      loggedLargeMb.delete(id);
      return;
    }
    const mb = Math.floor(bytes / MB);
    if (mb <= (loggedLargeMb.get(id) ?? -1)) return;
    loggedLargeMb.set(id, mb);
    console.log(`🐢 ${logLabel} project ${id} stored record is ${(bytes / MB).toFixed(1)} MB (over ${(largeRecordBytes / MB).toFixed(0)} MB); every write rewrites it whole`);
  }

  function rowToProject(row) {
    if (!row) return null;
    const project = row.data && !row.data.id ? { ...row.data, id: row.id } : row.data;
    return logic.afterLoad && project ? logic.afterLoad(project) : project;
  }

  function preparePersistRow(project, now) {
    if (!project?.id) {
      throw new ServerError(`Cannot persist a ${logLabel} project without an id`, {
        status: 500,
        code: 'PROJECT_ID_MISSING',
      });
    }
    const prepared = logic.beforeSave ? logic.beforeSave(project) : project;
    // `toStored` encodes only the JSONB written (#16210); the caller gets the record `rowToProject` reads back.
    const data = toPgJson(logic.toStored ? logic.toStored(prepared) : prepared);
    noteRecordSize(prepared.id, data);
    const createdAt = logic.mirrorTimestamp(prepared.createdAt, now);
    return {
      prepared,
      id: prepared.id,
      status: logic.mirrorStatus(prepared.status),
      data,
      createdAt,
      updatedAt: logic.mirrorTimestamp(prepared.updatedAt, createdAt),
      deleted: prepared.deleted === true,
      deletedAt: logic.mirrorTimestamp(prepared.deletedAt, null),
    };
  }

  async function persist(exec, project) {
    const row = preparePersistRow(project, new Date().toISOString());
    await exec(
      `INSERT INTO ${table} (id, status, data, created_at, updated_at, deleted, deleted_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         data = EXCLUDED.data,
         updated_at = EXCLUDED.updated_at,
         deleted = EXCLUDED.deleted,
         deleted_at = EXCLUDED.deleted_at`,
      [row.id, row.status, row.data, row.createdAt, row.updatedAt, row.deleted, row.deletedAt],
    );
    return row.prepared;
  }

  async function persistMany(exec, projects) {
    if (projects.length === 0) return;
    const now = new Date().toISOString();
    const rows = projects.map((project) => preparePersistRow(project, now));
    await exec(
      `INSERT INTO ${table} (id, status, data, created_at, updated_at, deleted, deleted_at)
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::jsonb[], $4::timestamptz[], $5::timestamptz[], $6::boolean[], $7::timestamptz[])
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         data = EXCLUDED.data,
         updated_at = EXCLUDED.updated_at,
         deleted = EXCLUDED.deleted,
         deleted_at = EXCLUDED.deleted_at`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.status),
        rows.map((r) => r.data),
        rows.map((r) => r.createdAt),
        rows.map((r) => r.updatedAt),
        rows.map((r) => r.deleted),
        rows.map((r) => r.deletedAt),
      ],
    );
  }

  function resolveExcludedStatuses(excludeStatuses, statusFilter) {
    if (excludeStatuses?.length) return excludeStatuses;
    if (statusFilter && typeof logic.excludedStatusesForFilter === 'function') {
      return logic.excludedStatusesForFilter(statusFilter);
    }
    return null;
  }

  function buildListWhere({ includeDeleted = false, excluded = null, paramStart = 1 } = {}) {
    const clauses = [];
    const params = [];
    if (!includeDeleted) clauses.push('deleted = FALSE');
    if (excluded?.length) {
      params.push(excluded);
      // Filter on the stored generated `page_status` column (`data->>'status'`) without detoasting `data`.
      // COALESCE keeps rows with NULL/absent status eligible, matching client `creativeProjectPhase`.
      clauses.push(`COALESCE(page_status, '') <> ALL($${paramStart + params.length - 1}::text[])`);
    }
    return {
      where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  // `batchSize` reads the bodies a few rows at a time, so parsing every record at once does not stall the event loop.
  async function listProjects({ includeDeleted = false, statusFilter, excludeStatuses, batchSize } = {}) {
    const excluded = resolveExcludedStatuses(excludeStatuses, statusFilter);
    const { where, params } = buildListWhere({ includeDeleted, excluded });
    const sql = `SELECT id${batchSize ? '' : ', data'} FROM ${table}${where} ORDER BY created_at ASC, id ASC`;
    const result = params.length ? await query(sql, params) : await query(sql);
    if (!batchSize) return result.rows.map(rowToProject);
    // Ids are taken once, so a delete between batches cannot shift a live record out of the read.
    const ids = result.rows.map(row => row.id);
    const projects = [];
    for (let start = 0; start < ids.length; start += batchSize) {
      projects.push(...await readProjectsByIds(ids.slice(start, start + batchSize), { includeDeleted }));
      await nextTurn();
    }
    return projects;
  }

  async function listProjectSummaries({ includeDeleted = false, statusFilter, excludeStatuses } = {}) {
    const excluded = resolveExcludedStatuses(excludeStatuses, statusFilter);
    const { where, params } = buildListWhere({ includeDeleted, excluded });
    const sql = `SELECT id, ${summaryData} FROM ${table}${where} ORDER BY created_at ASC, id ASC`;
    const result = params.length ? await query(sql, params) : await query(sql);
    return result.rows.map(rowToProject);
  }

  async function listProjectHeaders({ includeDeleted = false, extra = false, withRevision = false } = {}) {
    const where = includeDeleted ? '' : ' WHERE deleted = FALSE';
    // Keep same-millisecond writes (including hydration between two writes) distinct.
    const { rows } = await query(`SELECT id${withRevision ? ', xmin::text AS revision' : ''},
      page_created_at AS "createdAt", page_updated_at AS "updatedAt", page_status AS status, name${extra ? extraHeaderColumns : ''}
      FROM ${table}${where} ORDER BY created_at ASC, id ASC`);
    return rows;
  }

  async function readProjectPage({ includeDeleted, limit, offset, compare, filter, filterNeedsExtraHeaders, sort, statusFilter, excludeStatuses }) {
    const excluded = resolveExcludedStatuses(excludeStatuses, statusFilter);
    if (!compare && !filter) {
      const { where, params: filterParams } = buildListWhere({ includeDeleted, excluded, paramStart: 3 });
      const order = sort === 'updated'
        ? 'updated_at DESC, created_at DESC, id DESC'
        : 'created_at ASC, id ASC';
      const { rows: [{ ids, total }] } = await query(`
        SELECT ARRAY(SELECT id FROM ${table}${where} ORDER BY ${order} LIMIT $1 OFFSET $2) AS ids,
               (SELECT COUNT(*)::int FROM ${table}${where}) AS total`, [limit, offset, ...filterParams]);
      return { ids, total };
    }
    // The caller's comparator may fall back to a different timestamp than
    // the write-safe SQL columns. These mirrors retain the original values.
    const rows = await listProjectHeaders({ includeDeleted, extra: filter && filterNeedsExtraHeaders });
    const excludedSet = excluded?.length ? new Set(excluded) : null;
    const headers = rows.filter((row) => (!excludedSet || !excludedSet.has(row.status)) && (!filter || filter(row)));
    if (compare) headers.sort(compare);
    return { ids: headers.slice(offset, offset + limit).map(({ id }) => id), total: headers.length };
  }

  async function listProjectPage({ includeDeleted = false, limit = 50, offset = 0, compare, filter, filterNeedsExtraHeaders = true, sort, statusFilter, excludeStatuses, summary = false } = {}) {
    const { ids, total } = await readProjectPage({ includeDeleted, limit, offset, compare, filter, filterNeedsExtraHeaders, sort, statusFilter, excludeStatuses });
    const projects = new Map((await readProjectsByIds(ids, { includeDeleted }, summary ? summaryData : 'data')).map(project => [project.id, project]));
    return { items: ids.map(id => projects.get(id)).filter(Boolean), total, limit, offset };
  }

  // `summary` leaves out the logic's `summaryReadOmissions`, so a read that never shows them does not ship them.
  async function getProject(id, { includeDeleted = false, summary = false } = {}) {
    const result = await query(`SELECT id, ${summary ? summaryData : 'data'} FROM ${table} WHERE id = $1`, [id]);
    const project = rowToProject(result.rows[0]);
    if (!project) return null;
    return includeDeleted || !project.deleted ? project : null;
  }

  async function projectExists(id, { includeDeleted = false } = {}) {
    const live = includeDeleted ? '' : ' AND deleted = FALSE';
    const result = await query(`SELECT 1 FROM ${table} WHERE id = $1${live}`, [id]);
    return result.rows.length > 0;
  }

  async function readProjectsByIds(ids, { includeDeleted = false, withRevision = false } = {}, dataColumn = 'data') {
    const wanted = [...new Set((ids || []).filter(Boolean))];
    if (wanted.length === 0) return [];
    const live = includeDeleted ? '' : ' AND deleted = FALSE';
    const result = await query(
      `SELECT id, ${dataColumn}${withRevision ? ', xmin::text AS revision' : ''} FROM ${table} WHERE id = ANY($1)${live} ORDER BY created_at ASC, id ASC`,
      [wanted],
    );
    return withRevision
      ? result.rows.map(row => ({ project: rowToProject(row), revision: row.revision }))
      : result.rows.map(rowToProject);
  }

  const getProjectsByIds = (ids, options) => readProjectsByIds(ids, options);
  const getProjectSummariesByIds = (ids, options) => readProjectsByIds(ids, options, summaryData);

  async function getProjectStatusesByIds(ids, { includeDeleted = false } = {}) {
    const wanted = [...new Set((ids || []).filter(Boolean))];
    if (wanted.length === 0) return [];
    const live = includeDeleted ? '' : ' AND deleted = FALSE';
    const result = await query(
      `SELECT id, status, data->>'failureReason' AS "failureReason" FROM ${table} WHERE id = ANY($1)${live} ORDER BY created_at ASC, id ASC`,
      [wanted],
    );
    return result.rows.map((row) => ({
      id: row.id,
      status: row.status ?? null,
      failureReason: row.failureReason || null,
    }));
  }

  async function listProjectIds({ includeDeleted = false } = {}) {
    const where = includeDeleted ? '' : ' WHERE deleted = FALSE';
    const result = await query(`SELECT id FROM ${table}${where}`);
    return result.rows.map((row) => row.id);
  }

  // Live `{ id, name }` rows without loading the JSONB bodies (sidebar nav).
  async function listProjectNames({ excludeArchived = false } = {}) {
    const archiveColumn = pageHeaderFields.libraryArchived;
    const activeOnly = excludeArchived && archiveColumn ? ` AND ${archiveColumn} = FALSE` : '';
    const result = await query(`SELECT id, name FROM ${table} WHERE deleted = FALSE${activeOnly} ORDER BY created_at ASC, id ASC`);
    return result.rows.map(({ id, name }) => ({ id, name: name ?? null }));
  }

  async function createProject(input, buildOptions = {}) {
    const id = `${idPrefix}-${randomUUID()}`;
    const extra = typeof buildOptions === 'function'
      ? await buildOptions({ id, input })
      : buildOptions;
    const project = logic.buildProjectRecord(input, { id, now: new Date().toISOString(), ...extra });
    const persisted = await persist(query, project);
    console.log(`${logEmoji} Created ${logLabel} project: ${id}`);
    return persisted;
  }

  async function withLockedProject(id, mutate, { allowMissing = false } = {}) {
    return withTransaction(async (client) => {
      const selected = await client.query(`SELECT id, data FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      const project = rowToProject(selected.rows[0]);
      if (!project || project.deleted) {
        if (allowMissing) return { __missing: true };
        throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
      }
      const { project: next, result, skipPersist } = await mutate(project, client);
      const persisted = skipPersist ? next : await persist(client.query.bind(client), next);
      return { project: persisted, result };
    });
  }

  async function updateProject(id, patch) {
    const { project } = await withLockedProject(id, (current) => ({
      project: logic.applyProjectPatch(current, patch),
    }));
    return project;
  }

  async function deleteProject(id, { validate } = {}) {
    const { result } = await withLockedProject(id, async (current, client) => {
      validate?.(current);
      if (continuityKind) {
        const { deleteContinuityScope } = await import('./continuityAudit/scopeLifecycle.js');
        await deleteContinuityScope({ kind: continuityKind, id }, client.query.bind(client));
      }
      const now = new Date().toISOString();
      return {
        project: { ...current, deleted: true, deletedAt: now, updatedAt: now },
        result: { ok: true },
      };
    });
    return result;
  }

  async function mergeProjectsFromSync(remoteProjects, { source = { via: 'sync', peerId: null } } = {}) {
    if (!Array.isArray(remoteProjects)) return { applied: false, count: 0 };
    let count = 0;
    for (let offset = 0; offset < remoteProjects.length; offset += SYNC_MERGE_CHUNK_SIZE) {
      const chunk = remoteProjects.slice(offset, offset + SYNC_MERGE_CHUNK_SIZE);
      const ids = [...new Set(chunk.map((r) => (typeof r?.id === 'string' && r.id ? r.id : null)).filter(Boolean))].sort();
      if (ids.length === 0) continue;
      const chunkCount = await withTransaction(async (client) => {
        const selected = await client.query(
          `SELECT id, data FROM ${table} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
          [ids],
        );
        const byId = new Map();
        for (const row of selected.rows) {
          const project = rowToProject(row);
          if (project) byId.set(project.id, project);
        }
        const { changes } = sync.applySyncMerge({
          byId,
          remoteProjects: chunk,
          source,
          mergeProjectRecord: logic.mergeProjectRecord,
        });
        if (changes.length === 0) return 0;
        const finalById = new Map();
        const seenIds = new Set();
        for (const change of changes) {
          if (!change.inserted && !seenIds.has(change.id)) {
            await maybeJournalBeforeOverwrite(change);
          }
          seenIds.add(change.id);
          finalById.set(change.id, change.remote);
        }
        const ordered = [...finalById.keys()].sort().map((id) => finalById.get(id));
        await persistMany(client.query.bind(client), ordered);
        for (const project of ordered) {
          await setSyncBaseHash(kind, project.id, contentHashForRecord(kind, project));
        }
        return changes.length;
      });
      count += chunkCount;
    }
    await flushBaseHashes();
    return { applied: count > 0, count };
  }

  async function pruneTombstonedProjects(olderThanMs) {
    if (!Number.isFinite(olderThanMs)) return { pruned: 0 };
    const rows = await withTransaction(async (client) => {
      const result = await client.query(
        `DELETE FROM ${table}
         WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1
         RETURNING id`,
        [new Date(olderThanMs).toISOString()],
      );
      if (continuityKind && result.rows.length) {
        const { deleteContinuityScope } = await import('./continuityAudit/scopeLifecycle.js');
        for (const { id } of result.rows) {
          await deleteContinuityScope({ kind: continuityKind, id }, client.query.bind(client));
        }
      }
      return result.rows;
    });
    await withBaseHashFlushBatch(async () => {
      for (const row of rows) await deleteSyncBaseHash(kind, row.id);
    });
    return { pruned: rows.length };
  }

  return {
    rowToProject,
    persist,
    listProjects,
    listProjectSummaries,
    listProjectPage,
    listProjectHeaders,
    getProject,
    projectExists,
    getProjectsByIds,
    getProjectSummariesByIds,
    getProjectStatusesByIds,
    listProjectIds,
    listProjectNames,
    createProject,
    withLockedProject,
    updateProject,
    deleteProject,
    mergeProjectsFromSync,
    pruneTombstonedProjects,
  };
}
