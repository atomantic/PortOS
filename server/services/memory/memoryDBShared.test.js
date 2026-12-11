import { describe, it, expect } from 'vitest';
import { MEMORY_META_COLUMNS, memoryMetaColumns, rowToMeta } from './memoryDBShared.js';
import { projectIndexMeta } from '../../lib/memoryQuery.js';

describe('memory list metadata', () => {
  it('rowToMeta returns the same keys as projectIndexMeta', () => {
    const row = { id: 'a', created_at: new Date(0), tags: [] };
    expect(Object.keys(rowToMeta(row)).sort()).toEqual(Object.keys(projectIndexMeta({})).sort());
  });

  it('selects every column rowToMeta reads, with optional prefix and agent omission', () => {
    expect(MEMORY_META_COLUMNS).toContain('source_task_id');
    expect(memoryMetaColumns({ prefix: 'm.' })).toMatch(/^m\.id, m\.type/);
    expect(memoryMetaColumns({ includeSourceAgent: false })).not.toContain('source_agent_id');
  });
});
