import { beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../../lib/db.js';
import { searchMemories, hybridSearchMemories } from './memorySearchDB.js';

vi.mock('../../lib/db.js', async importOriginal => ({
  ...await importOriginal(),
  query: vi.fn()
}));

const VECTOR = [0.1, 0.2, 0.3];

// Every $N in the SQL must name a bind that exists, and every bind must be used.
function placeholderNumbers(sql) {
  return [...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
}

function expectAlignedPlaceholders(sql, params) {
  const numbers = new Set(placeholderNumbers(sql));
  expect([...numbers].sort((a, b) => a - b)).toEqual(Array.from({ length: params.length }, (_, i) => i + 1));
}

describe('memorySearchDB filters', () => {
  beforeEach(() => {
    query.mockReset();
    // The paged vector query reads a `total` row; hybrid rankers read candidate rows.
    query.mockImplementation(async sql => ({ rows: sql.includes('WITH hits') ? [{ total: '0', id: null }] : [] }));
  });

  it('searchMemories applies the shared filters after the vector and relevance binds', async () => {
    await searchMemories(VECTOR, {
      minRelevance: 0.8,
      limit: 5,
      offset: 0,
      tags: ['t1'],
      appId: '__not_brain',
      sourceAgentId: 'agent-x',
      sourceTaskId: 'task-1',
      excludePersistentMind: true,
    });

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("status = $3");
    expect(sql).toContain('tags && $4');
    expect(sql).toContain("(source_app_id IS NULL OR source_app_id != 'brain')");
    expect(sql).toContain('source_agent_id = $5');
    expect(sql).toContain('source_task_id = $6');
    expect(sql).toContain('source_agent_id IS DISTINCT FROM $7');
    expect(sql).toContain('tags && $8');
    expect(sql).toContain('LIMIT $9 OFFSET $10');
    expect(params).toEqual([
      expect.any(String), 0.8, 'active', ['t1'], 'agent-x', 'task-1', expect.any(String), expect.any(Array), 5, 0,
    ]);
    expectAlignedPlaceholders(sql, params);
  });

  it('searchMemories honors an explicit null sourceTaskId without binding a value', async () => {
    await searchMemories(VECTOR, { sourceTaskId: null });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('source_task_id IS NULL');
    expect(sql).not.toContain('source_task_id = $');
    expect(params).toEqual([expect.any(String), 0.7, 'active', 20, 0]);
    expectAlignedPlaceholders(sql, params);
  });

  it('hybridSearchMemories applies sourceAgentId, sourceTaskId, status and excludePersistentMind to both rankers', async () => {
    await hybridSearchMemories('needle', VECTOR, {
      sourceAgentId: 'agent-x',
      sourceTaskId: 'task-1',
      excludePersistentMind: true,
      limit: 10,
    });

    const ftsCall = query.mock.calls.find(([sql]) => sql.includes('search_tsv @@'));
    const vecCall = query.mock.calls.find(([sql]) => sql.includes('<=>') && !sql.includes('search_tsv @@'));
    expect(ftsCall).toBeDefined();
    expect(vecCall).toBeDefined();

    for (const [sql, params] of [ftsCall, vecCall]) {
      expect(sql).toContain('status = $1');
      expect(sql).toContain('source_agent_id = $2');
      expect(sql).toContain('source_task_id = $3');
      expect(sql).toContain('source_agent_id IS DISTINCT FROM $4');
      expect(sql).toContain('tags && $5');
      expect(params.slice(0, 5)).toEqual(['active', 'agent-x', 'task-1', expect.any(String), expect.any(Array)]);
      expectAlignedPlaceholders(sql, params);
    }

    // FTS binds the query text at $6; vector binds the embedding there instead.
    expect(ftsCall[0]).toContain('websearch_to_tsquery(\'english\', $6)');
    expect(ftsCall[1][5]).toBe('needle');
    expect(vecCall[0]).toContain('1 - (embedding <=> $6)');
    expect(vecCall[1][5]).toEqual(expect.any(String));
  });

  it('hybridSearchMemories keeps status active by default and honors an explicit status', async () => {
    await hybridSearchMemories('needle', null, { status: 'archived' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('status = $1');
    expect(params[0]).toBe('archived');
    expectAlignedPlaceholders(sql, params);
  });
});
