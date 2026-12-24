import { expect, it, vi } from 'vitest';
import { withTransaction } from '../../lib/db.js';
import { mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import * as memoryDB from './memoryDB.js';
import { createMemory, getMemories, hybridSearchMemories } from './memoryDB.js';

vi.mock('../../lib/db.js', async importOriginal => ({
  ...await importOriginal(),
  query: vi.fn(),
  withTransaction: vi.fn()
}));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());

it('logs database memory creation metadata without memory prose', async () => {
  const data = { type: 'fact', summary: 'Example private summary', content: 'Example private content' };
  withTransaction.mockImplementationOnce(work => work({
    query: async (_sql, [id, type, content, summary]) => ({
      rows: [{ id, type, content, summary, created_at: new Date(), updated_at: new Date() }]
    })
  }));

  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const memory = await createMemory(data);

    expect(log).toHaveBeenCalledWith(`🧠 Memory created: ${memory.id} (fact)`);
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/example private/i);
  } finally {
    log.mockRestore();
  }
});

it('reports the fused candidate count before truncating hybrid search results', async () => {
  const row = (id) => ({ id, type: 'fact', category: 'other', tags: [], summary: id, importance: 0.5, created_at: new Date(), status: 'active' });
  const rows = [row('one'), row('two'), row('three')];
  const { query: dbQuery } = await import('../../lib/db.js');
  dbQuery.mockImplementation(async () => ({ rows }));

  const result = await hybridSearchMemories('query', null, { limit: 2 });
  expect(result.memories).toHaveLength(2);
  expect(result.total).toBe(3);
});

it('selects and maps confidence on memory list rows, preserving 0 and normalizing absent values to null', async () => {
  const { query: dbQuery } = await import('../../lib/db.js');
  const now = new Date('2026-10-01T12:00:00.000Z');
  dbQuery.mockReset();
  dbQuery
    .mockResolvedValueOnce({ rows: [{ total: '3' }] })
    .mockResolvedValueOnce({
      rows: [
        { id: 'm1', type: 'fact', category: 'other', tags: [], summary: 's1', confidence: 0.78, importance: 0.5, created_at: now, status: 'pending_approval', source_app_id: null, source_agent_id: null },
        { id: 'm2', type: 'fact', category: 'other', tags: [], summary: 's2', confidence: 0, importance: 0.5, created_at: now, status: 'pending_approval', source_app_id: null, source_agent_id: null },
        { id: 'm3', type: 'fact', category: 'other', tags: [], summary: 's3', confidence: null, importance: 0.5, created_at: now, status: 'pending_approval', source_app_id: null, source_agent_id: null },
      ],
    });

  const result = await getMemories({ status: 'pending_approval' });
  expect(dbQuery.mock.calls[1][0]).toMatch(/SELECT\s+.*\bconfidence\b.*FROM\s+memories/is);
  expect(result.memories.map(m => [m.id, m.confidence])).toEqual([
    ['m1', 0.78],
    ['m2', 0],
    ['m3', null],
  ]);
});

it('preserves the complete public memoryDB API across its decomposed modules', () => {
  expect(Object.keys(memoryDB).sort()).toEqual([
    'adoptBrainMemoryLink', 'approveMemory', 'archiveMemory', 'countMemories', 'createMemory', 'getBrainMemoryLinks',
    'getGraphData', 'getMemories', 'getMemory', 'getMemoryIdsMissingEmbedding',
    'getMemoryVersion', 'getMemoryVersions', 'getStats', 'hybridSearchMemories',
    'invalidateCaches', 'listDailyLogDigestMemories', 'peekMemories', 'peekMemory', 'purgeMemory', 'recordMemoryAccess',
    'rejectMemory', 'removeDigestFromHistory', 'reviewMindMemory', 'searchMemories', 'selectMindMemoryForReview',
    'updateMemory', 'updateMemoryEmbedding', 'upsertBrainMemory',
  ]);
});
