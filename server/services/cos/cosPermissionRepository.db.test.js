/**
 * Postgres-backed tests for permission requests: idempotent insert, row-locked updates and ordering only run
 * here against real constraints. Runs via `npm run test:db` (portos_test only). Fixture ids are invented.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

// Exercise the real PG backend; the dedicated DB runner still enforces portos_test for all SQL.
vi.mock('../../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
    resolvePgBackend: async ({ loadDb, makePg }) => makePg(await loadDb()),
  };
});

const health = await checkHealth().catch((err) => ({ connected: false, error: err?.message }));
if (health.connected) await ensureSchema().catch(() => {});
const runDb = requireDbOrSkip('services/cos/cosPermissionRepository.db.test', health.connected, `Postgres not reachable (${health.error || 'no connection'})`);

const store = await import('./cosPermissionRepository.js');
const nonce = `agent-permission-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const record = (n, createdAt = new Date().toISOString()) => ({ id: `${nonce}-${n}`, agentId: nonce, invocationId: `call-${n}`, status: 'pending', createdAt, operation: 'example' });

afterAll(async () => {
  if (health.connected) await query('DELETE FROM cos_permission_requests WHERE agent_id = $1', [nonce]);
  await close();
});

describe.skipIf(!runDb)('permission request storage', () => {
  it('keeps one record per provider call and lists the newest first', async () => {
    const first = record(1, new Date(Date.now() - 1000).toISOString());
    await store.insertPermissionRequest(first);
    expect(await store.insertPermissionRequest({ ...first, id: `${nonce}-duplicate` })).toEqual(first);
    await store.insertPermissionRequest(record(2));
    expect((await store.listPermissionRequestsByAgents([nonce])).map(row => row.id)).toEqual([`${nonce}-2`, `${nonce}-1`]);
  });

  it('lets one of several concurrent changes settle a request', async () => {
    const { id } = await store.insertPermissionRequest(record(3));
    const wins = [];
    await Promise.all(['approved', 'denied', 'expired'].map(status => store.updatePermissionRequest(id, (row) => {
      if (row.status !== 'pending') return row;
      wins.push(status);
      return { ...row, status };
    })));
    expect(wins).toHaveLength(1);
    expect((await store.getPermissionRequest(id)).status).toBe(wins[0]);
    await expect(store.updatePermissionRequest(id, () => { throw new Error('refused'); })).rejects.toThrow('refused');
    expect(await store.updatePermissionRequest(`${nonce}-missing`, row => row)).toBeNull();
  });
});
