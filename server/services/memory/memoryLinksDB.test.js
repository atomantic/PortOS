import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/db.js', () => ({
  withTransaction: vi.fn()
}));

import { withTransaction } from '../../lib/db.js';
import { getGraphData } from './memoryLinksDB.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('memoryLinksDB getGraphData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('short-circuits empty sourceIds without opening a transaction', async () => {
    const result = await getGraphData({ sourceIds: [] });
    expect(result).toEqual({ nodes: [], edges: [], totalActive: 0 });
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('applies limit, types, and categories filters with importance and recency ordering and returns totalActive', async () => {
    const calls = [];
    withTransaction.mockImplementationOnce(async (work) => work({
      query: async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('SELECT id, type, category, summary, importance')) {
          return {
            rows: [
              { id: UUID_1, type: 'fact', category: 'eng', summary: 's1', importance: 0.9, total_active: 42 },
              { id: UUID_2, type: 'learning', category: 'eng', summary: 's2', importance: 0.7, total_active: 42 }
            ]
          };
        }
        if (sql.includes('FROM memory_links')) {
          return {
            rows: [{ source: UUID_1, target: UUID_2, link_type: 'related' }]
          };
        }
        if (sql.includes('count(embedding)')) {
          return {
            rows: [{ active_count: '42', embedded_count: '2', last_updated: '2026-01-01', relation_id: 1, revisions: 'rev-1' }]
          };
        }
        if (sql.includes('CROSS JOIN LATERAL')) {
          return {
            rows: [
              { source_id: UUID_1, target_id: UUID_2, similarity: '0.91' },
              { source_id: UUID_1, target_id: UUID_3, similarity: '0.88' }
            ]
          };
        }
        return { rows: [] };
      }
    }));

    const result = await getGraphData({ limit: 2, types: ['fact', 'learning'], categories: ['eng'] });

    expect(result.totalActive).toBe(42);
    expect(result.nodes.map(n => n.id)).toEqual([UUID_1, UUID_2]);
    // Explicit link takes precedence over similar edge on (UUID_1, UUID_2); out-of-limit UUID_3 is excluded.
    expect(result.edges).toEqual([
      { source: UUID_1, target: UUID_2, type: 'linked', linkType: 'related', weight: 1.0 }
    ]);

    const nodesCall = calls.find(c => c.sql.includes('SELECT id, type, category, summary, importance'));
    expect(nodesCall.sql).toContain('COUNT(*) OVER()::int AS total_active');
    expect(nodesCall.sql).toContain('ORDER BY importance DESC NULLS LAST, COALESCE(updated_at, created_at) DESC NULLS LAST LIMIT $3');
    expect(nodesCall.params).toEqual([['fact', 'learning'], ['eng'], 2]);

    const linksCall = calls.find(c => c.sql.includes('FROM memory_links'));
    expect(linksCall.params).toEqual([[UUID_1, UUID_2]]);
  });

  it('preserves unscoped sourceIds query without ORDER BY or LIMIT when limit is omitted', async () => {
    const calls = [];
    withTransaction.mockImplementationOnce(async (work) => work({
      query: async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('SELECT id, type, category, summary, importance')) {
          return {
            rows: [{ id: UUID_1, type: 'fact', category: 'eng', summary: 's1', importance: 0.5, total_active: 1 }]
          };
        }
        if (sql.includes('count(embedding)')) {
          return {
            rows: [{ active_count: '1', embedded_count: '0', last_updated: '2026-01-01', relation_id: 1, revisions: 'rev-2' }]
          };
        }
        return { rows: [] };
      }
    }));

    const result = await getGraphData({ sourceIds: [UUID_1.toUpperCase(), 'not-a-uuid'] });
    expect(result).toEqual({
      nodes: [{ id: UUID_1, type: 'fact', category: 'eng', summary: 's1', importance: 0.5 }],
      edges: [],
      totalActive: 1
    });

    const nodesCall = calls.find(c => c.sql.includes('SELECT id, type, category, summary, importance'));
    expect(nodesCall.sql).not.toContain('LIMIT');
    expect(nodesCall.params).toEqual([[UUID_1]]);
  });
});
