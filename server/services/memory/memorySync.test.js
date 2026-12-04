/**
 * Peer-row validation in `applyRemoteChanges` (#21533): a pulled page is
 * untrusted, so each row is checked against the sync row schema and a bad row
 * is skipped on its own rather than failing the page. The database is mocked
 * at its client so the test sees exactly which rows reach the upsert;
 * `memorySync.db.test.js` covers the SQL itself against Postgres.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const upserted = [];
const client = {
  query: vi.fn(async (sql, params) => {
    if (!sql.includes('INSERT INTO memories')) return { rows: [] };
    // 18 bound columns per row; the id is the first of each group.
    const ids = [];
    for (let i = 0; i + 18 <= params.length; i += 18) ids.push(params[i]);
    upserted.push(...ids);
    return { rows: ids.map(() => ({ is_insert: true })) };
  }),
};

vi.mock('../../lib/db.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn) => fn(client)),
  arrayToPgvector: (arr) => (arr ? `[${arr.join(',')}]` : null),
  pgvectorToArray: (vec) => vec,
}));
vi.mock('./federatedPurge.js', () => ({
  canFederate: () => true,
  federatedRow: () => 'TRUE',
  exclusionParams: [],
  lockPurgeMarkers: vi.fn(async () => {}),
  applyDeletions: vi.fn(async () => []),
}));

const { applyRemoteChanges } = await import('./memorySync.js');

const row = (id, overrides = {}) => ({
  id,
  type: 'fact',
  content: 'A remote fact',
  summary: null,
  category: 'general',
  tags: [],
  embedding: null,
  embeddingModel: null,
  confidence: 0.5,
  importance: 0.5,
  status: 'active',
  sourceTaskId: null,
  sourceAgentId: null,
  sourceAppId: null,
  expiresAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  originInstanceId: '00000000-0000-4000-8000-00000000feed',
  ...overrides,
});

const GOOD_A = '00000000-0000-4000-8000-00000000000a';
const GOOD_B = '00000000-0000-4000-8000-00000000000b';
const BAD = '00000000-0000-4000-8000-0000000000ff';

describe('applyRemoteChanges peer-row validation', () => {
  beforeEach(() => {
    upserted.length = 0;
    client.query.mockClear();
  });

  it('applies only the valid rows of a mixed page and reports the rest as skipped', async () => {
    const { id: _omitted, ...missingId } = row(BAD);
    const result = await applyRemoteChanges([
      row(GOOD_A),
      row('not-a-guid'),
      missingId,
      row(BAD, { type: 'secret-instructions' }),
      row(BAD, { status: 'pinned' }),
      row(BAD, { content: 'x'.repeat(10241) }),
      row(BAD, { embedding: [0.1, 0.2] }),
      row(BAD, { updatedAt: 'not-a-timestamp' }),
      // Each of these would make PostgreSQL reject the whole batch's upsert.
      row(BAD, { content: 'before\0after' }),
      row(BAD, { tags: ['ok', 'nul\0tag'] }),
      row(BAD, { embedding: [1e39, ...Array(767).fill(0.1)] }),
      row(BAD, { tags: Array.from({ length: 101 }, (_, i) => `t${i}`) }),
      null,
      row(GOOD_B, { embedding: Array(768).fill(0.1), summary: 'kept', tags: Array.from({ length: 100 }, (_, i) => `t${i}`) }),
    ]);

    expect(upserted).toEqual([GOOD_A, GOOD_B]);
    expect(result).toEqual({ inserted: 2, updated: 0, skipped: 12, invalid: 12 });
  });

  it('writes the parsed row, so an omitted status or tags get their defaults', async () => {
    const { status: _s, tags: _t, ...bare } = row(GOOD_A);
    await applyRemoteChanges([bare]);
    const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO memories'));
    // Column order: id, type, content, summary, category, tags, … status is 11th.
    expect(insert[1][5]).toEqual([]);
    expect(insert[1][10]).toBe('active');
  });

  it('omits `invalid` when every row is valid', async () => {
    expect(await applyRemoteChanges([row(GOOD_A)])).toEqual({ inserted: 1, updated: 0, skipped: 0 });
  });
});
