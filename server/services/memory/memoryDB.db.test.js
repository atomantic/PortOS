/**
 * Postgres-backed tests for the PRODUCTION memory backend (#3447).
 *
 * `memoryDB.js` is what `memoryBackend.js` selects for every real install; its
 * file-backed sibling `memory.js` (covered by `memory.test.js`) is a dev/test
 * escape hatch only. Until this suite existed, the only "memory" coverage was
 * for the path nobody actually runs.
 *
 * Covered here: createMemory/peek/get CRUD round-trip (including the pgvector
 * embedding round-trip and the dimension-mismatch guard), the filter/pagination
 * surface, searchMemories + hybridSearchMemories (vector, FTS and fused paths,
 * plus zero-result queries), consolidation, expiration, reflection eligibility,
 * and getGraphData's node/edge shape.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`, never
 * the real `portos` DB (the db.js runner guard + the suite skip below enforce
 * this).
 *
 * Unlike most `*.db.test.js` suites — which keep assertions relative because the
 * DB is shared — several functions under test are inherently TABLE-GLOBAL
 * (`consolidateMemories`, `getGraphData` and `getStats` all scan
 * every row). There is no per-row scoping to assert against, so each block
 * clears `memories` and seeds its own fixtures. `vitest.config.db.js` sets
 * `fileParallelism: false`, so no other suite is running while this one owns the
 * table, and the run targets a throwaway database.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import pg from 'pg';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { registerLateBoundService } from '../../lib/lateBoundServices.js';
import { checkHealth, ensureSchema, close, query, withTransaction } from '../../lib/db.js';
import * as dbConnection from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { mockNoPeers, mockTestIdentity, mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { MIND_MEMORY_AUTHORITY } from '../../lib/persistent/persistentMindMemory.js';
import { DEFAULT_MEMORY_CONFIG } from './memoryConfig.js';
import { up as upgradeMemorySearch } from '../../scripts/db-migrations/017-memory-search-vector.js';
import { up as installLegacyReflectionIndex } from '../../scripts/db-migrations/028-mind-memory-reflection-index.js';

// Keep every filesystem side effect this module graph can reach (notifications
// pruning on approve/reject, the instance registry) inside a temp dir.
const { makeProxy, cleanup, tempRoot } = mockPathsDataRoot({ prefix: 'portos-memorydb-' });
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makeProxy(actual);
});

// createMemory stamps origin_instance_id from the federation identity. Pin it so
// the provenance assertion doesn't depend on whether this checkout has ever
// booted (a fresh worktree has no instance file and would get the 'unknown'
// sentinel).
const TEST_INSTANCE_ID = '00000000-0000-4000-8000-0000000c0ffe';
vi.mock('./memoryEmbeddings.js', async () => {
  const { DEFAULT_MEMORY_CONFIG: embeddingConfig } = await import('./memoryConfig.js');
  const embedding = new Array(embeddingConfig.embeddingDimension).fill(0);
  embedding[0] = 1;
  return {
    generateQueryEmbedding: vi.fn(async () => embedding.slice()),
    estimateTokens: (text) => Math.ceil(String(text ?? '').length / 4),
    // Differs from DEFAULT_MEMORY_CONFIG.embeddingModel: writes must stamp the
    // model that produced the vector, not the default (#18296).
    getActiveEmbeddingModel: vi.fn(async () => ACTIVE_EMBEDDING_MODEL),
  };
});
const ACTIVE_EMBEDDING_MODEL = 'nomic-embed-text';
vi.mock('../instances.js', async (importOriginal) => mockNoPeers(await importOriginal()));
vi.mock('../instanceIdentity.js', () =>
  mockTestIdentity({ getInstanceId: () => Promise.resolve(TEST_INSTANCE_ID) }));

const memoryDB = await import('./memoryDB.js');
// Captured before any spy replaces the live export. Retrieval tests call this
// from the spy so the real pool still runs.
const originalQuery = query;

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const recheck = await checkHealth().catch(() => ({ hasSchema: false }));
    if (recheck.hasSchema) dbReady = true;
    else skipReason = 'memory schema not present';
  }
}
const runDb = requireDbOrSkip('services/memoryDB.db.test', dbReady, skipReason);

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const DIM = DEFAULT_MEMORY_CONFIG.embeddingDimension;

/** Unit vector along one axis — two different axes are exactly orthogonal (cosine similarity 0). */
const axis = (i) => {
  const v = new Array(DIM).fill(0);
  v[i] = 1;
  return v;
};

/** `axis(i)` nudged toward axis `j`; cosine similarity to `axis(i)` is 1/sqrt(1 + tilt²). */
const tilted = (i, j, tilt) => {
  const v = axis(i);
  v[j] = tilt;
  return v;
};

const VEC_A = axis(0);
const VEC_NEAR_A = tilted(0, 1, 0.1); // ≈ 0.995 similar to VEC_A
const VEC_FAR = axis(300);            // orthogonal to VEC_A / VEC_NEAR_A
const VEC_UNSEEN = axis(500);         // orthogonal to every seeded embedding
const VEC_HALFWAY = tilted(0, 1, 2);  // ≈ 0.447 to VEC_A, ≈ 0.534 to VEC_NEAR_A

const resetMemories = async () => {
  await query('DELETE FROM memories');
  await query('DELETE FROM memory_tombstones');
};

const backdate = (id, days) => query(
  `UPDATE memories SET created_at = NOW() - ($1::double precision * INTERVAL '1 day'), last_accessed = NULL WHERE id = $2`,
  [days, id],
);

const statusOf = async (id) => (await memoryDB.peekMemory(id))?.status ?? null;

afterAll(async () => {
  if (dbReady) {
    await resetMemories().catch(() => {});
    await close();
  }
  cleanup();
});

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('memoryDB CRUD (#3447)', () => {
  beforeAll(async () => {
    if (!dbReady) return;
    await resetMemories();
  });

  it('peeks without loading the stored embedding and round-trips it through getMemory', async () => {
    const created = await memoryDB.createMemory({
      type: 'fact',
      content: 'Quasar catalogue entries index distant luminous objects.',
      category: 'science',
      tags: ['astronomy', 'reference'],
      confidence: 0.9,
      importance: 0.7,
      sourceTaskId: 'task-1',
      sourceAgentId: 'agent-1',
      sourceAppId: 'brain',
    }, VEC_A);

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.type).toBe('fact');
    expect(created.category).toBe('science');
    expect(created.tags).toEqual(['astronomy', 'reference']);
    expect(created.confidence).toBeCloseTo(0.9, 6);
    expect(created.importance).toBeCloseTo(0.7, 6);
    expect(created.status).toBe('active');
    expect(created.accessCount).toBe(0);
    expect(created.embeddingModel).toBe(ACTIVE_EMBEDDING_MODEL);
    // Federation provenance is stamped at insert time.
    expect(created.originInstanceId).toBe(TEST_INSTANCE_ID);

    const peeked = await memoryDB.peekMemory(created.id);
    expect(peeked).toMatchObject({
      embedding: null, sourceTaskId: 'task-1', sourceAgentId: 'agent-1', sourceAppId: 'brain',
      accessCount: 0, lastAccessed: null,
    });
    // The public versioned read of the current row also retains its vector.
    expect(await memoryDB.getMemoryVersion(created.id.toUpperCase(), created.version)).toMatchObject({
      embedding: VEC_A, accessCount: 0, lastAccessed: null,
    });
    expect(await memoryDB.getMemory(created.id)).toMatchObject({ embedding: VEC_A, accessCount: 1 });
  });

  it('generates a truncated summary when none is supplied, and honors an explicit one', async () => {
    const long = 'x'.repeat(400);
    const auto = await memoryDB.createMemory({ type: 'fact', content: long });
    expect(auto.summary).toHaveLength(150);
    expect(auto.summary.endsWith('...')).toBe(true);

    const explicit = await memoryDB.createMemory({ type: 'fact', content: long, summary: 'Hand written' });
    expect(explicit.summary).toBe('Hand written');
  });

  it('stores NULL instead of throwing when the embedding dimension does not match the column', async () => {
    // A user-configured embedding model with the wrong dimension must not abort
    // the insert (which would break a whole bridge resync) — the record lands
    // un-embedded and shows up in the "embed missing" backfill set.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const created = await memoryDB.createMemory({ type: 'fact', content: 'Wrong-dimension embedding.' }, [0.1, 0.2, 0.3]);
    warn.mockRestore();

    expect(created.embedding).toBeNull();
    expect(created.embeddingModel).toBeNull();

    const missing = await memoryDB.getMemoryIdsMissingEmbedding();
    expect(missing).toBeInstanceOf(Set);
    expect(missing.has(created.id)).toBe(true);
  });

  it('backfills an embedding onto an existing memory, and applies the same dimension guard', async () => {
    const mem = await memoryDB.createMemory({ type: 'fact', content: 'Awaiting an embedding.' });
    expect((await memoryDB.getMemoryIdsMissingEmbedding()).has(mem.id)).toBe(true);

    const embedded = await memoryDB.updateMemoryEmbedding(mem.id, VEC_A);
    expect(embedded.embedding).toHaveLength(DIM);
    expect(embedded.embeddingModel).toBe(ACTIVE_EMBEDDING_MODEL);
    expect((await memoryDB.getMemoryIdsMissingEmbedding()).has(mem.id)).toBe(false);

    // A wrong-dimension re-embed clears the column rather than throwing — the
    // record goes back to being a backfill candidate.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cleared = await memoryDB.updateMemoryEmbedding(mem.id, [0.1, 0.2, 0.3]);
    warn.mockRestore();
    expect(cleared.embedding).toBeNull();
    expect(cleared.embeddingModel).toBeNull();
    expect((await memoryDB.getMemoryIdsMissingEmbedding()).has(mem.id)).toBe(true);

    expect(await memoryDB.updateMemoryEmbedding('00000000-0000-4000-8000-00000000dead', VEC_A)).toBeNull();
  });

  it('getMemory bumps access stats and resolves linked memories', async () => {
    const target = await memoryDB.createMemory({ type: 'fact', content: 'Link target.' });
    const source = await memoryDB.createMemory({
      type: 'fact',
      content: 'Link source.',
      relatedMemories: [target.id],
    });
    expect(source.relatedMemories).toEqual([target.id]);

    const read = await memoryDB.getMemory(source.id);
    expect(read.accessCount).toBe(1);
    expect(read.lastAccessed).not.toBeNull();
    expect(read.relatedMemories).toEqual([target.id]);

    // The bump is persisted, not just reported.
    const again = await memoryDB.peekMemory(source.id);
    expect(again.accessCount).toBe(1);

    expect(await memoryDB.getMemory('00000000-0000-4000-8000-00000000dead')).toBeNull();
  });

  it('regenerates the summary when content changes without an explicit summary', async () => {
    const mem = await memoryDB.createMemory({ type: 'fact', content: 'Original content.', summary: 'Original summary' });

    const contentOnly = await memoryDB.updateMemory(mem.id, { content: 'Replacement content.' });
    expect(contentOnly.content).toBe('Replacement content.');
    expect(contentOnly.summary).toBe('Replacement content.');

    const bothFields = await memoryDB.updateMemory(mem.id, { content: 'Third content.', summary: 'Pinned summary' });
    expect(bothFields.summary).toBe('Pinned summary');

    expect(await memoryDB.updateMemory('00000000-0000-4000-8000-00000000dead', { content: 'nope' })).toBeNull();
  });

  it('replaces the link set on a relatedMemories update', async () => {
    const [a, b, c] = await Promise.all([
      memoryDB.createMemory({ type: 'fact', content: 'Link A.' }),
      memoryDB.createMemory({ type: 'fact', content: 'Link B.' }),
      memoryDB.createMemory({ type: 'fact', content: 'Link C.' }),
    ]);

    await memoryDB.updateMemory(a.id, { relatedMemories: [b.id, c.id] });
    expect((await memoryDB.getMemory(a.id)).relatedMemories.sort()).toEqual([b.id, c.id].sort());

    // A replacement drops the links that are no longer listed.
    await memoryDB.updateMemory(a.id, { relatedMemories: [c.id] });
    expect((await memoryDB.getMemory(a.id)).relatedMemories).toEqual([c.id]);

    await memoryDB.updateMemory(a.id, { relatedMemories: [] });
    expect((await memoryDB.getMemory(a.id)).relatedMemories).toEqual([]);
  });

  it('keeps createMemory/updateMemory related links symmetric for both id orderings', async () => {
    const made = await Promise.all([1, 2, 3].map(n => memoryDB.createMemory({ type: 'fact', content: `Sym ${n}.` })));
    const [lo, mid, hi] = made.sort((x, y) => (x.id < y.id ? -1 : 1));
    const ids = new Set(made.map(m => m.id));
    const pairEdges = async () => (await memoryDB.getGraphData()).edges
      .filter(e => ids.has(e.source) && ids.has(e.target) && e.linkType === 'related')
      .map(e => [e.source, e.target].sort().join('|')).sort();
    const pair = (x, y) => [x.id, y.id].sort().join('|');

    // Create from both the lower and higher id side; duplicates and self-links are dropped.
    const fromHi = await memoryDB.createMemory({ type: 'fact', content: 'Sym created.', relatedMemories: [lo.id, lo.id] });
    expect(fromHi.relatedMemories).toEqual([lo.id]);
    expect((await memoryDB.getMemory(lo.id)).relatedMemories).toContain(fromHi.id);
    ids.add(fromHi.id);
    expect(await pairEdges()).toEqual([pair(fromHi, lo)]);

    // Update from the highest id (reverse rows would be missed) and from the lowest.
    await memoryDB.updateMemory(hi.id, { relatedMemories: [lo.id, mid.id, hi.id] });
    await memoryDB.updateMemory(lo.id, { relatedMemories: [hi.id, mid.id] });
    expect((await memoryDB.getMemory(mid.id)).relatedMemories.sort()).toEqual([lo.id, hi.id].sort());
    expect(await pairEdges()).toEqual([pair(lo, mid), pair(lo, hi), pair(mid, hi)].sort());

    // Clearing from either side removes the edge fully (no orphaned reverse rows).
    await memoryDB.updateMemory(hi.id, { relatedMemories: [] });
    expect((await memoryDB.getMemory(lo.id)).relatedMemories).toEqual([mid.id]);
    expect(await pairEdges()).toEqual([pair(lo, mid)]);
    await memoryDB.updateMemory(lo.id, { relatedMemories: [] });
    expect(await pairEdges()).toEqual([]);
    expect((await memoryDB.getMemory(mid.id)).relatedMemories).toEqual([]);
  });

  it('links two memories bidirectionally and refuses an unknown id', async () => {
    const [a, b] = await Promise.all([
      memoryDB.createMemory({ type: 'fact', content: 'Bidirectional A.' }),
      memoryDB.createMemory({ type: 'fact', content: 'Bidirectional B.' }),
    ]);

    expect(await memoryDB.linkMemories(a.id, b.id)).toEqual({
      success: true, sourceId: a.id, targetId: b.id, linkType: 'related', linkId: expect.any(String)
    });
    expect((await memoryDB.getMemory(a.id)).relatedMemories).toEqual([b.id]);
    expect((await memoryDB.getMemory(b.id)).relatedMemories).toEqual([a.id]);

    const missing = await memoryDB.linkMemories(a.id, '00000000-0000-4000-8000-00000000dead');
    expect(missing).toEqual({ success: false, error: 'Memory not found' });
  });

  it('stores a directed typed link as one row, reads it back with its type from both ends, and keeps untyped links symmetric', async () => {
    const [older, newer] = await Promise.all([
      memoryDB.createMemory({ type: 'decision', content: 'Typed link older decision.' }),
      memoryDB.createMemory({ type: 'decision', content: 'Typed link newer decision.' }),
    ]);

    const typed = await memoryDB.linkMemories(newer.id, older.id, { linkType: 'supersedes', note: 'replaces it', createdBy: 'task-1' });
    expect(typed).toMatchObject({ success: true, linkType: 'supersedes', linkId: expect.any(String) });
    // Directed: exactly one row, no reverse.
    const rows = await query('SELECT source_id, target_id, link_type FROM memory_links WHERE source_id = ANY($1)', [[older.id, newer.id]]);
    expect(rows.rows).toEqual([{ source_id: newer.id, target_id: older.id, link_type: 'supersedes' }]);

    // The same pair may carry a second, different relationship; the legacy call is still a symmetric pair.
    await memoryDB.linkMemories(newer.id, older.id);
    const pair = await query('SELECT source_id, link_type FROM memory_links WHERE source_id = ANY($1) ORDER BY link_type, source_id', [[older.id, newer.id]]);
    expect(pair.rows.filter((r) => r.link_type === 'related')).toHaveLength(2);
    expect(pair.rows.filter((r) => r.link_type === 'supersedes')).toHaveLength(1);

    const graph = await memoryDB.getGraphData();
    const edges = graph.edges.filter((e) => [e.source, e.target].includes(older.id) && [e.source, e.target].includes(newer.id) && e.type === 'linked');
    expect(edges.map((e) => e.linkType).sort()).toEqual(['related', 'supersedes']);
    expect(edges.find((e) => e.linkType === 'supersedes')).toMatchObject({ source: newer.id, target: older.id });
  });

  it('archives and purges', async () => {
    const soft = await memoryDB.createMemory({ type: 'fact', content: 'Soft delete me.' });
    await memoryDB.archiveMemory(soft.id);
    expect(await statusOf(soft.id)).toBe('archived');

    const hard = await memoryDB.createMemory({ type: 'fact', content: 'Hard delete me.' });
    await memoryDB.purgeMemory(hard.id);
    expect(await memoryDB.peekMemory(hard.id)).toBeNull();
    expect((await query('SELECT id FROM memory_tombstones WHERE id = ANY($1)', [[soft.id, hard.id]])).rows).toEqual([{ id: hard.id }]);
  });

  it('keeps a brain bridge purge out of federation', async () => {
    const row = await memoryDB.createMemory({ type: 'fact', content: 'Synthetic private memory.', sourceAgentId: 'brain-bridge' });
    await memoryDB.purgeMemory(row.id);
    expect(await memoryDB.peekMemory(row.id)).toBeNull();
    expect((await query('SELECT id FROM memory_tombstones WHERE id = $1', [row.id])).rows).toEqual([]);
  });

  it.each([
    { sourceAgentId: 'cos-persistent-mind' },
    { tags: ['mind:chosen-name'] }, { tags: ['mind:core-identity'] },
    { tags: ['mind:important'] }, { tags: ['mind:continuation-note'] },
  ])('retains mind-owned and legacy private-tagged memories across external mutations', async (fields) => {
    const row = await memoryDB.createMemory({ type: 'fact', content: 'Synthetic private memory.', ...fields });
    const conflict = { status: 409, code: 'MIND_MEMORY_OWNED_BY_MIND' };
    await expect(memoryDB.updateMemory(row.id, { content: 'External edit', tags: [] })).rejects.toMatchObject(conflict);
    await expect(memoryDB.archiveMemory(row.id)).rejects.toMatchObject(conflict);
    await expect(memoryDB.purgeMemory(row.id)).rejects.toMatchObject(conflict);
    expect(await memoryDB.peekMemory(row.id)).toMatchObject({ content: row.content, status: 'active', version: row.version, tags: row.tags });
    expect((await query('SELECT id FROM memory_tombstones WHERE id = $1', [row.id])).rows).toEqual([]);
  });

  it('keeps pending mind-owned records out of global approval and rejection', async () => {
    const row = await memoryDB.createMemory({ type: 'fact', content: 'Pending example.', sourceAgentId: 'cos-persistent-mind', status: 'pending_approval' });
    const conflict = { status: 409, code: 'MIND_MEMORY_OWNED_BY_MIND' };
    await expect(memoryDB.approveMemory(row.id)).rejects.toMatchObject(conflict);
    await expect(memoryDB.rejectMemory(row.id)).rejects.toMatchObject(conflict);
    expect(await memoryDB.peekMemory(row.id)).toMatchObject({ status: 'pending_approval', content: row.content });
  });

  it.each(['mind:core-identity', 'mind:chosen-name'])('retains %s even for authorized mind changes', async tag => {
    const row = await memoryDB.createMemory({ type: 'fact', content: 'Synthetic identity.', sourceAgentId: 'cos-persistent-mind', tags: [tag] });
    const conflict = { status: 409, code: 'MEMORY_PROTECTED' };
    await expect(memoryDB.updateMemory(row.id, { tags: [] }, MIND_MEMORY_AUTHORITY)).rejects.toMatchObject(conflict);
    await expect(memoryDB.archiveMemory(row.id, { authority: MIND_MEMORY_AUTHORITY })).rejects.toMatchObject(conflict);
    expect(await memoryDB.peekMemory(row.id)).toMatchObject({ status: 'active', tags: [tag] });
  });

  it('locks current pending records throughout approval publication and omits retired records', async () => {
    const pending = await memoryDB.createMemory({ type: 'fact', content: 'Original preview.', status: 'pending_approval' }, VEC_A);
    const active = await memoryDB.createMemory({ type: 'fact', content: 'Active memory.' });
    await memoryDB.updateMemory(pending.id, { content: 'Current preview.' });

    await memoryDB.withPendingMemories([active.id, pending.id], async records => {
      expect(records).toMatchObject([{ id: pending.id, content: 'Current preview.', embedding: null }]);
      // A second connection cannot acquire the lock that DELETE requires.
      await expect(withTransaction(client =>
        client.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE NOWAIT', [pending.id])
      )).rejects.toMatchObject({ code: '55P03' });
    });

    await memoryDB.purgeMemory(pending.id);
    await memoryDB.withPendingMemories([pending.id], records => expect(records).toEqual([]));
  });

  it('removes persisted purge notifications and decrements pending approval once', async () => {
    const { addNotification } = await import('../notifications.js');
    const updateAgent = vi.fn();
    registerLateBoundService('cosAgentLifecycle', () => ({
      getAgent: async () => ({ memoryExtraction: { pendingApproval: 2 } }),
      updateAgent,
    }));
    const sourceAgentId = '00000000-0000-4000-8000-00000000aa01';
    const memory = await memoryDB.createMemory({
      type: 'fact', content: 'Synthetic pending memory.', status: 'pending_approval', sourceAgentId
    });
    const matching = await addNotification({
      type: 'memory_approval', title: 'Approval', description: memory.content, metadata: { memoryId: memory.id }
    });
    const unrelated = await addNotification({ type: 'info', title: 'Unrelated' });

    await memoryDB.purgeMemory(memory.id);
    await memoryDB.purgeMemory(memory.id);

    const { notifications } = JSON.parse(await readFile(join(tempRoot, 'notifications.json'), 'utf8'));
    expect(notifications.map(item => item.id)).toContain(unrelated.id);
    expect(notifications.map(item => item.id)).not.toContain(matching.id);
    expect(await memoryDB.peekMemory(memory.id)).toBeNull();
    expect(updateAgent).toHaveBeenCalledExactlyOnceWith(sourceAgentId, {
      memoryExtraction: { pendingApproval: 1 }
    });
  });

  it('approves and rejects pending memories, and rejects the transition from any other status', async () => {
    const pending = await memoryDB.createMemory({ type: 'fact', content: 'Awaiting review.', status: 'pending_approval' });
    const approved = await memoryDB.approveMemory(pending.id);
    expect(approved.success).toBe(true);
    expect(approved.memory.status).toBe('active');
    expect(await statusOf(pending.id)).toBe('active');

    // Already active — not a pending record anymore.
    expect(await memoryDB.approveMemory(pending.id)).toEqual({ success: false, error: 'Memory is not pending approval' });

    const doomed = await memoryDB.createMemory({ type: 'fact', content: 'Reject me.', status: 'pending_approval' });
    expect(await memoryDB.rejectMemory(doomed.id)).toEqual({ success: true, id: doomed.id });
    // Rejection preserves the record and reason for inspection.
    expect(await memoryDB.peekMemory(doomed.id)).toMatchObject({ status: 'archived', archiveReason: 'Rejected' });

    expect(await memoryDB.approveMemory('00000000-0000-4000-8000-00000000dead')).toEqual({ success: false, error: 'Memory not found' });
    expect(await memoryDB.rejectMemory('00000000-0000-4000-8000-00000000dead')).toEqual({ success: false, error: 'Memory not found' });
  });
});

// ---------------------------------------------------------------------------
// Listing / filtering
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('memoryDB listing filters (#3447)', () => {
  let brainFact;
  let studioPreference;
  let archivedFact;

  beforeAll(async () => {
    if (!dbReady) return;
    await resetMemories();
    brainFact = await memoryDB.createMemory({
      type: 'fact', content: 'Brain fact.', category: 'science',
      tags: ['astronomy'], importance: 0.9, sourceAgentId: 'persistent-mind', sourceAppId: 'brain',
    });
    studioPreference = await memoryDB.createMemory({
      type: 'preference', content: 'Studio preference.', category: 'style',
      tags: ['art'], importance: 0.4, sourceAppId: 'studio',
    });
    archivedFact = await memoryDB.createMemory({
      type: 'fact', content: 'Archived fact.', category: 'science', status: 'archived',
    });
  });

  it('defaults to active-only and returns lightweight metadata rows', async () => {
    const { total, memories } = await memoryDB.getMemories();
    expect(total).toBe(2);
    expect(memories.map((m) => m.id).sort()).toEqual([brainFact.id, studioPreference.id].sort());
    // rowToMeta is deliberately narrow — no content/embedding on list rows.
    expect(Object.keys(memories[0]).sort()).toEqual(
      ['category', 'createdAt', 'id', 'importance', 'sourceAgentId', 'sourceAppId', 'status', 'summary', 'tags', 'type'],
    );
  });

  it('filters by status, type, category, tags and app', async () => {
    expect((await memoryDB.getMemories({ status: 'archived' })).memories.map((m) => m.id)).toEqual([archivedFact.id]);
    expect((await memoryDB.getMemories({ types: ['preference'] })).memories.map((m) => m.id)).toEqual([studioPreference.id]);
    expect((await memoryDB.getMemories({ categories: ['science'] })).memories.map((m) => m.id)).toEqual([brainFact.id]);
    expect((await memoryDB.getMemories({ tags: ['art'] })).memories.map((m) => m.id)).toEqual([studioPreference.id]);
    expect((await memoryDB.getMemories({ appId: 'brain' })).memories.map((m) => m.id)).toEqual([brainFact.id]);
    expect((await memoryDB.getMemories({ appId: '__not_brain' })).memories.map((m) => m.id)).toEqual([studioPreference.id]);
    expect((await memoryDB.getMemories({ sourceAgentId: 'persistent-mind' })).memories.map((m) => m.id)).toEqual([brainFact.id]);
  });

  it('filters by source task, skips the count, and batches peek and access', async () => {
    const matched = await memoryDB.createMemory({
      type: 'fact', content: 'Turn fact.', category: 'science', sourceTaskId: 'turn-batch', sourceAgentId: 'persistent-mind',
    }, VEC_A);
    const other = await memoryDB.createMemory({
      type: 'fact', content: 'Other turn.', category: 'science', sourceTaskId: 'turn-other',
    });
    const original = pg.Client.prototype.query;
    const sqls = [];
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function queryObserver(...args) {
      if (typeof args[0] === 'string') sqls.push(args[0]);
      return original.apply(this, args);
    });
    try {
      const page = await memoryDB.getMemories({ sourceTaskId: 'turn-batch', includeCount: false, limit: 10 });
      expect(page.total).toBeNull();
      expect(page.memories.map((memory) => memory.id)).toEqual([matched.id]);
      expect(await memoryDB.peekMemories([])).toEqual([]);
      const peeked = await memoryDB.peekMemories([other.id, matched.id, matched.id, 'not-a-uuid']);
      expect(peeked.map((memory) => memory.id)).toEqual([other.id, matched.id]);
      expect(peeked.every((memory) => memory.embedding == null)).toBe(true);
      expect(peeked[1].content).toBe('Turn fact.');
      const withEmbedding = await memoryDB.peekMemories([matched.id], { includeEmbedding: true });
      expect(withEmbedding[0].embedding).toEqual(VEC_A);
      expect(await memoryDB.recordMemoryAccess([matched.id, other.id, 'not-a-uuid'])).toBe(2);
      expect((await memoryDB.peekMemory(matched.id)).accessCount).toBe(1);
      expect((await memoryDB.peekMemory(other.id)).accessCount).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(sqls.some((sql) => sql.includes('COUNT(*)') && sql.includes('source_task_id'))).toBe(false);
    const peeks = sqls.filter((sql) => sql.includes('ANY($1::uuid[])') && sql.startsWith('SELECT'));
    expect(peeks).toHaveLength(2);
    expect(peeks[0]).not.toMatch(/(?<![_])embedding(?![_])/);
    expect(peeks[1]).toMatch(/(?<![_])embedding(?![_])/);
    expect(sqls.filter((sql) => sql.startsWith('UPDATE memories SET access_count'))).toHaveLength(1);
    await query('DELETE FROM memories WHERE id = ANY($1::uuid[])', [[matched.id, other.id]]);
  });

  it('breaks timestamp ties by id so offset pages have stable membership', async () => {
    const idOrder = [brainFact.id, studioPreference.id].sort();
    await query('UPDATE memories SET created_at = $1 WHERE id = ANY($2::uuid[])',
      [brainFact.createdAt, idOrder]);

    const first = await memoryDB.getMemories({ limit: 1 });
    const second = await memoryDB.getMemories({ limit: 1, offset: 1 });
    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
    expect([...first.memories, ...second.memories].map(memory => memory.id)).toEqual(idOrder);
  });

  it('sorts and paginates while reporting the unpaginated total', async () => {
    const page = await memoryDB.getMemories({ sortBy: 'importance', sortOrder: 'desc', limit: 1 });
    expect(page.total).toBe(2);
    expect(page.memories).toHaveLength(1);
    expect(page.memories[0].id).toBe(brainFact.id);

    const next = await memoryDB.getMemories({ sortBy: 'importance', sortOrder: 'desc', limit: 1, offset: 1 });
    expect(next.memories[0].id).toBe(studioPreference.id);
  });

  it('skips the COUNT scan when includeCount is false and reports total as unknown', async () => {
    const spy = vi.spyOn(dbConnection, 'query');
    try {
      const page = await memoryDB.getMemories({ includeCount: false, limit: 1 });
      expect(page.total).toBeNull();
      expect(page.memories).toHaveLength(1);
      expect(spy.mock.calls.filter(([sql]) => String(sql).includes('COUNT'))).toHaveLength(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('countMemories applies the same filters without fetching rows', async () => {
    expect(await memoryDB.countMemories()).toBe(2);
    expect(await memoryDB.countMemories({ types: ['fact'] })).toBe(1);
    expect(await memoryDB.countMemories({ status: 'archived' })).toBe(1);
  });

  it('reports aggregate stats, categories, tags and the timeline', async () => {
    const stats = await memoryDB.getStats();
    expect(stats.total).toBe(3);
    expect(stats.active).toBe(2);
    expect(stats.archived).toBe(1);
    expect(stats.byType).toEqual({ fact: 2, preference: 1 });
    expect(stats.byCategory).toEqual({ science: 2, style: 1 });

    expect(await memoryDB.getCategories()).toEqual(
      expect.arrayContaining([{ name: 'science', count: 1 }, { name: 'style', count: 1 }]),
    );
    expect(await memoryDB.getTags()).toEqual(
      expect.arrayContaining([{ name: 'astronomy', count: 1 }, { name: 'art', count: 1 }]),
    );

    const timeline = await memoryDB.getTimeline();
    const day = new Date().toISOString().split('T')[0];
    expect(timeline[day].map((m) => m.id).sort()).toEqual([brainFact.id, studioPreference.id].sort());

    expect(await memoryDB.rebuildBM25Index()).toEqual({ rebuilt: true, documents: 2 });
    expect(await memoryDB.getBM25Stats()).toEqual({ documentCount: 2, backend: 'postgresql-tsvector' });
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('stored memory search lexemes', () => {
  it('upgrades populated legacy tables idempotently and retires their expression index', async () => {
    await withTransaction(async (client) => {
      // A transaction-local shadow exercises the old layout without altering
      // the shared test schema (or depending on which migrations CI applied).
      await client.query('SET LOCAL search_path = pg_temp');
      await client.query(`CREATE TEMP TABLE memories (
        id integer PRIMARY KEY, content text NOT NULL, summary text
      ) ON COMMIT DROP`);
      await client.query("INSERT INTO memories VALUES (1, 'river otters', NULL), (2, '', 'quasar')");
      await client.query(`CREATE INDEX idx_memories_fts ON memories USING gin (
        to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, ''))
      )`);
      await upgradeMemorySearch(client);
      await upgradeMemorySearch(client);

      const { rows } = await client.query(`SELECT id, search_tsv::text AS lexemes,
        search_tsv = to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, '')) AS unchanged
        FROM memories ORDER BY id`);
      expect(rows).toEqual([
        { id: 1, lexemes: "'otter':2 'river':1", unchanged: true },
        { id: 2, lexemes: "'quasar':1", unchanged: true },
      ]);
      const indexes = await client.query(`SELECT relname FROM pg_class
        WHERE relnamespace = pg_my_temp_schema() AND relkind = 'i' ORDER BY relname`);
      expect(indexes.rows.map(row => row.relname)).toEqual(['idx_memories_search_tsv', 'memories_pkey']);
    });
  });

  it('preserves text ranking and filters while refreshing lexemes after content and summary edits', async () => {
    await resetMemories();
    const strongest = await memoryDB.createMemory({ type: 'fact', content: 'Otter otter otter.', summary: 'Otter', sourceAppId: 'brain' });
    const weaker = await memoryDB.createMemory({ type: 'preference', content: 'An otter beside the river.', summary: 'River', sourceAppId: 'studio' });
    await memoryDB.createMemory({ type: 'fact', content: 'Otter otter otter otter.', status: 'archived' });

    const legacy = await query(`SELECT id FROM memories WHERE status = 'active'
      AND to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, '')) @@ websearch_to_tsquery('english', 'otters')
      ORDER BY ts_rank(to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, '')),
        websearch_to_tsquery('english', 'otters')) DESC`);
    const searched = await memoryDB.hybridSearchMemories('otters', null);
    expect(legacy.rows.map(row => row.id)).toEqual([strongest.id, weaker.id]);
    expect(searched.memories.map(row => row.id)).toEqual(legacy.rows.map(row => row.id));
    expect(searched.memories.map(row => row.ftsRank)).toEqual([1, 2]);
    const scoped = await memoryDB.hybridSearchMemories('otters', null, { appId: '__not_brain', types: ['preference'], limit: 1 });
    expect(scoped.memories.map(row => row.id)).toEqual([weaker.id]);

    await memoryDB.updateMemory(strongest.id, { content: 'Lighthouse.', summary: 'Coast' });
    expect((await memoryDB.hybridSearchMemories('otter', null)).memories.map(row => row.id)).toEqual([weaker.id]);
    expect((await memoryDB.hybridSearchMemories('lighthouse', null)).memories.map(row => row.id)).toEqual([strongest.id]);
    await memoryDB.updateMemory(strongest.id, { summary: 'Aurora' });
    expect((await memoryDB.hybridSearchMemories('aurora', null)).memories.map(row => row.id)).toEqual([strongest.id]);
    expect((await memoryDB.hybridSearchMemories('coast', null)).memories).toEqual([]);
  });

  it('scopes to the owner before the cap and matches conversational text by term coverage', async () => {
    await resetMemories();
    for (let i = 0; i < 12; i += 1) {
      await memoryDB.createMemory({ type: 'fact', content: 'Zebra zebra migration migration.', sourceAgentId: 'other-agent' });
    }
    const owner = 'example-mind';
    const covering = await memoryDB.createMemory({ type: 'fact', content: 'A long note where the zebra migration window is decided among many other unrelated words.', sourceAgentId: owner });
    const repeated = await memoryDB.createMemory({ type: 'fact', content: 'Migration migration migration migration.', sourceAgentId: owner });
    await memoryDB.createMemory({ type: 'fact', content: 'Zebra migration window, archived.', sourceAgentId: owner, status: 'archived' });

    const message = 'What about the zebra migration window?';
    // Default websearch semantics require every term, so they stay unchanged for other callers.
    const allTerms = await memoryDB.hybridSearchMemories('zebra migration window', null, { sourceAgentId: owner });
    expect(allTerms.memories.map(row => row.id)).toEqual([covering.id]);
    expect(allTerms.memories[0].sourceAgentId).toBe(owner);

    const anyTerm = await memoryDB.hybridSearchMemories(message, null, { sourceAgentId: owner, lexicalMatch: 'any', limit: 1 });
    expect(anyTerm.memories.map(row => row.id)).toEqual([covering.id]);
    const uncapped = await memoryDB.hybridSearchMemories(message, null, { sourceAgentId: owner, lexicalMatch: 'any' });
    expect(uncapped.memories.map(row => row.id)).toEqual([covering.id, repeated.id]);

    expect((await memoryDB.hybridSearchMemories('the and of', null, { sourceAgentId: owner, lexicalMatch: 'any' })).memories).toEqual([]);
    expect((await memoryDB.hybridSearchMemories('zebra', null, { sourceAgentId: 'nobody', lexicalMatch: 'any' })).memories).toEqual([]);
  });
});

describe.skipIf(!runDb)('memoryDB prompt audience filtering', () => {
  it('excludes owner and tag matches from list and rankers while preserving owned recall', async () => {
    await resetMemories();
    const common = { type: 'fact', content: 'Sample observatory notes.' };
    const shared = await memoryDB.createMemory(common, VEC_NEAR_A);
    // Legacy memories may have neither provenance nor tags.
    await query('UPDATE memories SET tags = NULL WHERE id = $1', [shared.id]);
    const owned = await memoryDB.createMemory({ ...common, importance: 1, sourceAgentId: 'cos-persistent-mind' }, VEC_A);
    for (const tag of ['mind:chosen-name', 'mind:core-identity', 'mind:important', 'mind:continuation-note']) {
      await memoryDB.createMemory({ ...common, importance: 1, tags: [tag] }, VEC_A);
    }
    await memoryDB.createMemory({ ...common, status: 'pending_approval', tags: ['mind:core-identity'] }, VEC_A);
    const pending = await memoryDB.createMemory({ ...common, status: 'pending_approval' }, VEC_A);

    const options = { excludePersistentMind: true, types: ['fact'], limit: 1 };
    expect(await memoryDB.countMemories(options)).toBe(1);
    expect((await memoryDB.getMemories({ ...options, sortBy: 'importance' })).memories.map(m => m.id)).toEqual([shared.id]);
    expect((await memoryDB.getMemories({ ...options, status: 'pending_approval' })).memories.map(m => m.id)).toEqual([pending.id]);
    expect((await memoryDB.searchMemories(VEC_A, options)).memories.map(m => m.id)).toEqual([shared.id]);
    const hybrid = await memoryDB.hybridSearchMemories('observatory', VEC_A, options);
    expect(hybrid.memories).toMatchObject([{ id: shared.id, searchMethod: 'hybrid' }]);
    const ownRecall = await memoryDB.hybridSearchMemories('observatory', null, { sourceAgentId: 'cos-persistent-mind' });
    expect(ownRecall.memories.map(m => m.id)).toEqual([owned.id]);
  });
});

describe.skipIf(!runDb)('memoryDB search pagination', () => {
  const content = 'Observatory notes from the mountain.';
  const sourceAppId = 'example-app';
  const eligibleIds = [];

  beforeAll(async () => {
    await resetMemories();
    await memoryDB.createMemory({ content, type: 'preference', sourceAppId }, VEC_A);
    await memoryDB.createMemory({ content, type: 'fact', sourceAppId: 'brain' }, VEC_A);
    await memoryDB.createMemory({ content, type: 'fact', sourceAppId, status: 'archived' }, VEC_A);
    for (let index = 0; index < 3; index += 1) {
      const { id } = await memoryDB.createMemory({ content, type: 'fact', sourceAppId }, VEC_NEAR_A);
      eligibleIds.push(id);
    }
    eligibleIds.sort();
  });

  it.each(['semantic', 'lexical'])('returns deterministic %s pages and counts all eligible hits', async mode => {
    const search = mode === 'semantic'
      ? options => memoryDB.searchMemories(VEC_A, options)
      : options => memoryDB.hybridSearchMemories('observatory unmatched', null, { ...options, lexicalMatch: 'any' });

    for (const offset of [0, 1, 2, 3, 1]) {
      const { total, memories } = await search({ types: ['fact'], appId: '__not_brain', limit: 1, offset });
      expect(total).toBe(3);
      expect(memories.map(hit => hit.id)).toEqual(eligibleIds.slice(offset, offset + 1));
      if (mode === 'lexical' && memories.length) {
        expect(memories[0]).toMatchObject({
          ftsRank: offset + 1, rrfScore: 0.4 / (61 + offset), searchMethod: 'fts',
        });
      }
    }
  });
});

describe.skipIf(!runDb)('memoryDB search (#3447)', () => {
  let quasar;      // VEC_A,      app 'brain'
  let zebrafish;   // VEC_NEAR_A, app 'studio'
  let pantry;      // VEC_FAR,    no app

  beforeAll(async () => {
    if (!dbReady) return;
    await resetMemories();
    quasar = await memoryDB.createMemory({
      type: 'fact', content: 'Quasar catalogue entries index distant luminous objects.',
      category: 'science', tags: ['astronomy'], importance: 0.8, sourceAppId: 'brain',
    }, VEC_A);
    zebrafish = await memoryDB.createMemory({
      type: 'preference', content: 'Zebrafish imagery is preferred for generated cover art.',
      category: 'style', tags: ['art'], importance: 0.6, sourceAppId: 'studio',
    }, VEC_NEAR_A);
    pantry = await memoryDB.createMemory({
      type: 'fact', content: 'Kitchen inventory notes for pantry restocking.',
      category: 'other', tags: ['home'], importance: 0.4,
    }, VEC_FAR);
    // Embedded but archived — must never surface in either search path.
    await memoryDB.createMemory({
      type: 'fact', content: 'Archived quasar duplicate.', status: 'archived',
    }, VEC_A);
  });

  it('ranks by pgvector cosine similarity above the relevance floor', async () => {
    const { total, memories } = await memoryDB.searchMemories(VEC_A);
    expect(total).toBe(2);
    expect(memories.map((m) => m.id)).toEqual([quasar.id, zebrafish.id]);
    expect(memories[0].similarity).toBeCloseTo(1, 5);
    expect(memories[1].similarity).toBeCloseTo(0.995, 3);
    // The orthogonal record is below the 0.7 default floor, and the archived one
    // is excluded by status regardless of its (identical) embedding.
    expect(memories.some((m) => m.id === pantry.id)).toBe(false);
  });

  it('applies type / tag / app filters on top of the vector floor', async () => {
    expect((await memoryDB.searchMemories(VEC_A, { types: ['preference'] })).memories.map((m) => m.id)).toEqual([zebrafish.id]);
    expect((await memoryDB.searchMemories(VEC_A, { categories: ['science'] })).memories.map((m) => m.id)).toEqual([quasar.id]);
    expect((await memoryDB.searchMemories(VEC_A, { tags: ['art'] })).memories.map((m) => m.id)).toEqual([zebrafish.id]);
    expect((await memoryDB.searchMemories(VEC_A, { appId: 'brain' })).memories.map((m) => m.id)).toEqual([quasar.id]);
    expect((await memoryDB.searchMemories(VEC_A, { appId: '__not_brain' })).memories.map((m) => m.id)).toEqual([zebrafish.id]);
    expect((await memoryDB.searchMemories(VEC_A, { limit: 1 })).memories).toHaveLength(1);
  });

  it('distinguishes a searched-and-empty result from a search that never ran', async () => {
    // "Never ran": no query embedding, so the function short-circuits before it
    // touches Postgres. The caller learns nothing about the corpus.
    const notFetched = await memoryDB.searchMemories(null);
    expect(notFetched).toEqual({ total: 0, memories: [] });

    // "Ran and matched nothing": VEC_HALFWAY sits at ~0.45/~0.53 similarity to
    // the two embedded actives — a real query, every candidate rejected by the
    // 0.7 floor. The result is an empty result SET (an array), not a nullish
    // "unknown", so a caller can cache it as a known-empty answer.
    const searchedEmpty = await memoryDB.searchMemories(VEC_HALFWAY);
    expect(searchedEmpty.memories).toBeInstanceOf(Array);
    expect(searchedEmpty).toEqual({ total: 0, memories: [] });

    // Control proving the empty above was the floor rejecting real candidates
    // rather than an unreachable index: same query, lower floor, rows come back.
    const lowered = await memoryDB.searchMemories(VEC_HALFWAY, { minRelevance: 0.4 });
    expect(lowered.memories.map((m) => m.id)).toEqual([zebrafish.id, quasar.id]);
  });

  it('fuses full-text and vector rankings, labelling each result with its method', async () => {
    const { total, memories } = await memoryDB.hybridSearchMemories('quasar', VEC_A);
    expect(total).toBe(2);

    const byId = Object.fromEntries(memories.map((m) => [m.id, m]));
    expect(byId[quasar.id].searchMethod).toBe('hybrid');
    expect(byId[quasar.id].ftsRank).toBe(1);
    expect(byId[quasar.id].vectorRank).toBe(1);
    expect(byId[zebrafish.id].searchMethod).toBe('vector');
    expect(byId[zebrafish.id].ftsRank).toBeNull();
    expect(byId[zebrafish.id].vectorRank).toBe(2);

    // RRF puts the doubly-ranked record first.
    expect(memories[0].id).toBe(quasar.id);
    expect(memories[0].rrfScore).toBeGreaterThan(memories[1].rrfScore);
  });

  it('degrades to a single ranker when only text or only an embedding is available', async () => {
    const textOnly = await memoryDB.hybridSearchMemories('zebrafish', null);
    expect(textOnly.memories.map((m) => m.id)).toEqual([zebrafish.id]);
    expect(textOnly.memories[0].searchMethod).toBe('fts');
    expect(textOnly.memories[0].vectorRank).toBeNull();

    const vectorOnly = await memoryDB.hybridSearchMemories(null, VEC_A);
    expect(vectorOnly.memories.map((m) => m.id).sort()).toEqual([quasar.id, zebrafish.id].sort());
    expect(vectorOnly.memories.every((m) => m.searchMethod === 'vector')).toBe(true);

    // App filters apply to both rankers.
    const scoped = await memoryDB.hybridSearchMemories('quasar', VEC_A, { appId: '__not_brain' });
    expect(scoped.memories.map((m) => m.id)).toEqual([zebrafish.id]);
  });

  it('distinguishes a hybrid search with nothing to search on from one that matched nothing', async () => {
    // Neither ranker has an input — no query is issued at all.
    expect(await memoryDB.hybridSearchMemories(null, null)).toEqual({ total: 0, memories: [] });

    // Both rankers ran against the corpus and agreed on nothing: an unseen word
    // and an embedding orthogonal to every stored vector.
    const searchedEmpty = await memoryDB.hybridSearchMemories('xylophonic', VEC_UNSEEN);
    expect(searchedEmpty.memories).toBeInstanceOf(Array);
    expect(searchedEmpty).toEqual({ total: 0, memories: [] });

    // Control: the same corpus does answer a term it actually contains.
    expect((await memoryDB.hybridSearchMemories('pantry', VEC_UNSEEN)).memories.map((m) => m.id)).toEqual([pantry.id]);
  });

  it('runs the FTS and pgvector rankers concurrently when both inputs are present', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const spy = vi.spyOn(dbConnection, 'query').mockImplementation(async (...args) => {
      const sql = String(args[0]);
      const hybrid = sql.includes('search_tsv') || sql.includes('<=>');
      if (hybrid) {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
      }
      try {
        return await originalQuery(...args);
      } finally {
        if (hybrid) inflight -= 1;
      }
    });
    try {
      const fused = await memoryDB.hybridSearchMemories('quasar', VEC_A);
      expect(fused.memories[0].id).toBe(quasar.id);
      expect(maxInflight).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

});

describe.skipIf(!runDb)('getRelevantMemories query budget (#17602)', () => {
  it('hydrates one task with at most six SQL statements and bumps access only for kept rows', async () => {
    process.env.MEMORY_BACKEND = 'postgres';
    const { getRelevantMemories } = await import('./memoryRetriever.js');
    await getRelevantMemories({ description: 'warmup' });

    await resetMemories();
    const short = 'Quasar telescope fact.';
    const keptTokens = Math.ceil(short.length / 4);
    const dropped = 'y'.repeat((keptTokens + 8) * 4);
    const kept = await memoryDB.createMemory({
      type: 'fact', content: short, category: 'other', importance: 0.4,
    }, VEC_A);
    const preference = await memoryDB.createMemory({
      type: 'preference', content: dropped, category: 'style', importance: 0.99,
    });
    const codebase = await memoryDB.createMemory({
      type: 'fact', content: dropped, category: 'codebase', importance: 0.95, sourceAppId: 'studio',
    });
    const linked = await memoryDB.createMemory({ type: 'fact', content: 'Linked detail.' });
    await memoryDB.linkMemories(kept.id, linked.id);

    let inflight = 0;
    let maxInflight = 0;
    const spy = vi.spyOn(dbConnection, 'query').mockImplementation(async (...args) => {
      const sql = String(args[0]);
      const hybrid = sql.includes('search_tsv') || sql.includes('<=>');
      if (hybrid) {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
      }
      try {
        return await originalQuery(...args);
      } finally {
        if (hybrid) inflight -= 1;
      }
    });
    try {
      const selected = await getRelevantMemories({
        description: 'quasar telescope',
        metadata: { app: 'studio' },
      }, { maxTokens: keptTokens });
      expect(selected.map(memory => memory.id)).toEqual([kept.id]);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(6);
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      const sql = spy.mock.calls.map(([text]) => String(text));
      expect(sql.some(text => text.includes('COUNT'))).toBe(false);
      expect(sql.some(text => text.includes('memory_links'))).toBe(false);
      expect(sql.some(text => text.includes('SELECT *'))).toBe(false);
      expect(sql.filter(text => text.includes('search_tsv'))).toHaveLength(1);
      expect(sql.filter(text => text.includes('<=>'))).toHaveLength(1);
      expect(sql.filter(text => text.includes('access_count = access_count + 1'))).toHaveLength(1);
      const peekSql = sql.find(text => text.includes('FROM memories WHERE id = ANY'));
      expect(peekSql).toBeTruthy();
      expect(peekSql).not.toMatch(/(?<![_])embedding(?![_])/);
      expect(maxInflight).toBe(2);
      const update = spy.mock.calls.find(([text]) => String(text).includes('access_count = access_count + 1'));
      expect(update[1][0]).toEqual([kept.id]);
    } finally {
      spy.mockRestore();
    }

    expect((await memoryDB.peekMemory(kept.id)).accessCount).toBe(1);
    expect((await memoryDB.peekMemory(preference.id)).accessCount).toBe(0);
    expect((await memoryDB.peekMemory(codebase.id)).accessCount).toBe(0);
    const detail = await memoryDB.getMemory(kept.id);
    expect(detail.relatedMemories).toEqual([linked.id]);
    expect(detail.embedding).toHaveLength(DIM);
    const peeked = await memoryDB.peekMemories([kept.id, preference.id]);
    expect(peeked).toHaveLength(2);
    expect(peeked.every(memory => memory.embedding === null && memory.relatedMemories === undefined)).toBe(true);
    expect(await memoryDB.peekMemories([])).toEqual([]);
    expect(await memoryDB.recordMemoryAccess([])).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Consolidation
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('memoryDB consolidateMemories (#3447)', () => {
  let keeper;   // importance 0.9, VEC_A
  let duplicate; // importance 0.3, VEC_NEAR_A (≈0.995 similar to keeper)
  let lone;      // importance 0.5, orthogonal

  beforeAll(async () => {
    if (!dbReady) return;
    await resetMemories();
    keeper = await memoryDB.createMemory({ type: 'fact', content: 'Canonical statement.', importance: 0.9 }, VEC_A);
    duplicate = await memoryDB.createMemory({ type: 'fact', content: 'Canonical statement, restated.', importance: 0.3 }, VEC_NEAR_A);
    lone = await memoryDB.createMemory({ type: 'fact', content: 'Nothing like the others.', importance: 0.5 }, VEC_FAR);
  });

  it('reports clusters without mutating anything on a dry run', async () => {
    const report = await memoryDB.consolidateMemories(0.9, true);
    expect(report.dryRun).toBe(true);
    expect(report.clustersFound).toBe(1);
    expect(report.memoriesAffected).toBe(2);
    expect(report.clusters[0].map((c) => c.id).sort()).toEqual([keeper.id, duplicate.id].sort());
    expect(report.clusters[0].every((c) => typeof c.summary === 'string')).toBe(true);

    // Dry run must leave every record active.
    expect(await statusOf(keeper.id)).toBe('active');
    expect(await statusOf(duplicate.id)).toBe('active');
  });

  it('finds nothing when the threshold is above the pair similarity', async () => {
    // The pair sits at ≈0.995; 0.999 excludes it.
    expect(await memoryDB.consolidateMemories(0.999, true)).toMatchObject({ clustersFound: 0, memoriesAffected: 0 });
    expect(await memoryDB.consolidateMemories(0.999)).toEqual({ merged: 0, clusters: 0 });
  });

  it('archives every cluster member except the highest-importance one', async () => {
    expect(await memoryDB.consolidateMemories(0.9)).toEqual({ merged: 1, clusters: 1 });

    expect(await statusOf(keeper.id)).toBe('active');
    expect(await statusOf(duplicate.id)).toBe('archived');
    expect((await memoryDB.getMemory(duplicate.id)).supersededBy).toEqual([keeper.id]);
    expect((await memoryDB.peekMemory(duplicate.id)).archiveReason).toBe('Consolidated duplicate');
    const links = await query("SELECT source_id, target_id FROM memory_links WHERE link_type = 'supersedes'");
    expect(links.rows).toEqual([{ source_id: keeper.id, target_id: duplicate.id }]);

    // A memory with no near neighbour is never part of a cluster.
    expect(await statusOf(lone.id)).toBe('active');

    // Idempotent: the survivor no longer has an active duplicate to merge with.
    expect(await memoryDB.consolidateMemories(0.9)).toEqual({ merged: 0, clusters: 0 });
  });
});

// ---------------------------------------------------------------------------
// Manual maintenance
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('memoryDB maintenance boundaries (#3447)', () => {
  it('keeps protected identity and important records through consolidation and expiration', async () => {
    await resetMemories();
    const input = { type: 'fact', content: 'Stable identity.', importance: 0.1, expiresAt: new Date(Date.now() - 60_000).toISOString() };
    const core = await memoryDB.createMemory({ ...input, tags: ['mind:core-identity'] }, axis(0));
    const important = await memoryDB.createMemory({ ...input, tags: ['mind:important'] }, axis(0));
    const ordinary = await memoryDB.createMemory({ ...input, tags: [] }, axis(0));
    const owned = await memoryDB.createMemory({ ...input, sourceAgentId: 'cos-persistent-mind' }, axis(0));
    for (const memory of [core, important, owned, ordinary]) await backdate(memory.id, 400);
    await memoryDB.consolidateMemories(0.9);
    await memoryDB.clearExpired();
    expect(await statusOf(owned.id)).toBe('active');
    expect(await statusOf(core.id)).toBe('active');
    expect(await statusOf(important.id)).toBe('active');
    expect(await statusOf(ordinary.id)).not.toBe('active');
    expect((await memoryDB.peekMemory(core.id)).tags).toEqual(['mind:core-identity']);
  });

  it('expires memories whose expiresAt has passed, leaving future and unset ones alone', async () => {
    await resetMemories();
    const past = await memoryDB.createMemory({
      type: 'fact', content: 'Short lived.', expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const future = await memoryDB.createMemory({
      type: 'fact', content: 'Still valid.', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const never = await memoryDB.createMemory({ type: 'fact', content: 'No expiry.' });

    expect(await memoryDB.clearExpired()).toEqual({ cleared: 1 });
    expect(await statusOf(past.id)).toBe('expired');
    expect(await statusOf(future.id)).toBe('active');
    expect(await statusOf(never.id)).toBe('active');
  });
});

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

describe.skipIf(!runDb)('memoryDB getGraphData (#3447)', () => {
  let hub;      // VEC_A
  let spoke;    // VEC_FAR, explicitly linked to hub
  let neighbour; // VEC_NEAR_A, similar to hub by embedding only

  beforeAll(async () => {
    if (!dbReady) return;
    await resetMemories();
    hub = await memoryDB.createMemory({ type: 'fact', content: 'Hub note.', category: 'science', importance: 0.8 }, VEC_A);
    spoke = await memoryDB.createMemory({ type: 'task', content: 'Spoke note.', category: 'work', importance: 0.5 }, VEC_FAR);
    neighbour = await memoryDB.createMemory({ type: 'fact', content: 'Neighbour note.', category: 'science', importance: 0.6 }, VEC_NEAR_A);
    await memoryDB.createMemory({ type: 'fact', content: 'Archived note.', status: 'archived' }, VEC_A);
    await memoryDB.linkMemories(hub.id, spoke.id);
  });

  it('returns active nodes with a fixed shape and excludes archived records', async () => {
    const { nodes } = await memoryDB.getGraphData();
    expect(nodes.map((n) => n.id).sort()).toEqual([hub.id, spoke.id, neighbour.id].sort());
    expect(Object.keys(nodes[0]).sort()).toEqual(['category', 'id', 'importance', 'summary', 'type']);

    const hubNode = nodes.find((n) => n.id === hub.id);
    expect(hubNode).toEqual({ id: hub.id, type: 'fact', category: 'science', summary: 'Hub note.', importance: 0.8 });
  });

  it('emits one edge per pair — a bidirectional link collapses, and similarity edges do not duplicate it', async () => {
    const { edges } = await memoryDB.getGraphData();
    expect(edges).toHaveLength(2);

    const key = (e) => [e.source, e.target].sort().join('-');
    const byPair = Object.fromEntries(edges.map((e) => [key(e), e]));

    const linked = byPair[[hub.id, spoke.id].sort().join('-')];
    expect(linked.type).toBe('linked');
    expect(linked.weight).toBe(1.0);

    // hub↔neighbour is ≈0.995 similar — above the 0.8 similarity-edge cut-off.
    const similar = byPair[[hub.id, neighbour.id].sort().join('-')];
    expect(similar.type).toBe('similar');
    expect(similar.weight).toBeCloseTo(0.995, 3);

    // spoke is orthogonal to both, so it gets no similarity edge on top of its
    // explicit link.
    expect(byPair[[spoke.id, neighbour.id].sort().join('-')]).toBeUndefined();
  });
});

// Observe real graph statements on their pool connection; do not replace SQL
// results. This also checks settings immediately after COMMIT/ROLLBACK, before
// that same connection is released.
function observeGraph({ afterNodes, afterSnapshot, beforeSimilarity, embeddedCount, failSimilarity = false, explain = false } = {}) {
  const original = pg.Client.prototype.query;
  const observation = { statements: [], settings: null, restored: null, directed: [], plan: null };
  const graphClients = new Set();
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (...args) {
    const sql = args[0];
    if (typeof sql === 'string' && sql.startsWith('SET TRANSACTION ISOLATION LEVEL')) graphClients.add(this);
    if (!graphClients.has(this) || typeof sql !== 'string') return original.apply(this, args);
    observation.statements.push(sql);
    return (async () => {
      if (sql.includes('CROSS JOIN LATERAL')) {
        await beforeSimilarity?.();
        observation.settings = (await original.call(this, `SELECT
          current_setting('work_mem') AS work_mem,
          current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS read_only`)).rows[0];
        if (failSimilarity) await original.call(this, 'SELECT 1 / 0');
        // The real statement and parameters, planned inside the same snapshot.
        if (explain) observation.plan = (await original.call(this, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args[1])).rows[0]['QUERY PLAN'][0].Plan;
      }
      const result = await original.apply(this, args);
      if (sql.includes('SELECT id, type, category, summary, importance')) await afterNodes?.();
      if (sql.includes('count(embedding)')) {
        await afterSnapshot?.();
        // Exercise both query shapes at the byte boundary on a small real
        // fixture, avoiding hundreds of millions of distances in CI.
        if (embeddedCount !== undefined) result.rows[0].embedded_count = String(embeddedCount);
      }
      if (sql.includes('CROSS JOIN LATERAL')) observation.directed = result.rows;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        graphClients.delete(this);
        observation.restored = (await original.call(this, `SELECT
          current_setting('work_mem') AS work_mem,
          current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS read_only`)).rows[0];
      }
      return result;
    })();
  });
  return { observation, restore: () => spy.mockRestore() };
}

const similarityQueries = probe => probe.observation.statements.filter(sql => sql.includes('CROSS JOIN LATERAL'));

// The pre-optimization query is the compatibility oracle, including its
// intentionally unspecified choice among equal-distance cutoff candidates.
const legacyGraphSimilarity = `
  SELECT a.id AS source_id, b.id AS target_id,
         1 - (a.embedding <=> b.embedding) AS similarity
  FROM memories a
  CROSS JOIN LATERAL (
    SELECT id, embedding FROM memories
    WHERE id != a.id AND embedding IS NOT NULL AND status = 'active'
    ORDER BY embedding <=> a.embedding LIMIT 3
  ) b
  WHERE a.embedding IS NOT NULL AND a.status = 'active'
    AND 1 - (a.embedding <=> b.embedding) >= 0.8
`;

const sortedDirected = rows => [...rows].sort((a, b) =>
  a.source_id.localeCompare(b.source_id) || a.target_id.localeCompare(b.target_id));

const undirected = rows => {
  const edges = new Map();
  for (const row of rows) {
    edges.set([row.source_id, row.target_id].sort().join('/'), row.similarity);
  }
  return [...edges].sort(([a], [b]) => a.localeCompare(b));
};

async function seedGraphVectors(count, runQuery = query) {
  // Synthetic full-dimensional float32 vectors; no live records. The row
  // offset breaks the modulo formula's 997-row repetition (and cutoff ties).
  await runQuery(`
    INSERT INTO memories (id, type, content, summary, embedding)
    SELECT md5(i::text)::uuid, 'fact', 'Synthetic graph fixture', 'Synthetic graph fixture',
      ARRAY(SELECT ((i * 17 + j * 31) % 997)::real / 997 + i::real / 10000
            FROM generate_series(1, $2::int) j)::vector
    FROM generate_series(1, $1::int) i
  `, [count, DIM]);
}

describe.skipIf(!runDb)('memoryDB bounded graph snapshot (#9526)', () => {
  beforeEach(resetMemories);

  it('returns an empty graph, and retains null-vector nodes without similarity edges', async () => {
    expect(await memoryDB.getGraphData()).toEqual({ nodes: [], edges: [] });
    const note = await memoryDB.createMemory({ type: 'fact', content: 'No embedding.' });
    const graph = await memoryDB.getGraphData();
    expect(graph.nodes.map(n => n.id)).toEqual([note.id]);
    expect(graph.edges).toEqual([]);
  });

  it('preserves exact vector values, top-three weights, threshold and explicit-link precedence', async () => {
    await seedGraphVectors(12);
    const nullNode = await memoryDB.createMemory({ type: 'fact', content: 'No vector.' });
    const archived = await memoryDB.createMemory({ type: 'fact', content: 'Archived.', status: 'archived' }, VEC_A);
    const distant = await memoryDB.createMemory({ type: 'fact', content: 'Orthogonal.' }, VEC_UNSEEN);
    // The oracle must use the old exact scan, not an approximate HNSW plan
    // selected from statistics/dead index entries left by another DB test.
    const legacy = await withTransaction(async client => {
      await client.query('SET LOCAL enable_indexscan = off');
      return (await client.query(legacyGraphSimilarity)).rows;
    });
    expect(legacy.length).toBeGreaterThan(3);
    expect(legacy.some(r => [nullNode.id, archived.id, distant.id].includes(r.target_id))).toBe(false);
    const { source_id: source, target_id: target } = legacy[0];
    await memoryDB.linkMemories(source, target);
    await memoryDB.linkMemories(source, archived.id);
    const roundTrip = await query(`SELECT bool_and(embedding = embedding::real[]::vector) AS identical
      FROM memories WHERE embedding IS NOT NULL`);
    expect(roundTrip.rows[0].identical).toBe(true);
    const probe = observeGraph();
    try {
      const graph = await memoryDB.getGraphData();
      expect(sortedDirected(probe.observation.directed)).toEqual(sortedDirected(legacy));
      expect(graph.nodes).toHaveLength(14);
      expect(graph.nodes.some(n => n.id === archived.id)).toBe(false);
      expect(graph.nodes.every(n => Object.keys(n).sort().join() === 'category,id,importance,summary,type')).toBe(true);
      const expected = new Map(undirected(legacy));
      expected.set([source, target].sort().join('/'), 1);
      expect(graph.edges).toHaveLength(expected.size);
      for (const edge of graph.edges) {
        expect(edge.source).not.toBe(edge.target);
        const key = [edge.source, edge.target].sort().join('/');
        expect(edge.weight).toBe(expected.get(key));
        expect(edge.type).toBe(key === [source, target].sort().join('/') ? 'linked' : 'similar');
      }
    } finally {
      probe.restore();
    }
  });

  const budgetRows = Math.floor(64 * 1024 ** 2 / (DIM * Float32Array.BYTES_PER_ELEMENT));

  it('materializes all 2,049 active embeddings beyond the former cutoff', async () => {
    await seedGraphVectors(2049);
    const probe = observeGraph();
    try {
      const graph = await memoryDB.getGraphData();
      expect(graph.nodes).toHaveLength(2049);
      expect(similarityQueries(probe)[0]).toContain('AS MATERIALIZED');
      expect(probe.observation.settings.work_mem).toBe('64MB');
      expect(graph.edges.length).toBeGreaterThan(0);
    } finally {
      probe.restore();
    }
  }, 30000);

  it.each([budgetRows, budgetRows + 1])('selects the query shape for %i embedded rows', async count => {
    await seedGraphVectors(12);
    const probe = observeGraph({ embeddedCount: count });
    try {
      const graph = await memoryDB.getGraphData();
      expect(graph.nodes).toHaveLength(12);
      expect(similarityQueries(probe)[0].includes('AS MATERIALIZED')).toBe(count === budgetRows);
      expect(probe.observation.statements.some(sql => sql.includes('SET LOCAL work_mem'))).toBe(count === budgetRows);
      expect(graph.edges).toHaveLength(undirected(probe.observation.directed).length);
    } finally {
      probe.restore();
    }
  });

  it('reuses similarity across reads while reading explicit links anew', async () => {
    const first = await memoryDB.createMemory({ type: 'fact', content: 'First fixture.' }, VEC_A);
    const second = await memoryDB.createMemory({ type: 'fact', content: 'Second fixture.' }, VEC_NEAR_A);
    const probe = observeGraph();
    try {
      const cold = await memoryDB.getGraphData();
      expect(cold.edges).toEqual([expect.objectContaining({ type: 'similar' })]);
      expect(await memoryDB.getGraphData()).toEqual(cold);
      await memoryDB.linkMemories(first.id, second.id);
      expect((await memoryDB.getGraphData()).edges).toEqual([expect.objectContaining({ type: 'linked' })]);
      await query('DELETE FROM memory_links WHERE source_id = $1 OR target_id = $1', [first.id]);
      expect(await memoryDB.getGraphData()).toEqual(cold);
      expect(similarityQueries(probe)).toHaveLength(1);
    } finally {
      probe.restore();
    }
  });

  it('recomputes after insert, archive, re-embedding and purge', async () => {
    // An unrelated future timestamp keeps MAX(updated_at) unchanged across
    // re-embedding, as can happen after federation.
    await query(`INSERT INTO memories (type, content, updated_at)
      VALUES ('fact', 'Future clock fixture', NOW() + INTERVAL '1 day')`);
    const first = await memoryDB.createMemory({ type: 'fact', content: 'First fixture.' }, VEC_A);
    const probe = observeGraph();
    try {
      expect((await memoryDB.getGraphData()).edges).toHaveLength(0);
      const second = await memoryDB.createMemory({ type: 'fact', content: 'Second fixture.' }, VEC_A);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(1);
      const third = await memoryDB.createMemory({ type: 'fact', content: 'Third fixture.' }, VEC_A);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(3);
      await memoryDB.archiveMemory(third.id);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(1);
      await memoryDB.updateMemoryEmbedding(second.id, VEC_FAR);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(0);
      await memoryDB.updateMemoryEmbedding(second.id, VEC_A);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(1);
      await memoryDB.purgeMemory(first.id);
      expect((await memoryDB.getGraphData()).edges).toHaveLength(0);
      expect(similarityQueries(probe)).toHaveLength(7);
    } finally {
      probe.restore();
    }
  });

  it('shares one neighbour query between overlapping full and scoped reads', async () => {
    await seedGraphVectors(12);
    const scopeIds = (await query('SELECT id FROM memories ORDER BY id LIMIT 6')).rows.map(row => row.id);
    const scope = new Set(scopeIds);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let snapshots = 0;
    const probe = observeGraph({
      afterSnapshot: () => {
        if (++snapshots === 3) release.resolve();
      },
      beforeSimilarity: () => {
        started.resolve();
        return release.promise;
      },
    });
    try {
      const first = memoryDB.getGraphData();
      await Promise.race([started.promise, first]);
      const [cold, overlapping, scoped] = await Promise.all([
        first,
        memoryDB.getGraphData(),
        memoryDB.getGraphData({ sourceIds: scopeIds }),
      ]);
      expect(cold.edges.length).toBeGreaterThan(0);
      expect(overlapping).toEqual(cold);
      expect(graphShape(scoped)).toEqual(filteredGraph(cold, scope));
      expect(similarityQueries(probe)).toHaveLength(1);
    } finally {
      release.resolve();
      probe.restore();
    }
  });

  it('keeps concurrent inserts outside the admitted snapshot and restores connection settings', async () => {
    await query(`INSERT INTO memories (id, type, content, summary, embedding)
      SELECT md5(i::text)::uuid, 'fact', 'Snapshot fixture', 'Snapshot fixture',
        CASE WHEN i = 1 THEN $1::vector ELSE NULL END
      FROM generate_series(1, 2048) i`, [JSON.stringify(VEC_A)]);
    const before = (await query(`SELECT current_setting('work_mem') AS work_mem,
      current_setting('transaction_isolation') AS isolation,
      current_setting('transaction_read_only') AS read_only`)).rows[0];
    let inserted;
    const probe = observeGraph({ afterNodes: async () => {
      inserted = await memoryDB.createMemory({ type: 'fact', content: 'Concurrent insert.' }, VEC_A);
      const first = (await query('SELECT id FROM memories WHERE id != $1 LIMIT 1', [inserted.id])).rows[0];
      await memoryDB.linkMemories(first.id, inserted.id);
    } });
    try {
      const graph = await memoryDB.getGraphData();
      expect(graph.nodes).toHaveLength(2048);
      expect(graph.edges).toEqual([]);
      expect(probe.observation.settings).toEqual({ work_mem: '64MB', isolation: 'repeatable read', read_only: 'on' });
      expect(probe.observation.restored).toEqual(before);
      expect((await query("SELECT count(*)::int AS count FROM memories WHERE status = 'active'")).rows[0].count).toBe(2049);
    } finally {
      probe.restore();
    }
    expect((await memoryDB.getGraphData()).nodes).toHaveLength(2049);
  });

  it('rolls back a failed similarity statement and allows a retry with restored settings', async () => {
    await seedGraphVectors(12);
    const before = (await query(`SELECT current_setting('work_mem') AS work_mem,
      current_setting('transaction_isolation') AS isolation,
      current_setting('transaction_read_only') AS read_only`)).rows[0];
    const probe = observeGraph({ failSimilarity: true });
    try {
      await expect(memoryDB.getGraphData()).rejects.toThrow('division by zero');
      expect(probe.observation.statements).toContain('ROLLBACK');
      expect(probe.observation.restored).toEqual(before);
    } finally {
      probe.restore();
    }
    expect((await memoryDB.getGraphData()).edges.length).toBeGreaterThan(0);
  });

  // Explicit opt-in experiment: no machine-dependent timing assertions.
  it.skipIf(!process.env.MEMORY_GRAPH_BENCHMARK)('compares stored-vector EXPLAIN plans at 512 and 1024 rows', async () => {
    await seedGraphVectors(12);
    const probe = observeGraph();
    let optimized;
    try {
      await memoryDB.getGraphData();
      optimized = probe.observation.statements.find(sql => sql.includes('CROSS JOIN LATERAL'));
    } finally {
      probe.restore();
    }
    for (const count of [512, 1024]) {
      await withTransaction(async client => {
        // Match the issue's controlled exact-scan fixture. The production table
        // has an HNSW index whose approximate plan can mask the storage cost.
        await client.query(`CREATE TEMP TABLE memories (
          id uuid, type text, content text, summary text,
          embedding vector(${DIM}), status text DEFAULT 'active'
        ) ON COMMIT DROP`);
        await seedGraphVectors(count, client.query.bind(client));
        await client.query('ANALYZE memories');
        await client.query("SET LOCAL work_mem = '64MB'");
        const cutoffs = await client.query(`
          WITH active_embeddings AS MATERIALIZED (
            SELECT id, embedding::real[]::vector AS embedding FROM memories
          )
          SELECT count(*)::int AS ties FROM active_embeddings a
          CROSS JOIN LATERAL (
            SELECT array_agg(distance ORDER BY distance) AS distances FROM (
              SELECT embedding <=> a.embedding AS distance FROM active_embeddings
              WHERE id != a.id ORDER BY distance LIMIT 4
            ) nearest
          ) b WHERE b.distances[3] = b.distances[4]
        `);
        expect(cutoffs.rows[0].ties).toBe(0);
        const oldRows = (await client.query(legacyGraphSimilarity)).rows;
        const newRows = (await client.query(optimized)).rows;
        expect(sortedDirected(newRows)).toEqual(sortedDirected(oldRows));
        for (const [strategy, sql] of [['legacy', legacyGraphSimilarity], ['unpacked', optimized]]) {
          const result = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql);
          const plan = result.rows[0]['QUERY PLAN'][0];
          const root = plan.Plan;
          if (strategy === 'unpacked') {
            expect(root['Temp Read Blocks']).toBe(0);
            expect(root['Temp Written Blocks']).toBe(0);
          }
          console.log(`Graph fixture rows=${count} strategy=${strategy} ms=${plan['Execution Time']} sharedHits=${root['Shared Hit Blocks']} localHits=${root['Local Hit Blocks']} tempRead=${root['Temp Read Blocks']} tempWritten=${root['Temp Written Blocks']} directed=${newRows.length}`);
        }
      });
    }
  }, 60000);
});

// #10953: Brain graph reads pass the memory ids bridged to visible Brain nodes.
// Scoped output must equal the full graph filtered to those endpoints.
const planNodes = (node) => [node, ...(node.Plans ?? []).flatMap(planNodes)];
const graphKey = (e) => `${[e.source, e.target].sort().join('/')}:${e.type}:${e.linkType ?? ''}:${e.weight}`;
const filteredGraph = (graph, scope) => ({
  nodes: graph.nodes.filter(n => scope.has(n.id)).map(n => n.id).sort(),
  edges: graph.edges.filter(e => scope.has(e.source) && scope.has(e.target)).map(graphKey).sort(),
});
const graphShape = (graph) => ({ nodes: graph.nodes.map(n => n.id).sort(), edges: graph.edges.map(graphKey).sort() });

describe.skipIf(!runDb)('memoryDB scoped graph sources (#10953)', () => {
  beforeEach(resetMemories);

  it('keeps an out-of-scope neighbour in its global top-three slot, link precedence and archived rules', async () => {
    // m1's global top three are m2, m3, m5 (m3/m5 out of scope); in-scope m4 is
    // fourth, and m4's own top three are m6–m8. Restricting candidates before
    // LIMIT 3 would promote m4 and invent an m1–m4 edge.
    const vec = (x, y = 0, z = 0) => { const v = axis(0); v[1] = x; v[2] = y; v[3] = z; return v; };
    const make = (name, embedding, status) => memoryDB.createMemory({ type: 'fact', content: `Scope ${name}.`, status }, embedding);
    const m1 = await make('m1', vec(0));
    const m2 = await make('m2', vec(0.1));
    const m3 = await make('m3', vec(0.15));
    const m5 = await make('m5', vec(0, 0.2));
    const m4 = await make('m4', vec(0, 0, 0.45));
    const m6 = await make('m6', vec(0, 0, 0.5));
    await make('m7', vec(0, 0, 0.55));
    await make('m8', vec(0, 0, 0.6));
    const gone = await make('archived', vec(0.05), 'archived');
    const unembedded = await memoryDB.createMemory({ type: 'fact', content: 'Scope no vector.' });
    await memoryDB.linkMemories(m1.id, m2.id);                                // precedence over similar
    await memoryDB.linkMemories(m4.id, m2.id, { linkType: 'supersedes' });   // directed orientation
    await memoryDB.linkMemories(m4.id, unembedded.id);                       // in-scope null vector
    await memoryDB.linkMemories(m4.id, m6.id);                               // out-of-scope endpoint
    await memoryDB.linkMemories(m1.id, gone.id);                             // archived endpoint

    const scope = new Set([m1.id, m2.id, m4.id, unembedded.id, gone.id]);
    const full = await memoryDB.getGraphData();
    const scoped = await memoryDB.getGraphData({ sourceIds: [...scope].map(id => id.toUpperCase()).concat('not-a-uuid') });
    expect(graphShape(scoped)).toEqual(filteredGraph(full, scope));
    expect(scoped.nodes.some(n => n.id === gone.id)).toBe(false);

    const pair = (a, b) => scoped.edges.filter(e => [e.source, e.target].sort().join('/') === [a.id, b.id].sort().join('/'));
    expect(pair(m1, m2)).toEqual([expect.objectContaining({ type: 'linked', linkType: 'related' })]);
    expect(pair(m1, m4)).toEqual([]);
    expect(pair(m2, m4).find(e => e.linkType === 'supersedes')).toMatchObject({ source: m4.id, target: m2.id });
    expect(pair(m4, unembedded)).toHaveLength(1);
    expect(full.edges.some(e => [e.source, e.target].includes(m3.id) || [e.source, e.target].includes(m5.id))).toBe(true);

    // Empty scope never reaches the database; absent scope is the full graph.
    const probe = observeGraph();
    try {
      expect(await memoryDB.getGraphData({ sourceIds: [] })).toEqual({ nodes: [], edges: [] });
      expect(await memoryDB.getGraphData({ sourceIds: ['not-a-uuid'] })).toEqual({ nodes: [], edges: [] });
      expect(probe.observation.statements).toEqual([]);
    } finally {
      probe.restore();
    }
    expect(graphShape(await memoryDB.getGraphData({}))).toEqual(graphShape(full));
    await expect(memoryDB.getGraphData({ sourceIds: 'nope' })).rejects.toThrow(TypeError);
  });

  it('scores only scoped sources on a cold read and reuses scoped or full coverage', async () => {
    await seedGraphVectors(40);
    const scopeIds = (await query('SELECT md5(i::text)::uuid::text AS id FROM generate_series(1, 10) i')).rows.map(r => r.id);
    const scope = new Set(scopeIds);
    const legacy = await withTransaction(async client => {
      await client.query('SET LOCAL enable_indexscan = off');
      return (await client.query(`${legacyGraphSimilarity}
        AND a.id = ANY($1::uuid[]) AND b.id = ANY($1::uuid[])`, [scopeIds])).rows;
    });
    expect(legacy.length).toBeGreaterThan(0);

    const probe = observeGraph({ explain: true });
    try {
      const cold = await memoryDB.getGraphData({ sourceIds: scopeIds });
      expect(cold.edges.map(graphKey).sort()).toEqual(
        undirected(legacy).map(([pair, weight]) => `${pair}:similar::${weight}`));
      expect(planNodes(probe.observation.plan).find(node => node['Node Type'] === 'Limit')['Actual Loops']).toBe(scope.size);
      expect(probe.observation.plan['Temp Written Blocks']).toBe(0);
      expect(probe.observation.plan['Temp Read Blocks']).toBe(0);
      expect(await memoryDB.getGraphData({ sourceIds: [...scopeIds].reverse() })).toEqual(cold);
      expect(similarityQueries(probe)).toHaveLength(1);
      const full = await memoryDB.getGraphData();
      expect(graphShape(cold)).toEqual(filteredGraph(full, scope));
      expect(graphShape(await memoryDB.getGraphData({ sourceIds: scopeIds }))).toEqual(graphShape(cold));
      expect(similarityQueries(probe)).toHaveLength(2);
    } finally {
      probe.restore();
    }
  });

  it('materializes a scoped graph when unembedded rows put the active count above the byte budget', async () => {
    const count = Math.floor(64 * 1024 ** 2 / (DIM * Float32Array.BYTES_PER_ELEMENT)) + 1;
    // The six embedded nodes and two unembedded nodes are in scope.
    await query(`INSERT INTO memories (id, type, content, summary, embedding)
      SELECT md5(i::text)::uuid, 'fact', 'Boundary fixture', 'Boundary fixture',
        CASE WHEN i <= 6 THEN $2::vector ELSE NULL END
      FROM generate_series(1, $1::int) i`, [count, JSON.stringify(VEC_A)]);
    const scopeIds = (await query('SELECT md5(i::text)::uuid::text AS id FROM generate_series(1, 8) i')).rows.map(r => r.id);
    const probe = observeGraph();
    try {
      const graph = await memoryDB.getGraphData({ sourceIds: scopeIds });
      expect(graph.nodes.map(n => n.id).sort()).toEqual([...scopeIds].sort());
      expect(probe.observation.statements.some(sql => sql.includes('AS MATERIALIZED'))).toBe(true);
      expect(probe.observation.settings.work_mem).toBe('64MB');
      expect(probe.observation.directed).toHaveLength(18);
      const bySource = Map.groupBy(probe.observation.directed, row => row.source_id);
      expect(bySource.size).toBe(6);
      for (const [source, neighbors] of bySource) {
        expect(new Set(neighbors.map(n => n.target_id)).size).toBe(3);
        expect(neighbors.every(n => n.target_id !== source && n.similarity === 1)).toBe(true);
      }
      expect(graph.edges).toHaveLength(undirected(probe.observation.directed).length);
      expect(graph.edges.every(e => e.type === 'similar' && e.weight === 1)).toBe(true);
    } finally {
      probe.restore();
    }
  }, 30000);
});

describe.skipIf(!runDb)('memory history and stale-write contract (#10494)', () => {
  beforeEach(resetMemories);

  it('retains exact earlier texts, permits deliberate clears and ignores operational updates', async () => {
    const first = await memoryDB.createMemory({ type: 'fact', content: 'First text', summary: 'First', tags: ['a'] }, VEC_A);
    expect(first.version).toBe(1);
    const second = await memoryDB.updateMemory(first.id, {
      content: 'Second text', summary: '', expectedVersion: 1, changeReason: 'Correction', changedBy: 'test-agent'
    });
    expect(second).toMatchObject({ version: 2, summary: '' });
    const third = await memoryDB.updateMemory(first.id, { type: 'decision', category: 'workflow', tags: ['b'], expectedVersion: 2 });
    expect(third.version).toBe(3);
    expect(await memoryDB.getMemoryVersion(first.id, 1)).toMatchObject({
      content: 'First text', summary: 'First', type: 'fact', tags: ['a'], changedBy: 'test-agent', changeReason: 'Correction'
    });
    expect(await memoryDB.getMemoryVersion(first.id, 2)).toMatchObject({ content: 'Second text', summary: '', tags: ['a'] });
    expect(await memoryDB.getMemoryVersion(first.id, 3)).toMatchObject({ content: 'Second text', type: 'decision' });
    expect(await memoryDB.getMemoryVersion(first.id, 99)).toBeNull();
    await memoryDB.getMemory(first.id);
    await memoryDB.updateMemoryEmbedding(first.id, VEC_FAR);
    await memoryDB.updateMemory(first.id, { importance: 0.7, content: 'Second text', summary: '', tags: ['b'] });
    expect((await memoryDB.peekMemory(first.id)).version).toBe(3);
    expect((await memoryDB.getMemoryVersions(first.id)).map(row => row.version)).toEqual([2, 1]);
    expect((await memoryDB.getMemoryVersions(first.id, { limit: 1, offset: 1 })).map(row => row.version)).toEqual([1]);
  });

  it('serializes competing guarded writers and rolls back history with failed link edits', async () => {
    const first = await memoryDB.createMemory({ type: 'fact', content: 'Original' });
    const results = await Promise.allSettled([
      memoryDB.updateMemory(first.id, { content: 'Edit A', expectedVersion: 1 }),
      memoryDB.updateMemory(first.id, { content: 'Edit B', expectedVersion: 1 })
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected').reason).toMatchObject({ status: 409 });
    expect((await memoryDB.peekMemory(first.id)).version).toBe(2);
    await expect(memoryDB.updateMemory(first.id, {
      content: 'Must roll back', relatedMemories: ['00000000-0000-4000-8000-00000000dead']
    })).rejects.toThrow();
    expect((await memoryDB.peekMemory(first.id)).version).toBe(2);
    expect(await memoryDB.getMemoryVersions(first.id)).toHaveLength(1);
    await memoryDB.purgeMemory(first.id);
    expect(await memoryDB.getMemoryVersions(first.id)).toEqual([]);
  });

  it('archives with replacement atomically and legacy relation edits preserve supersedes', async () => {
    const old = await memoryDB.createMemory({ type: 'fact', content: 'Old' });
    const replacement = await memoryDB.createMemory({ type: 'fact', content: 'New' });
    await expect(memoryDB.archiveMemory(old.id, { supersededBy: '00000000-0000-4000-8000-00000000dead' })).rejects.toMatchObject({ status: 404 });
    expect(await statusOf(old.id)).toBe('active');
    await memoryDB.archiveMemory(old.id, { reason: 'Corrected', supersededBy: replacement.id });
    await memoryDB.updateMemory(replacement.id, { relatedMemories: [] });
    expect(await memoryDB.getMemory(old.id)).toMatchObject({ status: 'archived', archiveReason: 'Corrected', supersededBy: [replacement.id] });
    expect(await memoryDB.getMemoryVersions(old.id)).toEqual([]);
  });

  it('upgrades idempotently without rewriting existing content or manufacturing history', async () => {
    const original = await memoryDB.createMemory({ type: 'fact', content: 'Keep me' });
    const { up } = await import('../../scripts/db-migrations/014-memory-version-history.js');
    await withTransaction(up);
    await withTransaction(up);
    expect(await memoryDB.peekMemory(original.id)).toMatchObject({ content: 'Keep me', version: 1 });
    expect(await memoryDB.getMemoryVersions(original.id)).toEqual([]);
  });
});


describe.skipIf(!runDb)('durable brain memory identity (#11007)', () => {
  beforeEach(async () => {
    await query('DELETE FROM brain_memory_links');
    await resetMemories();
  });

  const data = { type: 'fact', content: 'Example brain project', sourceAppId: 'brain', category: 'project' };

  it('retries after a lost map save and serializes overlapping first writes', async () => {
    // There is deliberately no file save between these independent calls.
    const results = await Promise.all([
      memoryDB.upsertBrainMemory('projects:example', data, VEC_A),
      memoryDB.upsertBrainMemory('projects:example', data, VEC_A),
    ]);
    expect(results[0].id).toBe(results[1].id);
    const retry = await memoryDB.upsertBrainMemory('projects:example', { ...data, content: 'Updated example' });
    expect(retry.id).toBe(results[0].id);
    expect((await memoryDB.getMemories({ appId: 'brain' })).total).toBe(1);
    expect(await memoryDB.getBrainMemoryLinks()).toEqual({ 'projects:example': retry.id });
    expect((await memoryDB.getMemoryVersions(retry.id)).length).toBe(1);
  });

  it('reuses a legacy row, ignores a stale cache, and heals a purged target', async () => {
    const legacy = await memoryDB.createMemory(data, VEC_A);
    await expect(memoryDB.getBrainMemoryLinks({}, { recover: true }))
      .rejects.toThrow('no durable links exist yet');
    expect(await memoryDB.getBrainMemoryLinks({ 'projects:example': legacy.id }, { readOnly: true })).toEqual({
      'projects:example': legacy.id,
    });
    expect((await query('SELECT * FROM brain_memory_links')).rows).toEqual([]);
    expect(await memoryDB.getBrainMemoryLinks({ 'projects:example': legacy.id })).toEqual({
      'projects:example': legacy.id,
    });
    const saved = await memoryDB.upsertBrainMemory('projects:example', data);
    expect(saved.id).toBe(legacy.id);
    await memoryDB.purgeMemory(saved.id);
    expect(await memoryDB.getBrainMemoryLinks({ 'projects:example': saved.id })).toEqual({});
    const healed = await memoryDB.upsertBrainMemory('projects:example', data, VEC_A, saved.id);
    expect(healed.id).not.toBe(saved.id);
    expect(await memoryDB.getBrainMemoryLinks({ 'projects:example': saved.id })).toEqual({
      'projects:example': healed.id,
    });
    expect((await memoryDB.getMemories({ appId: 'brain' })).total).toBe(1);
  });

  it('rolls back the reserved link when the memory insert fails', async () => {
    await expect(memoryDB.upsertBrainMemory('projects:example', { ...data, type: 'invalid-type-exceeding-column-length' }))
      .rejects.toThrow();
    expect((await query('SELECT * FROM brain_memory_links')).rows).toEqual([]);
    expect((await memoryDB.getMemories({ appId: 'brain' })).total).toBe(0);
  });

  afterAll(async () => { await query('DELETE FROM brain_memory_links'); });
});

describe.skipIf(!runDb)('mind memory review transactions', () => {
  const provenance = { mindId: 'cos-persistent-mind', turnId: 'synthetic-turn', providerId: 'synthetic-provider', model: 'synthetic-model' };
  const seed = (fields = {}) => memoryDB.createMemory({ type: 'observation', content: 'Synthetic observation.', sourceAgentId: provenance.mindId, ...fields });
  const review = (source, verdict, extra = {}) => memoryDB.reviewMindMemory({ memoryId: source.id, expectedVersion: source.version, verdict, ...extra }, provenance);
  beforeEach(async () => { await query('DELETE FROM memories'); });

  it('atomically learns once, exposes provenance and preserves the source until an explicit archive', async () => {
    const source = await seed();
    await review(source, 'defer', { rationale: 'Uncertain; do not archive yet.' });
    expect(await memoryDB.peekMemory(source.id)).toMatchObject({ status: 'active', content: source.content, importance: source.importance, accessCount: 0, updatedAt: source.updatedAt });
    const [a, b] = await Promise.all([review(source, 'learn', { lesson: 'Synthetic lesson' }), review(source, 'learn', { lesson: 'Synthetic lesson' })]);
    expect(a.review.lessonId).toBe(b.review.lessonId);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    expect(a.review).toMatchObject({ ...provenance, expectedVersion: source.version });
    const links = await query("SELECT * FROM memory_links WHERE source_id = $1 AND target_id = $2 AND link_type = 'derived-from'", [a.review.lessonId, source.id]);
    expect(links.rows).toHaveLength(1);
    expect(await memoryDB.peekMemory(a.review.lessonId)).toMatchObject({ type: 'learning', sourceAgentId: provenance.mindId, sourceTaskId: provenance.turnId });
    expect(await memoryDB.peekMemory(source.id)).toMatchObject({ content: source.content, status: 'active', version: source.version, lastReview: { outcomes: { learn: a.review } } });
    await review(source, 'archive', { rationale: 'Details retired explicitly.' });
    expect(await review(source, 'archive', { rationale: 'Details retired explicitly.' })).toMatchObject({ duplicate: true });
    expect((await memoryDB.peekMemory(source.id)).status).toBe('archived');
    expect((await memoryDB.getMemories({ sourceAgentId: provenance.mindId })).total).toBe(1);
    expect((await query('SELECT COUNT(*)::int AS count FROM memories')).rows[0].count).toBe(2);
    const corrected = await memoryDB.updateMemory(source.id, { content: 'Corrected source', status: 'active' }, MIND_MEMORY_AUTHORITY);
    await review(corrected, 'keep');
    expect((await memoryDB.peekMemory(a.review.lessonId)).reviewOrigin).toMatchObject({ sourceId: source.id, sourceVersion: source.version, ...provenance });
    await memoryDB.updateMemory(a.review.lessonId, { reviewOrigin: { sourceId: 'spoofed' } }, MIND_MEMORY_AUTHORITY);
    expect((await memoryDB.peekMemory(a.review.lessonId)).reviewOrigin.sourceId).toBe(source.id);
  });

  it('rejects a correction/protection committed while the review waits on the source lock', async () => {
    const source = await seed();
    let pending;
    await withTransaction(async client => {
      await client.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [source.id]);
      pending = review(source, 'learn', { lesson: 'Must not be persisted' });
      // Attach a handler before releasing the transaction so rejection is owned.
      pending.catch(() => {});
      await client.query("UPDATE memories SET content = 'Corrected synthetic observation', tags = ARRAY['mind:important'] WHERE id = $1", [source.id]);
    });
    await expect(pending).rejects.toMatchObject({ code: 'MEMORY_VERSION_CONFLICT' });
    const corrected = await memoryDB.peekMemory(source.id);
    await expect(review(corrected, 'archive')).rejects.toMatchObject({ code: 'MEMORY_PROTECTED' });
    const foreign = await seed({ sourceAgentId: 'another-agent' });
    await expect(review(foreign, 'keep')).rejects.toMatchObject({ status: 404 });
    expect((await memoryDB.getMemories()).total).toBe(2);
    expect((await memoryDB.getMemoryVersion(source.id, source.version)).content).toBe(source.content);
  });

  it('rolls back a lesson and review if the provenance link fails', async () => {
    const source = await seed();
    await query("ALTER TABLE memory_links ADD CONSTRAINT test_review_link_failure CHECK (note IS DISTINCT FROM 'synthetic-forced-link-failure') NOT VALID");
    try {
      await expect(review(source, 'learn', { lesson: 'Rolled back lesson', rationale: 'synthetic-forced-link-failure' })).rejects.toThrow();
      expect((await memoryDB.getMemories()).total).toBe(1);
      expect(await memoryDB.peekMemory(source.id)).toMatchObject({ status: 'active', lastReview: null, content: source.content });
    } finally {
      await query('ALTER TABLE memory_links DROP CONSTRAINT test_review_link_failure');
    }
  });
});

describe.skipIf(!runDb)('mind reflection selection', () => {
  beforeEach(resetMemories);

  it('uses the upgraded reflection index for the production query', async () => {
    const migration = await readFile(new URL(
      '../../scripts/db-migrations/035-rebuild-mind-memory-reflection-index.sql', import.meta.url,
    ), 'utf8');
    const mindId = 'cos-persistent-mind';
    await withTransaction(async (client) => {
      // Exercise an existing install in a shadow table without changing the shared schema.
      await client.query('SET LOCAL search_path = pg_temp, public');
      await client.query('CREATE TEMP TABLE memories (LIKE public.memories INCLUDING DEFAULTS INCLUDING GENERATED) ON COMMIT DROP');
      await client.query('CREATE INDEX idx_memories_created_at ON memories (created_at)');
      await client.query(`CREATE INDEX idx_memories_source_agent_active ON memories (source_agent_id, importance DESC)
        WHERE status = 'active' AND source_agent_id IS NOT NULL`);
      await installLegacyReflectionIndex(client);

      const { rows: [source] } = await client.query(`INSERT INTO memories
        (type, content, source_agent_id, created_at, importance, embedding)
        VALUES ('observation', 'Fading memory.', $1, NOW() - INTERVAL '200 days', 0.5, $2)
        RETURNING id`, [mindId, JSON.stringify(VEC_A)]);
      await client.query(`INSERT INTO memories (type, content, source_agent_id, created_at)
        SELECT 'fact', 'Recent mind memory.', $1, NOW() - INTERVAL '7 days' FROM generate_series(1, 512)
        UNION ALL
        SELECT 'fact', 'Unowned old memory.', NULL, NOW() - INTERVAL '200 days' FROM generate_series(1, 512)`, [mindId]);
      await client.query(migration);
      await client.query('ANALYZE memories');

      const spy = vi.spyOn(dbConnection, 'query').mockImplementation(async (sql, params) => {
        const { rows: [{ 'QUERY PLAN': [{ Plan }] }] } = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
        expect(Plan.Plans).toEqual([expect.objectContaining({ 'Index Name': 'idx_memories_mind_reflection' })]);
        const result = await client.query(sql, params);
        expect(result.fields.map(field => field.name)).not.toContain('search_tsv');
        return result;
      });
      try {
        expect(await memoryDB.selectMindMemoryForReview(mindId)).toMatchObject({
          id: source.id, importance: 0.5, embedding: null,
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('selects by idle time, ownership, protection, age and review state without writing', async () => {
    const mindId = 'cos-persistent-mind';
    const seed = (content, overrides) => memoryDB.createMemory({
      content, type: 'observation', importance: 0.5, sourceAgentId: mindId, ...overrides,
    });
    const source = await seed('Idle for 200 days.');
    const recent = await seed('Recently accessed.');
    const nearThreshold = await seed('Idle for 185 days.');
    const foreign = await seed('Owned by another agent.', { sourceAgentId: 'other-agent' });
    const protectedSource = await seed('Protected source.', { tags: ['mind:important'] });
    const young = await seed('Young source.', { importance: 0.1 });
    const ids = [source.id, recent.id, nearThreshold.id, foreign.id, protectedSource.id, young.id];
    for (const memory of [recent, nearThreshold, foreign, protectedSource]) await backdate(memory.id, 210);
    await backdate(source.id, 200);
    await backdate(young.id, 20);
    await query('UPDATE memories SET last_accessed = created_at WHERE id = $1', [source.id]);
    await query("UPDATE memories SET last_accessed = NOW() - INTERVAL '10 days' WHERE id = $1", [recent.id]);
    await query("UPDATE memories SET last_accessed = NOW() - INTERVAL '185 days' WHERE id = $1", [nearThreshold.id]);

    const readStoredState = async () => (await query(
      'SELECT id, status, importance, access_count, last_accessed, updated_at, sync_sequence FROM memories WHERE id = ANY($1) ORDER BY id',
      [ids],
    )).rows;
    const before = await readStoredState();
    expect(await memoryDB.selectMindMemoryForReview(mindId)).toMatchObject({ id: source.id, importance: 0.5, accessCount: 0 });
    expect(await readStoredState()).toEqual(before);

    await memoryDB.reviewMindMemory({ memoryId: source.id, expectedVersion: 1, verdict: 'keep' }, {
      mindId, turnId: 'synthetic-turn', providerId: 'example-provider', model: 'example-model',
    });
    expect(await memoryDB.selectMindMemoryForReview(mindId)).toBeNull();
    await query('UPDATE memories SET last_accessed = NULL WHERE id = $1', [source.id]);
    await memoryDB.updateMemory(source.id, { content: 'New source version' }, MIND_MEMORY_AUTHORITY);
    expect(await memoryDB.selectMindMemoryForReview(mindId)).toMatchObject({ id: source.id, version: 2, accessCount: 0 });
  });
});
