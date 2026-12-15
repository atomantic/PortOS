/** Serialize PostgreSQL continuity writes with parent deletion and remove a deleted scope's local rows. */

import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';

const SCOPE_TABLES = new Map([
  ['creative-director', 'creative_director_projects'],
  ['music-video', 'music_video_projects'],
  ['universe', 'universes'],
]);

export async function withLiveContinuityScope({ kind, id }, write) {
  if (isFileBackend()) return write(query);
  return withTransaction(async (client) => {
    const table = SCOPE_TABLES.get(kind);
    const { rows } = await client.query(`SELECT id FROM ${table} WHERE id = $1 AND deleted = FALSE FOR SHARE`, [id]);
    if (!rows.length) throw new ServerError('Continuity scope not found', { status: 404, code: 'NOT_FOUND' });
    return write(client.query.bind(client));
  });
}

export async function deleteContinuityScope({ kind, id }, execute) {
  await execute('DELETE FROM shot_continuity_bindings WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  await execute('DELETE FROM continuity_shot_settings WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  await execute('DELETE FROM continuity_reports WHERE project_kind = $1 AND project_id = $2', [kind, id]);
  // The entity FK also cascades bindings from other projects to universe entities.
  await execute('DELETE FROM continuity_entities WHERE scope_kind = $1 AND scope_id = $2', [kind, id]);
}
