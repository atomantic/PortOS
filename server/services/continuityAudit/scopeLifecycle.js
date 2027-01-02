/** Serialize PostgreSQL continuity writes with parent deletion and remove a deleted scope's local rows. */

import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';

const SCOPE_TABLES = new Map([
  ['creative-director', 'creative_director_projects'],
  ['music-video', 'music_video_projects'],
  ['film', 'writers_room_works'],
  ['universe', 'universes'],
]);

export const staleFilmDraft = () => new ServerError(
  'This film draft is no longer the active version. Reload the film to bind continuity to its current draft.',
  { status: 409, code: 'CONTINUITY_DRAFT_STALE' },
);

// `draftId` (Film only) must still be the work's active version when the write lands: the
// shared row lock makes a concurrent version switch wait for this write, or this write see it.
export async function withLiveContinuityScope({ kind, id, draftId }, write) {
  if (isFileBackend()) return write(query);
  return withTransaction(async (client) => {
    const table = SCOPE_TABLES.get(kind);
    const draft = kind === 'film' ? ', active_draft_version_id' : '';
    const { rows } = await client.query(`SELECT id${draft} FROM ${table} WHERE id = $1 AND deleted = FALSE FOR SHARE`, [id]);
    if (!rows.length) throw new ServerError('Continuity scope not found', { status: 404, code: 'NOT_FOUND' });
    if (draftId !== undefined && rows[0].active_draft_version_id !== draftId) throw staleFilmDraft();
    return write(client.query.bind(client));
  });
}

export async function deleteContinuityScope({ kind, id }, execute) {
  // Film bindings of every draft version share the work's project_id.
  await execute('DELETE FROM shot_continuity_bindings WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  await execute('DELETE FROM continuity_shot_settings WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  await execute('DELETE FROM continuity_reports WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  // The entity FK also cascades bindings from other projects to universe entities.
  await execute('DELETE FROM continuity_entities WHERE scope_kind = $1 AND scope_id = $2', [kind, id]);
}

/** The entries a universe shares with every project in it, as `{ id, name }`. */
export async function listUniverseContinuity(universeId) {
  if (isFileBackend()) return [];
  const { rows } = await query(
    "SELECT id, data->>'name' AS name FROM continuity_entities WHERE scope_kind = 'universe' AND scope_id = $1", [universeId]);
  return rows;
}

/** Give one shared entry to another universe. Its shot bindings name the entry, so they stay. */
export const moveContinuityToUniverse = (entityId, universeId) => withLiveContinuityScope({ kind: 'universe', id: universeId },
  (execute) => execute("UPDATE continuity_entities SET scope_id = $2 WHERE id = $1 AND scope_kind = 'universe'", [entityId, universeId]));

/**
 * Give a new Film draft version the bindings of the version it was made from, for the shot IDs
 * it still has. The source keeps its own rows, so restoring it later restores its facts.
 * Callers hold the work's write queue, which Film binding writes also take.
 */
export async function copyFilmDraftBindings(workId, fromDraftId, toDraftId, shotIds) {
  if (isFileBackend() || !shotIds.length) return;
  await query(`INSERT INTO shot_continuity_bindings (project_kind, project_id, draft_id, shot_id, entity_id, data)
    SELECT project_kind, project_id, $3, shot_id, entity_id, data FROM shot_continuity_bindings
    WHERE project_kind = 'film' AND project_id = $1 AND draft_id = $2 AND shot_id = ANY($4::text[])
    ON CONFLICT DO NOTHING`, [workId, fromDraftId, toDraftId, shotIds]);
}

/** Every shot id that Film `workId`'s continuity names in any version: where facts start and end, clip check settings and reports. */
export async function filmContinuityShotIds(workId) {
  if (isFileBackend()) return [];
  const { rows } = await query(`SELECT shot_id FROM shot_continuity_bindings WHERE project_kind = 'film' AND project_id = $1
    UNION SELECT data->'range'->>'shotId' FROM shot_continuity_bindings WHERE project_kind = 'film' AND project_id = $1
    UNION SELECT shot_id FROM continuity_shot_settings WHERE project_kind = 'film' AND project_id = $1
    UNION SELECT shot_id FROM continuity_reports WHERE project_kind = 'film' AND project_id = $1`, [workId]);
  return rows.flatMap((row) => row.shot_id ?? []);
}

/** Drop the Film bindings of draft versions the work no longer has (for example a copy whose version was never saved). */
export async function pruneFilmDraftBindings(workId, keepDraftIds, execute) {
  await execute(`DELETE FROM shot_continuity_bindings
    WHERE project_kind = 'film' AND project_id = $1 AND draft_id <> ALL($2::text[])`, [workId, keepDraftIds]);
}

/** Drop Film continuity bindings for draft versions removed across a chunk of works in one statement. */
export async function pruneFilmDraftBindingsBatch(workIds, keepWorkIds, keepDraftIds, execute) {
  if (!workIds.length) return;
  await execute(
    `DELETE FROM shot_continuity_bindings b
     WHERE b.project_kind = 'film'
       AND b.project_id = ANY($1::text[])
       AND NOT EXISTS (
         SELECT 1 FROM UNNEST($2::text[], $3::text[]) AS keep(project_id, draft_id)
         WHERE keep.project_id = b.project_id AND keep.draft_id = b.draft_id
       )`,
    [workIds, keepWorkIds, keepDraftIds],
  );
}
