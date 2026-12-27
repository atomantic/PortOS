/**
 * Music Video PostgreSQL project store.
 *
 * Storage: `db-primary` — federates through the `musicVideoProjects` sync
 * category, schema-gated so an older peer cannot drop newer fields (shot action
 * contracts, dependency provenance, narrative events, reactive sections), which
 * are versioned fields on this record with no separate store, seed or backfill.
 * Install-local pointers (`devArtifacts`, `composition.document`, `blender`) are
 * wire-local: `stripMusicVideoLocalRenderPins` strips them and
 * `mergeProjectRecord` restores them over a newer remote.
 */

import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../../lib/db.js';
import { toPgJson } from '../../../lib/pgJson.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { createProjectDbStore } from '../../projectDbStore.js';
import * as logic from './projectsLogic.js';
import { projectionFor } from './projectFieldProjections.js';
import { compareMusicVideoProjectsNewestFirst, LYRICS_SEARCH_MAX_CHARS, projectPickerHeader, toProjectSearchRow } from '../../../lib/musicVideo/musicVideoSummary.js';

const store = createProjectDbStore({
  table: 'music_video_projects',
  kind: 'musicVideoProject',
  continuityKind: 'music-video',
  idPrefix: 'mv',
  logEmoji: '🎞️',
  logLabel: 'Music Video',
  logic,
  // Keep the manual override's inputs available before the page is selected.
  pageHeaderFields: {
    libraryArchived: 'page_library_archived',
    completion: 'page_completion',
    renderHistoryId: 'page_render_history_key',
    rootProjectId: 'page_root_project_id',
    needsCompletionCheck: 'page_needs_completion_check',
  },
});

const { withLockedProject, rowToProject, listProjectHeaders } = store;

export const {
  persist, listProjects, listProjectPage, getProject, projectExists, getProjectsByIds, getProjectSummariesByIds, listProjectIds, listProjectNames,
} = store;

export const listProjectCardHeaders = ({ completion = false, archive = false } = {}) => listProjectHeaders({ extra: completion || archive, withRevision: true });

/** ⌘K projection: only the searchable text, read with JSONB paths so no project body leaves the database. */
export async function listProjectSearchRows() {
  const { rows } = await query(`
    SELECT id, name, data#>>'{concept,prompt}' AS "conceptPrompt", data#>>'{concept,style}' AS "conceptStyle",
           CASE WHEN jsonb_typeof(data->'concept') = 'string' THEN data->>'concept' END AS "legacyConcept",
           data->>'description' AS description,
           left((SELECT string_agg(btrim(cue->>'text'), E'\n') FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(data->'lyricCues') = 'array' THEN data->'lyricCues' ELSE '[]'::jsonb END) AS cue
                 WHERE jsonb_typeof(cue->'text') = 'string' AND btrim(cue->>'text') <> ''), $1) AS "lyricsText",
           page_updated_at AS "updatedAt"
      FROM music_video_projects WHERE deleted = FALSE ORDER BY created_at ASC`, [LYRICS_SEARCH_MAX_CHARS]);
  return rows.map(toProjectSearchRow);
}

/** A named summary projection of every live project (see projectFieldProjections.js); no project body leaves the database. */
export async function listProjectFields(name) {
  const { sql } = projectionFor(name);
  const { rows } = await query(`SELECT ${sql} AS row FROM music_video_projects WHERE deleted = FALSE ORDER BY created_at ASC`);
  return rows.map(({ row }) => row);
}

/**
 * `listProjectFields` for a caller that asks often. `held` is a Map the caller keeps: it has the rows of
 * the last read, and only a project saved since then is projected again.
 */
export async function refreshProjectFields(name, held) {
  const { sql } = projectionFor(name);
  const { rows: live } = await query('SELECT id, xmin::text AS revision FROM music_video_projects WHERE deleted = FALSE ORDER BY created_at ASC');
  const stale = live.filter(({ id, revision }) => held.get(id)?.revision !== revision).map(({ id }) => id);
  if (stale.length) {
    const { rows } = await query(`SELECT id, xmin::text AS revision, ${sql} AS row FROM music_video_projects WHERE id = ANY($1)`, [stale]);
    for (const { id, ...entry } of rows) held.set(id, entry);
  }
  const ids = new Set(live.map(({ id }) => id));
  for (const id of [...held.keys()]) if (!ids.has(id)) held.delete(id);
  return live.flatMap(({ id }) => held.get(id)?.row ?? []);
}

export async function listProjectPickerPage({ limit, offset }) {
  const { rows } = await query(`
    SELECT id, name, page_status AS status, page_created_at AS "createdAt", page_updated_at AS "updatedAt",
           page_version AS version, page_root_project_id AS "rootProjectId", page_parent_project_id AS "parentProjectId",
           page_track_id AS "trackId", page_uploaded_audio_filename AS "uploadedAudioFilename"
    FROM music_video_projects WHERE deleted = FALSE ORDER BY created_at ASC`);
  rows.sort(compareMusicVideoProjectsNewestFirst);
  return { items: rows.slice(offset, offset + limit).map(projectPickerHeader), total: rows.length, limit, offset };
}

/** Only the version labels: do not hydrate the JSONB scenes or presentation state. */
export async function listProjectVersionPage(rootId, { limit, offset }) {
  const { rows: [page] } = await query(`
    WITH family AS (
      SELECT id, data->>'name' AS name, COALESCE(data->'version', '1'::jsonb) AS version, created_at
      FROM music_video_projects
      WHERE deleted = FALSE AND COALESCE(NULLIF(data->>'rootProjectId', ''), id) = $1
    ), version_page AS (
      SELECT * FROM family ORDER BY created_at DESC, id LIMIT $2 OFFSET $3
    )
    SELECT (SELECT COUNT(*)::int FROM family) AS total,
           COALESCE((SELECT json_agg(json_build_object('id', id, 'name', name, 'version', version, 'rootProjectId', $1::text)
             ORDER BY created_at DESC, id) FROM version_page), '[]'::json) AS items
  `, [rootId, limit, offset]);
  return { ...page, limit, offset };
}

export async function listMidiSourceRows() {
  // Keep the listProjects order: the first candidate wins a timestamp tie
  // and fixes the track's position even if a later candidate replaces it.
  const { rows } = await query(`
    SELECT id, data->'id' AS "projectId", (data->'name')::text AS name,
           data->'trackId' AS "trackId", data#>'{midiTranscription,filename}' AS filename,
           (data#>'{midiTranscription,model}')::text AS model,
           (data#>'{midiTranscription,createdAt}')::text AS "createdAt"
      FROM music_video_projects
      WHERE deleted = FALSE
        AND data->'trackId' IS NOT NULL
        AND data#>'{midiTranscription,filename}' IS NOT NULL
      ORDER BY created_at ASC`);
  // JSON text preserves explicit JSON null separately from an absent key (SQL NULL).
  const optionalJson = value => value === null ? undefined : JSON.parse(value);
  return rows.map(({ id, projectId, name, trackId, filename, model, createdAt }) => ({
    id: projectId || id, name: optionalJson(name), trackId,
    midiTranscription: { filename, model: optionalJson(model), createdAt: optionalJson(createdAt) },
  }));
}

// Project links live in concept.subjects, including aliases kept by older records.
// Read IDs first so an unrelated catalog write never pulls any project bodies.
export async function listCompletionCandidateIds(ingredientIds) {
  const { rows } = await query(
    `WITH members AS MATERIALIZED (
       SELECT id FROM unnest($1::text[]) AS input(id)
       UNION SELECT unnest(catalog_identity_member_ids(id)) FROM unnest($1::text[]) AS input(id)
     )
     SELECT id FROM music_video_projects p
      WHERE deleted = false AND data->>'status' = 'complete'
        AND ((NULLIF(data->>'renderHistoryId', '') IS NOT NULL AND jsonb_typeof(data->'renderDependencies') = 'object')
          OR data#>>'{composition,mode}' = 'blender')
        AND ($1 IS NULL OR (
          data#>>'{castAndSets,source}' = 'catalog'
          AND data#>'{renderDependencies,references}' @> '[{"role":"clipReferences"}]'::jsonb
          AND EXISTS (SELECT 1 FROM members WHERE p.data#>'{concept,subjects}' @>
            jsonb_build_array(jsonb_build_object('ingredientId', members.id)))
        ))`,
    [ingredientIds ?? null],
  );
  return rows.map(({ id }) => id);
}

async function cloneProjectUnqueued(id, options = {}) {
  return withTransaction(async (client) => {
    const selected = await client.query(
      `SELECT id, data FROM music_video_projects WHERE id = $1 FOR SHARE`,
      [id],
    );
    const source = rowToProject(selected.rows[0]);
    if (!source || source.deleted) {
      throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    }
    const clone = logic.cloneProjectRecord(source, {
      ...options,
      // The service names the id when it already placed files under it (a Blender film's scripts).
      id: options.id || `mv-${randomUUID()}`,
      now: new Date().toISOString(),
    });
    await persist(client.query.bind(client), clone);
    return clone;
  });
}

async function setProjectAnalysisUnqueued(id, analysis, sourceProject) {
  const { project } = await withLockedProject(id, (current) => ({ project: logic.setAudioAnalysis(current, analysis, sourceProject) }));
  return project;
}

// Generic pure-transform mutation under the row lock (#8980 treatment ops):
// `transform(project)` returns `{ project, ...result }`; resolves to that
// outcome with `project` replaced by the persisted record.
async function mutateProjectRecordUnqueued(id, transform) {
  const { project, result } = await withLockedProject(id, async (current, client) => {
    const outcome = await transform(current, { client });
    return { project: outcome.project, result: outcome, skipPersist: outcome.skipPersist === true };
  });
  return { ...result, project };
}

// One same-install admission precedes row locks, including inserts and sync.
// Pool deletion reserves each unused key under the same write admission.
// Row locks still protect the persisted read/modify/write transaction.
const queueWrite = createFileWriteQueue();
const serialized = (fn) => (...args) => queueWrite(() => fn(...args));
export const createProject = serialized(store.createProject);
export const updateProject = serialized(store.updateProject);
export const deleteProject = serialized(store.deleteProject);
export const mergeProjectsFromSync = serialized(store.mergeProjectsFromSync);
export const pruneTombstonedProjects = serialized(store.pruneTombstonedProjects);
export const cloneProject = serialized(cloneProjectUnqueued);
export const setProjectAnalysis = serialized(setProjectAnalysisUnqueued);
export const mutateProjectRecord = serialized(mutateProjectRecordUnqueued);

export function withProjectMutation(work) {
  return queueWrite(() => work({ mutateProjectRecord: mutateProjectRecordUnqueued }));
}

/** Insert a validated native-bundle project inside the caller's transaction. */
export async function createImportedMusicVideoRecord(client, id, project, stored, timestamp) {
  return client.query(`INSERT INTO music_video_projects (id, status, data, created_at, updated_at, deleted, deleted_at)
    VALUES ($1, $2, $3::jsonb, $4, $5, false, NULL) ON CONFLICT (id) DO NOTHING RETURNING id`,
  [id, logic.mirrorStatus(project.status), toPgJson(stored), logic.mirrorTimestamp(project.createdAt, timestamp), logic.mirrorTimestamp(project.updatedAt, timestamp)]);
}
