/**
 * Pipeline issues — PostgreSQL leaf I/O (#1015).
 *
 * One row per issue in `pipeline_issues`: the full sanitized record in `data`
 * JSONB, including the entire 8-stage `stages` map (text/visual/audio,
 * runHistory, canonExtraction, covers) and the stage `lastRunId` string
 * pointers into data/runs/<runId>/ (NOT migrating — file-backed transcripts).
 * series_id / season_id / number / status / ephemeral / updated_at / deleted /
 * deleted_at are mirrored into columns for the renumber pass (the hot
 * `idx_issues_series (series_id, number)` query), review dashboards, the
 * snapshot ephemeral-filter, and LWW staleness.
 *
 * PURE leaf I/O — the store facade owns serialization + sanitize; reads return
 * full `data` verbatim by default, or explicit lean/summary projections.
 */

import { query } from '../../../lib/db.js';
import { JS_WHITESPACE_TRIM_SQL } from '../../../lib/db/schema/pipeline.js';
import { createJsonbLeafDb } from '../../../lib/jsonbLeafDb.js';
import { PIPELINE_STAGE_IDS, TEXT_STAGE_IDS } from '../../../lib/pipeline/pipelineStages.js';
import {
  ISSUE_STATUSES,
  ISSUE_TITLE_MAX,
  ISSUE_SERIES_ID_MAX,
} from '../../../lib/pipeline/pipelineIssueConfig.js';

const leaf = createJsonbLeafDb({
  table: 'pipeline_issues',
  softDelete: {},
  mirrorColumns: {
    series_id: record => typeof record?.seriesId === 'string' ? record.seriesId : '',
    season_id: record => typeof record?.seasonId === 'string' && record.seasonId ? record.seasonId : null,
    number: record => Number.isFinite(record?.number) ? Math.floor(record.number) : null,
    status: record => typeof record?.status === 'string' && record.status ? record.status.slice(0, 32) : null,
    ephemeral: record => record?.ephemeral === true,
  },
});

export const { readRaw, listIds, listTombstoneIdsBefore, writeRaw, deleteRaw } = leaf;

// Only trusted, closed stage IDs form SQL paths. PostgreSQL removes history
// before serializing JSONB for Node; every other field remains lossless.
// A malformed stage is left for the sanitizer, never traversed as a JSON array.
const LEAN_DATA = PIPELINE_STAGE_IDS.reduce(
  (sql, stageId) => `${sql} #- CASE
    WHEN jsonb_typeof(data->'stages'->'${stageId}') = 'object'
    THEN '{stages,${stageId},runHistory}'::text[] ELSE '{}'::text[] END`, 'data',
);

/** Global id conflict check for imports. A missing row has no deletion status. */
export async function getDeletionStatus(id) {
  const { rows } = await query('SELECT deleted FROM pipeline_issues WHERE id = $1', [id]);
  return rows[0]?.deleted ?? null;
}

// Include tombstones: a winning remote revision may resurrect one in another series.
export async function listSeriesIdsForIssues(ids) {
  const { rows } = await query('SELECT DISTINCT series_id FROM pipeline_issues WHERE id = ANY($1::text[])', [ids]);
  return rows.map((row) => row.series_id);
}

export async function listLiveIssueSeriesIds() {
  const { rows } = await query('SELECT DISTINCT series_id FROM pipeline_issues WHERE deleted = FALSE');
  return rows.map((r) => r.series_id);
}

const OLD_TOMBSTONE = 'deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1';

// Check the mirrored columns again in the delete itself so resurrection or a
// newer tombstone between the candidate scan and the queued prune wins.
export async function deleteTombstonesBefore(ids, beforeMs) {
  const { rows } = await query(
    `DELETE FROM pipeline_issues WHERE ${OLD_TOMBSTONE} AND id = ANY($2::text[]) RETURNING id`,
    [new Date(beforeMs), ids],
  );
  return rows.map((r) => r.id);
}

/** Every record's raw `data` JSONB in one query (live/ephemeral/tombstones). */
export async function listRaw({ withHistory = true } = {}) {
  if (withHistory) return leaf.listRaw();
  const { rows } = await query(`SELECT ${LEAN_DATA} AS data FROM pipeline_issues`);
  return rows.map((r) => r.data);
}

/**
 * Raw `data` JSONB for one series only — can use the unfiltered
 * `idx_issues_series_all (series_id, number)` index.
 * Returns live/ephemeral/tombstones (the service applies the `deleted` filter),
 * matching `listRaw`'s contract but scoped.
 */
export async function listRawBySeries(seriesId, { withHistory = true } = {}) {
  const { rows } = await query(`SELECT ${withHistory ? 'data' : LEAN_DATA} AS data FROM pipeline_issues WHERE series_id = $1`, [seriesId]);
  return rows.map((r) => r.data);
}

/**
 * Raw `data` JSONB for several series in one indexed query. Callers that need
 * an uncapped cross-series scan use this instead of loading the whole table or
 * issuing one query per series.
 */
export async function listRawBySeriesIds(seriesIds, { withHistory = true } = {}) {
  if (seriesIds.length === 0) return [];
  const { rows } = await query(
    `SELECT ${withHistory ? 'data' : LEAN_DATA} AS data FROM pipeline_issues WHERE series_id = ANY($1::text[])`,
    [seriesIds],
  );
  return rows.map((r) => r.data);
}

// Guard every JSONB traversal with jsonb_typeof so malformed legacy `stages`
// containers (null, array, primitive) never throw and match LEAN_DATA tolerance.
const HAS_TEXT_CONTENT_SQL = `COALESCE(
  jsonb_typeof(data->'stages') = 'object' AND (
    ${TEXT_STAGE_IDS.map((stageId) => `(
      jsonb_typeof(data->'stages'->'${stageId}') = 'object' AND (
        (jsonb_typeof(data->'stages'->'${stageId}'->'input') = 'string' AND (data->'stages'->'${stageId}'->>'input') ~ '\\S')
        OR (jsonb_typeof(data->'stages'->'${stageId}'->'output') = 'string' AND (data->'stages'->'${stageId}'->>'output') ~ '\\S')
      )
    )`).join(' OR ')}
  ),
  FALSE
)`;

const SUMMARY_COVER_SQL = `CASE
  WHEN jsonb_typeof(data->'stages') = 'object'
   AND jsonb_typeof(data->'stages'->'comicPages') = 'object'
   AND jsonb_typeof(data->'stages'->'comicPages'->'cover') = 'object'
  THEN data->'stages'->'comicPages'->'cover'
  ELSE NULL
END`;

/**
 * Compact per-series issue summary rows (metadata + cover + hasTextContent,
 * no stage bodies). Filters `deleted = FALSE` via `idx_issues_series`.
 */
export async function listSummariesBySeries(seriesId) {
  const { rows } = await query(
    `SELECT id,
            series_id AS "seriesId",
            number,
            data->>'title' AS title,
            status,
            season_id AS "seasonId",
            data->'arcPosition' AS "arcPosition",
            data->>'arcRole' AS "arcRole",
            data->>'createdAt' AS "createdAt",
            data->>'updatedAt' AS "updatedAt",
            ephemeral,
            ${SUMMARY_COVER_SQL} AS cover,
            ${HAS_TEXT_CONTENT_SQL} AS "hasTextContent"
       FROM pipeline_issues
      WHERE series_id = $1 AND deleted = FALSE`,
    [seriesId],
  );
  return rows;
}

const VALID_STATUS_LITERALS = ISSUE_STATUSES.map((s) => `'${s}'`).join(', ');

// Matches `idx_issues_live_updated` partial index predicate and `sanitizeIssue`
// scalar validity rules so invalid legacy rows are excluded BEFORE count/limit.
const VALID_LIVE_ISSUE_SQL = `i.deleted = FALSE
  AND jsonb_typeof(i.data) = 'object'
  AND (i.data->'deleted') IS DISTINCT FROM 'true'::jsonb
  AND jsonb_typeof(i.data->'id') = 'string'
  AND i.data->>'id' <> ''
  AND jsonb_typeof(i.data->'seriesId') = 'string'
  AND btrim(i.data->>'seriesId', ${JS_WHITESPACE_TRIM_SQL}) <> ''
  AND jsonb_typeof(i.data->'title') = 'string'
  AND btrim(i.data->>'title', ${JS_WHITESPACE_TRIM_SQL}) <> ''`;

// Matches `sanitizeIssue`'s status normalization: missing/unknown/non-string
// statuses collapse to `'draft'` before status filtering and counting.
const NORMALIZED_STATUS_SQL = `CASE
  WHEN jsonb_typeof(i.data->'status') = 'string'
   AND i.data->>'status' IN (${VALID_STATUS_LITERALS})
  THEN i.data->>'status'
  ELSE 'draft'
END`;

/**
 * Bounded head of the most recently updated live issues, projected in a single
 * CTE SQL statement so `items` and `total` always observe the same MVCC
 * snapshot (including empty heads and `limit = 0`), while never transferring
 * stage bodies or tombstones.
 *
 * Uses `idx_issues_live_updated (updated_at DESC, id DESC) WHERE ...` and
 * applies `sanitizeIssue`-equivalent scalar validity, status normalization,
 * number normalization, and `updatedAt -> createdAt -> updated_at` fallback
 * BEFORE counting and limiting.
 *
 * Ordering semantics (intentional): sorts chronologically by the typed
 * `updated_at` (`TIMESTAMPTZ`) mirror column (derived on write from
 * `updatedAt` with `createdAt` fallback via `mirrorTimestamp`), with `id DESC`
 * tie-break. Unlike legacy lexical string sorting, timezone offsets and
 * noncanonical ISO formats therefore order by actual instant while preserving
 * the stored `updatedAt` string in the projected output.
 */
export async function listRecentSummaries({ limit = 10, statuses = null } = {}) {
  if (Array.isArray(statuses) && statuses.length === 0) return { items: [], total: 0 };
  const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 10));
  const hasStatuses = Array.isArray(statuses);
  const statusFilter = hasStatuses ? ` AND (${NORMALIZED_STATUS_SQL}) = ANY($1::text[])` : '';
  const whereSql = `${VALID_LIVE_ISSUE_SQL}${statusFilter}`;
  const limitParam = hasStatuses ? '$2' : '$1';
  const sql = `WITH head AS (
      SELECT i.data->>'id' AS id,
             left(btrim(i.data->>'seriesId', ${JS_WHITESPACE_TRIM_SQL}), ${ISSUE_SERIES_ID_MAX}) AS "seriesId",
             CASE
               WHEN jsonb_typeof(i.data->'number') = 'number'
               THEN GREATEST(0, floor((i.data->>'number')::double precision))
               ELSE 0
             END AS number,
             left(btrim(i.data->>'title', ${JS_WHITESPACE_TRIM_SQL}), ${ISSUE_TITLE_MAX}) AS title,
             ${NORMALIZED_STATUS_SQL} AS status,
             COALESCE(
               CASE WHEN jsonb_typeof(i.data->'updatedAt') = 'string' THEN i.data->>'updatedAt' END,
               CASE WHEN jsonb_typeof(i.data->'createdAt') = 'string' THEN i.data->>'createdAt' END,
               to_char(i.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             ) AS "updatedAt",
             i.updated_at AS _sort_updated_at,
             i.id AS _sort_id
        FROM pipeline_issues AS i
       WHERE ${whereSql}
       ORDER BY i.updated_at DESC, i.id DESC
       LIMIT ${limitParam}
    ),
    counted AS (
      SELECT COUNT(*)::int AS total
        FROM pipeline_issues AS i
       WHERE ${whereSql}
    )
    SELECT c.total,
           h.id,
           h."seriesId",
           s.name AS "seriesName",
           h.number,
           h.title,
           h.status,
           h."updatedAt"
      FROM counted AS c
      LEFT JOIN head AS h ON TRUE
      LEFT JOIN pipeline_series AS s ON s.id = h."seriesId" AND s.deleted = FALSE
     ORDER BY h._sort_updated_at DESC, h._sort_id DESC`;
  const params = hasStatuses ? [statuses, safeLimit] : [safeLimit];
  const { rows } = await query(sql, params);
  const total = Number(rows[0]?.total ?? 0);
  const items = rows
    .filter((row) => row.id != null)
    .map(({ total: _total, ...item }) => item);
  return { items, total };
}
