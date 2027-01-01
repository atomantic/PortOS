/**
 * Persistence for structured CoS permission requests (`cos_permission_requests`).
 *
 * Storage: `db-primary` — machine-local and never federated: a request names local paths and commands,
 * and only the install running the provider process can answer it. Rows are pruned after 30 days.
 * The JSON file backend is the dev/test escape hatch only.
 */

import { join } from 'node:path';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { createPgFileFacade, resolvePgBackend, POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { toPgJson } from '../../lib/pgJson.js';

const RETENTION_MS = 30 * 24 * 60 * 60_000;
const LIST_LIMIT = 100;
const requestsFile = () => join(PATHS.data, 'cos-permission-requests.json');
const queueFileWrite = createFileWriteQueue();
const newestFirst = (a, b) => b.createdAt.localeCompare(a.createdAt);

function makeFileBackend() {
  const read = () => readJSONFile(requestsFile(), [], { logError: false, strict: true });
  return {
    name: 'file',
    insert: (record) => queueFileWrite(async () => {
      const rows = await read();
      const existing = rows.find(row => row.agentId === record.agentId && row.invocationId === record.invocationId);
      if (existing) return existing;
      const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
      await atomicWrite(requestsFile(), [...rows.filter(row => row.createdAt > cutoff), record]);
      return record;
    }),
    get: async (id) => (await read()).find(row => row.id === id) ?? null,
    update: (id, change) => queueFileWrite(async () => {
      const rows = await read();
      const index = rows.findIndex(row => row.id === id);
      if (index < 0) return null;
      const next = change(rows[index]);
      if (next === rows[index]) return next;
      rows[index] = next;
      await atomicWrite(requestsFile(), rows);
      return next;
    }),
    byAgents: async (agentIds) => (await read()).filter(row => agentIds.includes(row.agentId)).sort(newestFirst).slice(0, LIST_LIMIT),
    recent: async () => (await read()).sort(newestFirst).slice(0, LIST_LIMIT),
  };
}

function makePgBackend({ query, withTransaction }) {
  const records = ({ rows }) => rows.map(row => row.record);
  return {
    name: 'postgres',
    insert: (record) => withTransaction(async (client) => {
      await client.query('DELETE FROM cos_permission_requests WHERE created_at < $1', [new Date(Date.now() - RETENTION_MS).toISOString()]);
      await client.query(
        `INSERT INTO cos_permission_requests (id, agent_id, invocation_id, status, created_at, record)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT (agent_id, invocation_id) DO NOTHING`,
        [record.id, record.agentId, record.invocationId, record.status, record.createdAt, toPgJson(record)]);
      return records(await client.query(
        'SELECT record FROM cos_permission_requests WHERE agent_id = $1 AND invocation_id = $2', [record.agentId, record.invocationId]))[0];
    }),
    get: async (id) => records(await query('SELECT record FROM cos_permission_requests WHERE id = $1', [id]))[0] ?? null,
    update: (id, change) => withTransaction(async (client) => {
      const current = records(await client.query('SELECT record FROM cos_permission_requests WHERE id = $1 FOR UPDATE', [id]))[0];
      if (!current) return null;
      const next = change(current);
      if (next !== current) {
        await client.query('UPDATE cos_permission_requests SET status = $2, record = $3::jsonb WHERE id = $1', [id, next.status, toPgJson(next)]);
      }
      return next;
    }),
    byAgents: async (agentIds) => records(await query(
      'SELECT record FROM cos_permission_requests WHERE agent_id = ANY($1) ORDER BY created_at DESC LIMIT $2', [agentIds, LIST_LIMIT])),
    recent: async () => records(await query('SELECT record FROM cos_permission_requests ORDER BY created_at DESC LIMIT $1', [LIST_LIMIT])),
  };
}

const facade = createPgFileFacade({
  makeFile: makeFileBackend,
  makePg: () => resolvePgBackend({
    requirement: `Permission requests require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
    loadDb: () => import('../../lib/db.js'),
    makePg: makePgBackend,
  }),
});

const call = (method) => async (...args) => (await facade.getBackend())[method](...args);

/** Store a new request, or return the one this provider invocation already opened. */
export const insertPermissionRequest = call('insert');
export const getPermissionRequest = call('get');
/** Apply `change(record)` while holding the row; return the same object to leave it unchanged. */
export const updatePermissionRequest = call('update');
export const listPermissionRequestsByAgents = call('byAgents');
export const listRecentPermissionRequests = call('recent');
