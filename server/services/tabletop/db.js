/**
 * PostgreSQL leaf I/O for tabletop (board game) records: the full sanitized record in JSONB, name/updated_at mirrored.
 *
 * Storage: `db-primary` — machine-local, never federated (no sync cursor or
 * tombstone; hard deletes), because every component's art is a gallery image
 * on this machine and the record only holds its filename.
 */

import { query } from '../../lib/db.js';
import { createJsonbLeafDb } from '../../lib/jsonbLeafDb.js';
import {
  TABLETOP_COMPONENT_KINDS, TABLETOP_ITEM_STATUS, TABLETOP_LIMITS,
} from '../../lib/tabletop/tabletopTemplates.js';
import { projectTabletopSummaryRow, TABLETOP_ID_MAX_LEN } from './summary.js';

export const { readRaw, listRaw, writeRaw, deleteRaw } = createJsonbLeafDb({
  table: 'tabletop_games',
  orderBy: [['updated_at', 'DESC'], ['id', 'ASC']],
  mirrorColumns: {
    name: record => record.name,
  },
});

const BY_KIND_SQL = TABLETOP_COMPONENT_KINDS
  .map((kind) => `'${kind}', count(*) FILTER (WHERE kind = '${kind}')::int`)
  .join(', ');

// Check mirrored non-TOASTed id/name columns so COUNT(*) and LIMIT/OFFSET avoid reading JSONB blobs.
// Using `*`/`+` with an explicit char_length bound avoids PostgreSQL's Spencer regex `{0,200}` NFA explosion.
const VALID_GAME_WHERE = `char_length(id) <= ${TABLETOP_ID_MAX_LEN}
  AND id ~ '^tabletop-[A-Za-z0-9-]+$'
  AND btrim(name, E' \\t\\n\\r\\f\\v') <> ''`;

const buildSummarySelectSql = (paged) => `WITH page AS (
  SELECT id, name, updated_at, data
  FROM tabletop_games
  WHERE ${VALID_GAME_WHERE}
  ORDER BY updated_at DESC, name ASC, id ASC${paged ? '\n  LIMIT $6 OFFSET $7' : ''}
)
SELECT jsonb_build_object(
         'id', d.id,
         'name', d.name,
         'format', d.format,
         'pitch', d.pitch,
         'createdAt', d."createdAt",
         'updatedAt', d."updatedAt"
       ) AS header,
       comp.components,
       comp.approved,
       comp.with_art AS "withArt",
       comp.pieces,
       comp.by_kind AS "byKind",
       sec.sections,
       sec.sections_approved AS "sectionsApproved"
FROM page
CROSS JOIN LATERAL jsonb_to_record(
  CASE WHEN jsonb_typeof(page.data) = 'object' THEN page.data ELSE '{}'::jsonb END
) AS d(
  id jsonb,
  name jsonb,
  format jsonb,
  pitch jsonb,
  "createdAt" jsonb,
  "updatedAt" jsonb,
  components jsonb,
  rulebook jsonb
)
CROSS JOIN LATERAL (
  SELECT count(*)::int AS components,
         count(*) FILTER (WHERE is_approved)::int AS approved,
         count(*) FILTER (WHERE has_art)::int AS with_art,
         coalesce(sum(qty), 0)::int AS pieces,
         jsonb_build_object(${BY_KIND_SQL}) AS by_kind
  FROM (
    SELECT c->>'kind' AS kind,
           (jsonb_typeof(c->'status') = 'string' AND c->>'status' = $4) AS is_approved,
           (jsonb_typeof(c->'imageRefs') = 'array'
             AND jsonb_array_length(c->'imageRefs') > 0
             AND EXISTS (
               SELECT 1
               FROM jsonb_array_elements(c->'imageRefs') AS img
               WHERE jsonb_typeof(img) = 'string'
                 AND char_length(img #>> '{}') <= CASE WHEN lower(right(img #>> '{}', 5)) IN ('.jpeg', '.webp') THEN 206 ELSE 205 END
                 AND (img #>> '{}') ~* '^[A-Za-z0-9][A-Za-z0-9._-]*\\.(png|jpe?g|webp)$'
             )) AS has_art,
           CASE WHEN jsonb_typeof(c->'quantity') = 'number' THEN
             CASE
               WHEN (c->>'quantity')::numeric = trunc((c->>'quantity')::numeric)
                 AND (c->>'quantity')::numeric >= 1
                 AND (c->>'quantity')::numeric <= $3
               THEN ((c->>'quantity')::numeric)::int
               ELSE 1
             END
           ELSE 1
           END AS qty
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(d.components) = 'array' THEN d.components ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS elems(c, ord)
    WHERE jsonb_typeof(c) = 'object'
      AND jsonb_typeof(c->'id') = 'string'
      AND jsonb_typeof(c->'kind') = 'string'
      AND (c->>'kind') = ANY($1::text[])
      AND jsonb_typeof(c->'name') = 'string'
      AND btrim(c->>'name', E' \\t\\n\\r\\f\\v') <> ''
    ORDER BY ord
    LIMIT $2
  ) AS kept_components
) AS comp
CROSS JOIN LATERAL (
  SELECT count(*)::int AS sections,
         count(*) FILTER (WHERE is_approved)::int AS sections_approved
  FROM (
    SELECT (jsonb_typeof(s->'status') = 'string' AND s->>'status' = $4) AS is_approved
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(d.rulebook) = 'array' THEN d.rulebook ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS elems(s, ord)
    WHERE jsonb_typeof(s) = 'object'
      AND jsonb_typeof(s->'id') = 'string'
      AND jsonb_typeof(s->'title') = 'string'
      AND btrim(s->>'title', E' \\t\\n\\r\\f\\v') <> ''
    ORDER BY ord
    LIMIT $5
  ) AS kept_sections
) AS sec
ORDER BY page.updated_at DESC, page.name ASC, page.id ASC`;

const SUMMARY_SELECT_ALL_SQL = buildSummarySelectSql(false);
const SUMMARY_SELECT_PAGE_SQL = buildSummarySelectSql(true);
const SUMMARY_COUNT_SQL = `SELECT COUNT(*)::int AS total FROM tabletop_games WHERE ${VALID_GAME_WHERE}`;

const SUMMARY_BASE_PARAMS = [
  [...TABLETOP_COMPONENT_KINDS],
  TABLETOP_LIMITS.COMPONENTS_MAX,
  TABLETOP_LIMITS.COMPONENT_QUANTITY_MAX,
  TABLETOP_ITEM_STATUS.APPROVED,
  TABLETOP_LIMITS.SECTIONS_MAX,
];

async function readSummaries({ limit, offset } = {}) {
  const paged = limit !== undefined;
  const { rows } = await query(
    paged ? SUMMARY_SELECT_PAGE_SQL : SUMMARY_SELECT_ALL_SQL,
    paged ? [...SUMMARY_BASE_PARAMS, limit, offset] : SUMMARY_BASE_PARAMS,
  );
  return rows.map(projectTabletopSummaryRow).filter(Boolean);
}

/** Project summary cards directly in SQL so writerHistory, rules, and component/rulebook bodies stay in PostgreSQL. */
export const listSummaries = () => readSummaries();

/** One SQL-paginated summary page (`ORDER BY updated_at DESC, name ASC, id ASC`) plus the valid row total. */
export async function listSummaryPage({ limit, offset }) {
  const [items, count] = await Promise.all([
    readSummaries({ limit, offset }),
    query(SUMMARY_COUNT_SQL),
  ]);
  return { items, total: count.rows[0].total };
}
