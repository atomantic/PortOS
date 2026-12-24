/**
 * Music Video cut store: the named edits a director saved from a project and can restore (#25763).
 *
 * Storage: `db-primary` (`music_video_cuts`) — machine-local, never federated: a cut is this
 * machine's working copy, covered by the database backup, and adds nothing to the sync payload.
 * Rows never change after insert. They sit beside the project record, not in it, so saving many
 * cuts cannot slow a board edit. Deleting a project here deletes its cuts; a deletion synced from
 * another machine keeps them until the tombstone is pruned (foreign-key cascade), because a newer
 * edit elsewhere can still bring the project back. Additive boot DDL with no seed or backfill; the
 * JSON adapter is dev/test only.
 */
import { join } from 'node:path';
import { query } from '../../../lib/db.js';
import { toPgJson } from '../../../lib/pgJson.js';
import { createPgFileFacade, resolvePgBackend } from '../../../lib/pgFileFacade.js';
import { atomicWrite, readJSONFile, PATHS } from '../../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';

const queueWrite = createFileWriteQueue();
const file = () => join(PATHS.data, 'music-video-cuts.json');
const read = () => readJSONFile(file(), [], { allowArray: true, strict: true });
const newestFirst = (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/** A cut as the list shows it: how many shots it holds and where its last shot ends, never the edit itself. */
export function cutSummary({ data, ...cut }) {
  const ends = data.scenes.map((scene) => scene.endSec).filter(Number.isFinite);
  return { ...cut, shotCount: data.scenes.length, durationSec: ends.length ? Math.max(...ends) : null };
}

const removeWhere = (matches) => queueWrite(async () => {
  const cuts = await read();
  const kept = cuts.filter((cut) => !matches(cut));
  if (kept.length !== cuts.length) await atomicWrite(file(), kept);
  return kept.length !== cuts.length;
});

const CUT_COLUMNS = 'id, project_id, label, note, created_at';
const rowToCut = (row) => ({ id: row.id, projectId: row.project_id, label: row.label, note: row.note, createdAt: row.created_at.toISOString() });

const store = createPgFileFacade({
  makeFile: () => ({
    insert: (cut) => queueWrite(async () => { await atomicWrite(file(), [...await read(), cut]); }),
    list: async (projectId) => (await read()).filter((cut) => cut.projectId === projectId).sort(newestFirst).map(cutSummary),
    get: async (projectId, id) => (await read()).find((cut) => cut.id === id && cut.projectId === projectId) ?? null,
    remove: (projectId, id) => removeWhere((cut) => cut.id === id && cut.projectId === projectId),
    removeForProject: (projectId) => removeWhere((cut) => cut.projectId === projectId),
    listEdits: async () => (await read()).map(({ projectId, data }) => ({ projectId, data })),
  }),
  makePg: () => resolvePgBackend({
    requirement: 'PostgreSQL is required for Music Video cuts',
    loadDb: () => import('../../../lib/db.js'),
    makePg: () => ({
      insert: (cut, client) => (client ? client.query.bind(client) : query)(
        'INSERT INTO music_video_cuts (id, project_id, label, note, data, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [cut.id, cut.projectId, cut.label, cut.note, toPgJson(cut.data), cut.createdAt],
      ),
      list: async (projectId) => (await query(
        `SELECT ${CUT_COLUMNS}, jsonb_array_length(data->'scenes') AS shot_count,
           (SELECT max((scene->>'endSec')::double precision) FROM jsonb_array_elements(data->'scenes') AS scene) AS duration_sec
         FROM music_video_cuts WHERE project_id = $1 ORDER BY created_at DESC, id DESC`, [projectId],
      )).rows.map((row) => ({ ...rowToCut(row), shotCount: row.shot_count, durationSec: row.duration_sec })),
      get: async (projectId, id) => {
        const { rows: [row] } = await query(`SELECT ${CUT_COLUMNS}, data FROM music_video_cuts WHERE id = $1 AND project_id = $2`, [id, projectId]);
        return row ? { ...rowToCut(row), data: row.data } : null;
      },
      remove: async (projectId, id) => (await query('DELETE FROM music_video_cuts WHERE id = $1 AND project_id = $2', [id, projectId])).rowCount > 0,
      removeForProject: async (projectId) => (await query('DELETE FROM music_video_cuts WHERE project_id = $1', [projectId])).rowCount > 0,
      listEdits: async () => (await query('SELECT project_id, data FROM music_video_cuts')).rows.map((row) => ({ projectId: row.project_id, data: row.data })),
    }),
  }),
});

/** Save one cut. Pass the project mutation's `client` so both commit or neither does. */
export const insertCut = async (cut, { client = null } = {}) => { await (await store.getBackend()).insert(cut, client); };

/** A project's cuts, newest first, as `cutSummary` rows. */
export const listCutRows = async (projectId) => (await store.getBackend()).list(projectId);

/** One cut with its edit in `data`, or null when this project has no such cut. */
export const getCut = async (projectId, id) => (await store.getBackend()).get(projectId, id);

/** Resolves to whether there was a cut to delete. */
export const removeCut = async (projectId, id) => (await store.getBackend()).remove(projectId, id);

export const deleteProjectCuts = async (projectId) => (await store.getBackend()).removeForProject(projectId);

/** Every cut's edit as `{ projectId, data }`: what a clean-up must read before it removes a file no project names. */
export const listCutEdits = async () => (await store.getBackend()).listEdits();
