/** Track catalog records in the PostgreSQL backend. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { query } from '../../lib/db.js';
import { MUSIC_CODE_MAX } from '../../lib/musicCodeLimits.js';
import { toPgJson } from '../../lib/pgJson.js';
import { filterCodeSongs } from './codeSongs.js';
import {
  AUDIO_FILENAME_MAX,
  applyTrackPatch,
  buildTrackRecord,
  codeSongRow,
  dawTrackSummary,
  mergeTrackRecord,
  RENDER_ID_MAX,
  RENDERS_MAX,
  ratedTakeRow,
  sanitizeTrack,
  summarizeTrack,
  TRACK_SEARCH_LYRICS_MAX,
  trackLibraryNameRow,
} from './logic.js';

/**
 * Insert an imported project's track under its installation-scoped id, without replacing an existing
 * one. False when the id already holds anything but the same live audio.
 */
export async function insertBundleTrack(client, { id, title, audioFilename }, timestamp) {
  const record = buildTrackRecord({ title, audioFilename }, { id, now: timestamp });
  const inserted = await client.query(`INSERT INTO tracks (id, title, data, created_at, updated_at, deleted, deleted_at)
    VALUES ($1, $2, $3::jsonb, $4, $4, FALSE, NULL) ON CONFLICT (id) DO NOTHING RETURNING id`, [id, record.title, toPgJson(record), timestamp]);
  if (inserted.rowCount === 1) return { created: true, ok: true };
  const existing = (await client.query('SELECT data, deleted FROM tracks WHERE id = $1', [id])).rows[0];
  return { created: false, ok: !!existing && !existing.deleted && existing.data?.audioFilename === audioFilename };
}

export const {
  list: listTracks,
  listIds: listTrackIds,
  get: getTrack,
  create: createTrack,
  update: updateTrack,
  remove: deleteTrack,
  mergeFromSync: mergeTracksFromSync,
  pruneTombstoned: pruneTombstonedTracks,
} = createLwwRecordDbBackend({
  kind: 'track',
  clearOnLocalWrite: ['bundledByPeerId'],
  table: 'tracks',
  idPrefix: 'track-',
  labelColumn: 'title',
  orderBy: 'created_at',
  emoji: '🎵',
  build: buildTrackRecord,
  applyPatch: applyTrackPatch,
  merge: mergeTrackRecord,
  sanitize: sanitizeTrack,
  acceptsTransactionClient: true,
  // Backfill additive fields such as renders when reading legacy rows.
  sanitizeOnRead: true,
  // Lock tracks during membership reconciliation. Album lists remain unlocked.
  lockListInTransaction: true,
});

/**
 * Picker projection: only small display fields and an unambiguous active take's
 * provenance, never lyrics, prompts, or the take history. Reuse the capped
 * render selection used in the DAW projection to agree on retained takes.
 */
export async function listTrackSummaries() {
  const { rows } = await query(
    `SELECT t.id, t.title, d.artist, d.engine, d."durationSec", d."audioFilename",
            COALESCE(d."createdAt", to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt",
            COALESCE(NULLIF(d."updatedAt", ''), to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "updatedAt",
            take."activeTake"
       FROM tracks t
       CROSS JOIN LATERAL jsonb_to_record(t.data) AS d(artist text, engine text, "durationSec" jsonb,
         "audioFilename" text, "createdAt" text, "updatedAt" text, renders jsonb)
       LEFT JOIN LATERAL (
         WITH capped AS MATERIALIZED (${CAPPED_RENDERS_SQL})
         SELECT CASE WHEN COUNT(*) = 1 THEN jsonb_agg(jsonb_build_object(
           'audioFilename', audio_filename, 'createdAt', elem->'createdAt', 'title', elem->'title',
           'source', elem->'source', 'sunoSongId', elem->'sunoSongId')) -> 0 END AS "activeTake"
           FROM capped WHERE audio_filename = LEFT(regexp_replace(COALESCE(d."audioFilename", ''), '^\\s+|\\s+$', '', 'g'), ${AUDIO_FILENAME_MAX})
       ) take ON TRUE
      WHERE t.deleted = FALSE ORDER BY t.created_at ASC`,
  );
  return rows.map(summarizeTrack).filter(Boolean);
}

/** ⌘K projection: the summary fields plus the first lyric characters, never the take history. */
export async function listTrackSearchRows() {
  const { rows } = await query(
    `SELECT id, title,
            data->>'artist' AS artist,
            LEFT(data->>'lyrics', $1) AS lyrics,
            COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt"
       FROM tracks WHERE deleted = FALSE ORDER BY created_at ASC`,
    [TRACK_SEARCH_LYRICS_MAX],
  );
  return rows.map(row => ({ ...row, artist: row.artist ?? '', lyrics: row.lyrics ?? '' }));
}

const GUARDED_RENDERS_SQL = `CASE WHEN jsonb_typeof(d.renders) = 'array' THEN d.renders ELSE '[]'::jsonb END`;
const RENDER_CREATED_AT_SQL = `CASE WHEN jsonb_typeof(elem->'createdAt') = 'string' THEN elem->>'createdAt' ELSE '' END`;
const CAPPED_RENDER_CREATED_AT_SQL = `CASE WHEN jsonb_typeof(capped.elem->'createdAt') = 'string' THEN capped.elem->>'createdAt' ELSE '' END`;

// Mirrors sanitizeTrack()'s render pipeline in SQL: drop non-objects and unsafe
// audio filenames (matching trackAudioFilename), normalize render IDs (matching
// sanitizeRender), deduplicate first-wins by render ID (matching dedupRenders),
// and keep the last RENDERS_MAX valid takes (matching .slice(-RENDERS_MAX)).
const CAPPED_RENDERS_SQL = `SELECT elem, ord, render_id, audio_filename
  FROM (
    SELECT elem,
           ord,
           render_id,
           audio_filename,
           ROW_NUMBER() OVER (PARTITION BY render_id ORDER BY ord ASC) AS dup_rank
      FROM (
        SELECT r.elem,
               r.ord,
               sanitized.audio_filename,
               CASE
                 WHEN jsonb_typeof(r.elem->'id') = 'string'
                  AND (r.elem->>'id') ~ '^[A-Za-z0-9_-]{1,${RENDER_ID_MAX}}$'
                   THEN r.elem->>'id'
                 ELSE LEFT('r-' || LEFT(regexp_replace(sanitized.audio_filename, '[^A-Za-z0-9_-]', '-', 'g'), 72), ${RENDER_ID_MAX})
               END AS render_id
          FROM jsonb_array_elements(${GUARDED_RENDERS_SQL}) WITH ORDINALITY AS r(elem, ord)
         CROSS JOIN LATERAL (
           SELECT CASE
                    WHEN jsonb_typeof(r.elem->'audioFilename') = 'string'
                      THEN LEFT(regexp_replace(r.elem->>'audioFilename', '^\\s+|\\s+$', '', 'g'), ${AUDIO_FILENAME_MAX})
                    ELSE ''
                  END AS audio_filename
         ) AS sanitized
         WHERE jsonb_typeof(r.elem) = 'object'
           AND sanitized.audio_filename <> ''
           AND position('/' in sanitized.audio_filename) = 0
           AND position(E'\\\\' in sanitized.audio_filename) = 0
           AND position('..' in sanitized.audio_filename) = 0
      ) AS valid_renders
  ) AS ranked_renders
 WHERE dup_rank = 1
 ORDER BY ord DESC
 LIMIT ${RENDERS_MAX}`;

const CODE_TAKE_CANDIDATES_FROM_CAPPED_SQL = `SELECT elem,
       ord,
       render_id,
       audio_filename,
       (${RENDER_CREATED_AT_SQL}) COLLATE "C" AS saved_at
  FROM capped
 WHERE jsonb_typeof(elem->'codeProvenance') = 'object'
   AND jsonb_typeof(elem->'codeProvenance'->'source') = 'string'
   AND jsonb_typeof(elem->'codeProvenance'->'language') = 'string'
   AND (elem->'codeProvenance'->>'language') ~ '^[a-z0-9]{1,20}$'
 ORDER BY saved_at DESC, ord DESC
 OFFSET 0`;

/**
 * DAW project-browser projection read in SQL: selects the eight summary fields,
 * sanitized/deduplicated/capped `renderCount` (with legacy single-pointer fallback),
 * and the newest valid code take language without returning `renders` or
 * `codeProvenance.source`. Unpacks `t.data` once via `jsonb_to_record`.
 */
export async function listDawTrackSummaries() {
  const { rows } = await query(
    `SELECT t.id,
            t.title,
            d.artist,
            d.engine,
            d."durationSec",
            d."audioFilename",
            COALESCE(d."createdAt", to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt",
            COALESCE(d."updatedAt", to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "updatedAt",
            CASE
              WHEN COALESCE(take.valid_render_count, 0) > 0
                THEN take.valid_render_count
              WHEN LEFT(regexp_replace(COALESCE(d."audioFilename", ''), '^\\s+|\\s+$', '', 'g'), ${AUDIO_FILENAME_MAX}) <> ''
                THEN 1
              ELSE 0
            END AS "renderCount",
            take.language AS "codeLanguage"
       FROM tracks t
       CROSS JOIN LATERAL jsonb_to_record(t.data) AS d(
         artist text,
         engine text,
         "durationSec" jsonb,
         "audioFilename" text,
         "createdAt" text,
         "updatedAt" text,
         renders jsonb
       )
       LEFT JOIN LATERAL (
         WITH capped AS MATERIALIZED (${CAPPED_RENDERS_SQL})
         SELECT COUNT(*)::int AS valid_render_count,
                (
                  SELECT ordered.elem->'codeProvenance'->>'language'
                    FROM (${CODE_TAKE_CANDIDATES_FROM_CAPPED_SQL}) AS ordered
                   WHERE ordered.elem->'codeProvenance'->>'source' ~ '\\S'
                     AND char_length(ordered.elem->'codeProvenance'->>'source') <= $1
                   LIMIT 1
                ) AS language
           FROM capped
       ) AS take ON TRUE
      WHERE t.deleted = FALSE
      ORDER BY t.created_at ASC`,
    [MUSIC_CODE_MAX],
  );
  return rows.map(dawTrackSummary).filter(Boolean);
}

/**
 * Code-song picker projection read in SQL: identifies each live track's newest
 * valid code take in PostgreSQL and returns only the 7 scalar fields without
 * transferring `codeProvenance.source` or other takes.
 */
export async function listCodeSongRows({ q = '', language = '' } = {}) {
  const langFilter = typeof language === 'string' ? language : '';
  const { rows } = await query(
    `SELECT t.id AS "trackId",
            take."renderId",
            t.title AS title,
            take.language,
            take."tempoBpm",
            take."durationSec",
            take."settingsDurationSec",
            take.engine,
            take."audioFilename",
            take."savedAt"
       FROM tracks t
       CROSS JOIN LATERAL jsonb_to_record(t.data) AS d(renders jsonb)
       JOIN LATERAL (
         WITH capped AS (${CAPPED_RENDERS_SQL})
         SELECT ordered.render_id AS "renderId",
                ordered.elem->'codeProvenance'->>'language' AS language,
                CASE WHEN jsonb_typeof(ordered.elem->'codeProvenance'->'settings') = 'object'
                     THEN ordered.elem->'codeProvenance'->'settings'->'tempoBpm' ELSE NULL END AS "tempoBpm",
                ordered.elem->'durationSec' AS "durationSec",
                CASE WHEN jsonb_typeof(ordered.elem->'codeProvenance'->'settings') = 'object'
                     THEN ordered.elem->'codeProvenance'->'settings'->'durationSec' ELSE NULL END AS "settingsDurationSec",
                ordered.elem->>'engine' AS engine,
                ordered.audio_filename AS "audioFilename",
                ordered.saved_at AS "savedAt"
           FROM (${CODE_TAKE_CANDIDATES_FROM_CAPPED_SQL}) AS ordered
          WHERE ordered.elem->'codeProvenance'->>'source' ~ '\\S'
            AND char_length(ordered.elem->'codeProvenance'->>'source') <= $1
          LIMIT 1
       ) AS take ON TRUE
      WHERE t.deleted = FALSE
        AND ($2::text = '' OR take.language = $2)
      ORDER BY take."savedAt" COLLATE "C" DESC, t.created_at ASC`,
    [MUSIC_CODE_MAX, langFilter],
  );
  return filterCodeSongs(rows.map(codeSongRow).filter(Boolean), { q, language: langFilter });
}

/**
 * Shared music-library naming projection read in SQL: pulls only track-level
 * `audioFilename`/`title`/`artist`/`durationSec` plus render-level
 * `audioFilename`/`title`/`durationSec`, leaving source code, lyrics, and prompts in PostgreSQL.
 */
export async function listTrackLibraryNames() {
  const { rows } = await query(
    `SELECT t.title,
            d.artist,
            d.engine,
            d."durationSec",
            d."audioFilename",
            COALESCE(
              (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'audioFilename', capped.audio_filename,
                    'title', capped.elem->>'title',
                    'durationSec', capped.elem->'durationSec',
                    'engine', capped.elem->>'engine'
                  )
                  ORDER BY capped.ord ASC
                )
                  FROM (${CAPPED_RENDERS_SQL}) AS capped
              ),
              '[]'::jsonb
            ) AS renders
       FROM tracks t
       CROSS JOIN LATERAL jsonb_to_record(t.data) AS d(
         artist text,
         engine text,
         "durationSec" jsonb,
         "audioFilename" text,
         renders jsonb
       )
      WHERE t.deleted = FALSE
      ORDER BY t.created_at ASC`,
  );
  return rows.map(trackLibraryNameRow).filter(Boolean);
}

/**
 * Rated-takes projection read in SQL: filters live tracks and rated renders in
 * PostgreSQL (supporting optional `rating`) and projects only the 14 fields
 * returned by `listRatedTakes()`.
 */
export async function listRatedTakeRows({ rating } = {}) {
  const ratingFilter = typeof rating === 'string' ? rating : '';
  const { rows } = await query(
    `SELECT t.id AS "trackId",
            capped.render_id AS "renderId",
            t.title AS "trackTitle",
            d.artist,
            capped.elem->>'title' AS title,
            capped.elem->>'rating' AS rating,
            capped.elem->>'note' AS note,
            COALESCE(
              NULLIF(regexp_replace(COALESCE(capped.elem->>'authoredPrompt', ''), '^\\s+|\\s+$', '', 'g'), ''),
              NULLIF(regexp_replace(COALESCE(capped.elem->>'prompt', ''), '^\\s+|\\s+$', '', 'g'), ''),
              ''
            ) AS style,
            capped.elem->>'lyrics' AS lyrics,
            capped.elem->>'source' AS source,
            capped.elem->>'engine' AS engine,
            capped.elem->'durationSec' AS "durationSec",
            capped.audio_filename AS "audioFilename",
            ${CAPPED_RENDER_CREATED_AT_SQL} AS "createdAt"
       FROM tracks t
       CROSS JOIN LATERAL jsonb_to_record(t.data) AS d(artist text, renders jsonb)
       CROSS JOIN LATERAL (${CAPPED_RENDERS_SQL}) AS capped
      WHERE t.deleted = FALSE
        AND jsonb_typeof(capped.elem->'rating') = 'string'
        AND capped.elem->>'rating' IN ('up', 'down')
        AND ($1::text = '' OR capped.elem->>'rating' = $1)
      ORDER BY (${CAPPED_RENDER_CREATED_AT_SQL}) COLLATE "C" DESC, t.created_at ASC, capped.ord ASC`,
    [ratingFilter],
  );
  return rows.map(ratedTakeRow).filter(Boolean);
}
