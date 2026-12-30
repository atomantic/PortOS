/**
 * Postgres-backed tests for the Review Hub triage store: snooze/dismiss/delivery round-trips, the
 * composite-key ON CONFLICT update, deterministic ordering and targeted delete only run here against the
 * real `review_queue_triage` table. Runs via `npm run test:db` (portos_test only). Fixture keys are
 * invented and nonce-scoped; the table is shared, so every assertion filters to this run's rows.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { checkHealth, ensureSchema, close, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

// Exercise the real PG backend; the dedicated DB runner still enforces portos_test for all SQL.
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
    resolvePgBackend: async ({ loadDb, makePg }) => makePg(await loadDb()),
  };
});

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/reviewQueueTriageStore.db.test', dbReady, skipReason);

const { listReviewQueueTriage, removeReviewQueueTriage, upsertReviewQueueTriage } = await import('./reviewQueueTriageStore.js');

const nonce = `triage-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const KEY = `${nonce}-a`;
const OTHER_KEY = `${nonce}-b`;
const delivery = { severity: 2, channels: { toast: 1, telegram: 0 } };

// Only this run's rows: the table is shared with the live queue and other suites.
const ownRows = async () => (await listReviewQueueTriage()).filter((row) => row.actionKey.startsWith(nonce));

afterAll(async () => {
  if (dbReady) {
    await query('DELETE FROM review_queue_triage WHERE action_key LIKE $1', [`${nonce}%`]);
    await close();
  }
});

describe.skipIf(!runDb)('reviewQueueTriageStore (postgres)', () => {
  beforeEach(async () => {
    await query('DELETE FROM review_queue_triage WHERE action_key LIKE $1', [`${nonce}%`]);
  });

  it('round-trips snoozedUntil as an ISO string, dismissed, deliveryGeneration and a null or object delivery', async () => {
    const snoozedUntil = '2099-01-02T03:04:05.000Z';
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'morning', revision: 'r1', snoozedUntil, dismissed: true, deliveryGeneration: 3, delivery });
    await upsertReviewQueueTriage({ actionKey: OTHER_KEY, occurrence: '', revision: '', snoozedUntil: null, dismissed: false, deliveryGeneration: 0 });

    const rows = await ownRows();
    expect(rows).toEqual([
      { actionKey: KEY, occurrence: 'morning', revision: 'r1', snoozedUntil, dismissed: true, deliveryGeneration: 3, delivery },
      { actionKey: OTHER_KEY, occurrence: '', revision: '', snoozedUntil: null, dismissed: false, deliveryGeneration: 0 },
    ]);
  });

  it('updates all four mutable fields in place on the same composite key, including clearing delivery to null', async () => {
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r', snoozedUntil: '2099-01-01T00:00:00.000Z', dismissed: false, deliveryGeneration: 0, delivery });
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r', snoozedUntil: null, dismissed: true, deliveryGeneration: 2, delivery: null });

    const rows = await ownRows();
    expect(rows).toEqual([
      { actionKey: KEY, occurrence: 'o', revision: 'r', snoozedUntil: null, dismissed: true, deliveryGeneration: 2 },
    ]);
    expect(rows[0].delivery).toBeUndefined();
  });

  it('escalates delivery JSON on the same key without touching other tuples', async () => {
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r', dismissed: false, deliveryGeneration: 1, delivery: { severity: 1, channels: { toast: 1 } } });
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r', dismissed: false, deliveryGeneration: 1, delivery: { severity: 3, channels: { toast: 1, telegram: 2, scheduled: 1 } } });
    await upsertReviewQueueTriage({ actionKey: OTHER_KEY, occurrence: 'o', revision: 'r', dismissed: false, deliveryGeneration: 0, delivery: { severity: 0, channels: {} } });

    const byKey = Object.fromEntries((await ownRows()).map((row) => [row.actionKey, row]));
    expect(byKey[KEY].delivery).toEqual({ severity: 3, channels: { toast: 1, telegram: 2, scheduled: 1 } });
    expect(byKey[OTHER_KEY].delivery).toEqual({ severity: 0, channels: {} });
  });

  it('keeps distinct (actionKey, occurrence, revision) tuples apart and returns them in key order', async () => {
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o2', revision: 'r1', dismissed: true, deliveryGeneration: 0 });
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o1', revision: 'r2', dismissed: false, deliveryGeneration: 0 });
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o1', revision: 'r1', dismissed: false, deliveryGeneration: 4 });
    await upsertReviewQueueTriage({ actionKey: OTHER_KEY, occurrence: 'o1', revision: 'r1', dismissed: true, deliveryGeneration: 0 });

    const rows = await ownRows();
    expect(rows.map(({ actionKey, occurrence, revision, deliveryGeneration }) => [actionKey, occurrence, revision, deliveryGeneration])).toEqual([
      [KEY, 'o1', 'r1', 4],
      [KEY, 'o1', 'r2', 0],
      [KEY, 'o2', 'r1', 0],
      [OTHER_KEY, 'o1', 'r1', 0],
    ]);
  });

  it('removes only the exact composite key', async () => {
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r1', dismissed: true, deliveryGeneration: 0 });
    await upsertReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r2', dismissed: true, deliveryGeneration: 0 });
    await upsertReviewQueueTriage({ actionKey: OTHER_KEY, occurrence: 'o', revision: 'r1', dismissed: true, deliveryGeneration: 0 });

    await removeReviewQueueTriage({ actionKey: KEY, occurrence: 'o', revision: 'r1' });
    await removeReviewQueueTriage({ actionKey: KEY, occurrence: 'missing', revision: 'r1' });

    expect((await ownRows()).map((row) => [row.actionKey, row.occurrence, row.revision])).toEqual([
      [KEY, 'o', 'r2'],
      [OTHER_KEY, 'o', 'r1'],
    ]);
  });

  it('rejects a negative delivery_generation at the SQL CHECK, below the store normalizer', async () => {
    await expect(query(
      `INSERT INTO review_queue_triage (action_key, occurrence, revision, delivery_generation)
       VALUES ($1, '', '', -1)`,
      [`${nonce}-negative`],
    )).rejects.toThrow(/review_queue_triage_delivery_generation_check|check constraint/i);
    expect(await ownRows()).toEqual([]);
  });
});
