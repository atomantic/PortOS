/**
 * A finished render that changes a component's active image returns it to draft, so approved-only printing never uses unreviewed art.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tabletopPrintDescription } from '../../lib/tabletop/tabletopPrint.js';

const stored = { current: null };
vi.mock('./store.js', () => ({
  isValidTabletopId: () => true,
  queueTabletopWrite: (_id, fn) => fn(),
  readRaw: async () => stored.current,
  writeRaw: async (_id, record) => { stored.current = record; },
  deleteRaw: vi.fn(),
  listRaw: async () => [],
}));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));

const { attachComponentRender } = await import('./records.js');

const attach = (filename) => attachComponentRender({ gameId: 'tabletop-1', componentId: 'cmp-1', filename, jobId: `job-${filename}` });
const printed = () => tabletopPrintDescription(stored.current, { approvedOnly: true }).sections.flatMap((s) => s.items);

describe('attachComponentRender approval', () => {
  beforeEach(() => {
    stored.current = {
      id: 'tabletop-1',
      name: 'Harbor test',
      components: [{ id: 'cmp-1', kind: 'card', name: 'Storm', status: 'approved', imageRefs: ['first.png'], primaryImageRef: 'first.png' }],
    };
  });

  it('keeps the approval when the active file is attached again', async () => {
    await expect(attach('first.png')).resolves.toMatchObject({ status: 'approved' });
    expect(printed()).toHaveLength(1);
  });

  it('returns the component to draft for a new image and leaves it out of an approved-only print', async () => {
    await expect(attach('second.png')).resolves.toMatchObject({ status: 'draft', primaryImageRef: 'second.png' });
    expect(printed()).toEqual([]);
  });
});
