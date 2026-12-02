import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFile, readdir, stat } from 'fs/promises';
import { atomicWrite, readJSONFile } from '../lib/fileUtils.js';

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  readdir: vi.fn(),
  stat: vi.fn()
}));

const registeredHandlers = {};
const cosEvents = {
  on: vi.fn((event, handler) => { registeredHandlers[event] = handler; })
};

vi.mock('./cos/cosEvents.js', () => ({ cosEvents }));

vi.mock('../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn(),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: {
    data: '/test/data',
    cos: '/test/data/cos',
    reports: '/test/data/cos/reports',
    root: '/test'
  },
  readJSONFile: vi.fn(async (path, fallback) => {
    try {
      return JSON.parse(await readFile(path));
    } catch {
      return fallback;
    }
  })
}));

const {
  createItem,
  getItems,
  getPendingCounts,
  completeItem,
  resolveStoredItem,
  reopenItem,
  dismissItem,
  dismissByReferenceId,
  removeMemoryApprovalItems,
  updateItem,
  deleteItem,
  getBriefing,
  bulkUpdateStatus,
  reviewEvents
} = await import('./review.js');

// Default to fresh file identities so tests that change the mock file contents
// need to opt into a stable identity only when they are exercising the caches.
let statCounter = 0;
const freshStat = () => Promise.resolve({ mtimeMs: ++statCounter, size: statCounter });

describe('review service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stat.mockImplementation(freshStat);
  });

  describe('createItem', () => {
    it('creates a new review item', async () => {
      readFile.mockResolvedValue('[]');

      const item = await createItem({
        type: 'todo',
        title: 'Test todo',
        description: 'Test description'
      });

      expect(item.id).toBeDefined();
      expect(item.type).toBe('todo');
      expect(item.title).toBe('Test todo');
      expect(item.status).toBe('pending');
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('throws on invalid item type', async () => {
      await expect(createItem({ type: 'invalid', title: 'test' })).rejects.toThrow('Invalid item type: invalid');
    });

    it('prevents duplicate alerts within 24 hours', async () => {
      const existingItems = [{
        id: '1',
        type: 'alert',
        title: 'Existing alert',
        status: 'pending',
        metadata: { referenceId: 'ref-123' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }];
      readFile.mockResolvedValue(JSON.stringify(existingItems));

      const item = await createItem({
        type: 'alert',
        title: 'Duplicate alert',
        metadata: { referenceId: 'ref-123' }
      });

      expect(item.id).toBe('1');
      expect(atomicWrite).not.toHaveBeenCalled();
    });
  });

  describe('getItems', () => {
    it('returns filtered items by status', async () => {
      const items = [
        { id: '1', type: 'todo', status: 'pending', createdAt: '2024-01-01T00:00:00Z' },
        { id: '2', type: 'alert', status: 'completed', createdAt: '2024-01-02T00:00:00Z' }
      ];
      readFile.mockResolvedValue(JSON.stringify(items));

      const result = await getItems({ status: 'pending' });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('1');
    });
  });

  describe('getPendingCounts', () => {
    it('counts pending items by type', async () => {
      const items = [
        { id: '1', type: 'todo', status: 'pending' },
        { id: '2', type: 'alert', status: 'pending' },
        { id: '3', type: 'alert', status: 'completed' }
      ];
      readFile.mockResolvedValue(JSON.stringify(items));

      const counts = await getPendingCounts();
      expect(counts).toEqual({ total: 2, alert: 1, todo: 1, briefing: 0, cos: 0 });
    });
  });

  describe('status updates', () => {
    it('completes an item', async () => {
      const items = [{ id: '1', type: 'todo', title: 'Test', status: 'pending', createdAt: '', updatedAt: '' }];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await completeItem('1');
      expect(updated.status).toBe('completed');
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('dismisses an item', async () => {
      const items = [{ id: '1', type: 'todo', title: 'Test', status: 'pending', createdAt: '', updatedAt: '' }];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await dismissItem('1');
      expect(updated.status).toBe('dismissed');
    });

    it('reopens a completed personal item', async () => {
      const items = [{ id: '1', type: 'todo', title: 'Test', status: 'completed', createdAt: '', updatedAt: '' }];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await reopenItem('1');
      expect(updated.status).toBe('pending');
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('rejects generic completion for source-owned obligations', async () => {
      const items = [{
        id: 'memory-review',
        type: 'alert',
        title: 'Approve memory',
        status: 'pending',
        metadata: { category: 'memory-approval', sourceOwned: true },
        createdAt: '',
        updatedAt: '',
      }];
      readFile.mockResolvedValue(JSON.stringify(items));

      await expect(completeItem('memory-review')).rejects.toMatchObject({
        status: 409,
        code: 'SOURCE_ACTION_REQUIRED',
      });
      expect(atomicWrite).not.toHaveBeenCalled();
    });

    it('dismissByReferenceId returns the matched items so a caller can tell "resolved" from "nothing to resolve" (#8007)', async () => {
      const items = [{
        id: 'hold-1',
        type: 'alert',
        title: 'Goal-fidelity hold',
        status: 'pending',
        metadata: { referenceId: 'agent-1', category: 'goal-fidelity', sourceOwned: true },
        createdAt: '',
        updatedAt: '',
      }];
      readFile.mockResolvedValue(JSON.stringify(items));

      const matched = await dismissByReferenceId('agent-1');
      expect(matched).toHaveLength(1);
      expect(matched[0]).toMatchObject({ id: 'hold-1', status: 'dismissed' });
      expect(atomicWrite).toHaveBeenCalled();
    });

    it('dismissByReferenceId returns an empty array when no pending item matches', async () => {
      readFile.mockResolvedValue(JSON.stringify([]));

      await expect(dismissByReferenceId('nothing-pending')).resolves.toEqual([]);
      expect(atomicWrite).not.toHaveBeenCalled();
    });
  });

  describe('updateItem', () => {
    it('updates item title and description', async () => {
      const items = [{ id: '1', type: 'todo', title: 'Old', description: '', status: 'pending', createdAt: '', updatedAt: '' }];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await updateItem('1', { title: 'New', description: 'Desc' });
      expect(updated.title).toBe('New');
      expect(updated.description).toBe('Desc');
      expect(atomicWrite).toHaveBeenCalled();
    });
  });

  it.each([
    ['briefing', 'completed'],
    ['alert', 'dismissed'],
  ])('persists the appropriate resolved status for a stored %s', async (type, status) => {
    readFile.mockResolvedValue(JSON.stringify([{ id: 'stored', type, status: 'pending' }]));

    expect(await resolveStoredItem('stored')).toMatchObject({ status });
    expect(atomicWrite).toHaveBeenCalledWith('/test/data/review/items.json', [
      expect.objectContaining({ id: 'stored', status }),
    ]);
  });

  describe('deleteItem', () => {
    it('removes an item', async () => {
      readFile.mockResolvedValue(JSON.stringify([{ id: '1', type: 'todo', title: 'Delete me' }]));
      await deleteItem('1');
      const written = atomicWrite.mock.calls[0][1];
      expect(written).toHaveLength(0);
    });

    it('throws on non-existent item', async () => {
      readFile.mockResolvedValue('[]');
      await expect(deleteItem('missing')).rejects.toThrow('Review item not found: missing');
    });

    it('rejects deleting source-owned obligations', async () => {
      readFile.mockResolvedValue(JSON.stringify([{
        id: 'legacy-alert',
        type: 'alert',
        title: 'Needs triage',
        status: 'pending',
        metadata: {},
      }]));

      await expect(deleteItem('legacy-alert')).rejects.toMatchObject({
        status: 409,
        code: 'SOURCE_ACTION_REQUIRED',
      });
      expect(atomicWrite).not.toHaveBeenCalled();
    });
  });

  it('keeps archived items editable, dismissible, and deletable through the public service', async () => {
    const files = {
      'items.json': [{ id: 'live', type: 'todo', status: 'pending' }],
      'archive.json': [{ id: 'old', type: 'todo', title: 'Old', status: 'completed' }]
    };
    const filename = path => String(path).split(/[\\/]/).at(-1);
    readFile.mockImplementation(async path => JSON.stringify(files[filename(path)]));
    stat.mockResolvedValue({ mtimeMs: 832001, size: 1 });
    atomicWrite.mockImplementation(async (path, items) => { files[filename(path)] = structuredClone(items); });
    try {
      expect(await getItems({ status: 'completed' })).toMatchObject([{ id: 'old', title: 'Old' }]);
      await updateItem('old', { title: 'Edited' });
      expect(await getItems({ status: 'completed' })).toMatchObject([{ id: 'old', title: 'Edited' }]);
      await dismissItem('old');
      expect(await getItems({ status: 'dismissed' })).toMatchObject([{ id: 'old', title: 'Edited' }]);
      await deleteItem('old');
      expect(await getItems()).toMatchObject([{ id: 'live', status: 'pending' }]);
      expect(files['archive.json']).toEqual([]);
    } finally {
      atomicWrite.mockResolvedValue(undefined);
    }
  });

  describe('getBriefing', () => {
    it('returns latest CoS briefing content', async () => {
      readdir.mockResolvedValue(['2026-03-17-briefing.md', '2026-03-18-briefing.md']);
      readFile.mockResolvedValue('# Daily Briefing\n\nActual CoS content');

      const briefing = await getBriefing();
      expect(briefing.source).toBe('cos');
      expect(briefing.generatedAt).toBe('2026-03-18');
      expect(briefing.content).toContain('Actual CoS content');
    });

    it('returns none when no CoS briefing exists', async () => {
      readdir.mockResolvedValue([]);
      const briefing = await getBriefing();
      expect(briefing.source).toBe('none');
      expect(briefing.content).toContain('No CoS daily briefing found yet');
    });
  });

  describe('bulkUpdateStatus', () => {
    it('updates every pending item in a single write when no ids passed', async () => {
      const { bulkUpdateStatus } = await import('./review.js');
      const items = [
        { id: 'a', status: 'pending', metadata: {} },
        { id: 'b', status: 'pending', metadata: {} },
        { id: 'c', status: 'completed', metadata: {} }
      ];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await bulkUpdateStatus({ status: 'dismissed' });

      expect(updated).toHaveLength(2);
      expect(atomicWrite).toHaveBeenCalledTimes(1);
      const written = atomicWrite.mock.calls[0][1];
      expect(written.find(i => i.id === 'a').status).toBe('dismissed');
      expect(written.find(i => i.id === 'b').status).toBe('dismissed');
      expect(written.find(i => i.id === 'c').status).toBe('completed');
    });

    it('only updates items whose ids are passed in', async () => {
      const { bulkUpdateStatus } = await import('./review.js');
      const items = [
        { id: 'a', status: 'pending', metadata: {} },
        { id: 'b', status: 'pending', metadata: {} }
      ];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await bulkUpdateStatus({ status: 'completed', ids: ['a'] });

      expect(updated).toHaveLength(1);
      const written = atomicWrite.mock.calls[0][1];
      expect(written.find(i => i.id === 'a').status).toBe('completed');
      expect(written.find(i => i.id === 'b').status).toBe('pending');
    });

    it('does not complete source-owned obligations through the bulk path', async () => {
      const items = [
        { id: 'todo', type: 'todo', status: 'pending', metadata: {} },
        { id: 'memory', type: 'alert', status: 'pending', metadata: { category: 'memory-approval', sourceOwned: true } },
      ];
      readFile.mockResolvedValue(JSON.stringify(items));

      const updated = await bulkUpdateStatus({ status: 'completed' });

      expect(updated.map(item => item.id)).toEqual(['todo']);
      const written = atomicWrite.mock.calls[0][1];
      expect(written.find(i => i.id === 'todo').status).toBe('completed');
      expect(written.find(i => i.id === 'memory').status).toBe('pending');
    });

    it('skips the write entirely when nothing matches', async () => {
      const { bulkUpdateStatus } = await import('./review.js');
      readFile.mockResolvedValue(JSON.stringify([{ id: 'a', status: 'completed', metadata: {} }]));

      const updated = await bulkUpdateStatus({ status: 'dismissed' });

      expect(updated).toEqual([]);
      expect(atomicWrite).not.toHaveBeenCalled();
    });

    it('rejects invalid status values', async () => {
      const { bulkUpdateStatus } = await import('./review.js');
      await expect(bulkUpdateStatus({ status: 'bogus' })).rejects.toThrow('Invalid status');
    });
  });

  describe('cosEvents bridge', () => {
    it('erases memory approval items from both stores on hard purge', async () => {
      const metadata = { referenceId: 'mem-1', category: 'memory-approval' };
      const live = { id: 'live', status: 'pending', metadata };
      const archived = { id: 'archived', status: 'dismissed', metadata };
      const unrelated = { id: 'unrelated', metadata: { ...metadata, category: 'task-approval' } };
      readFile.mockResolvedValueOnce(JSON.stringify([live, unrelated]));
      readFile.mockResolvedValueOnce(JSON.stringify([archived, live]));
      const emit = vi.spyOn(reviewEvents, 'emit');

      try {
        await removeMemoryApprovalItems('mem-1');
        expect(atomicWrite).toHaveBeenCalledWith('/test/data/review/items.json', [unrelated]);
        expect(atomicWrite).toHaveBeenCalledWith('/test/data/review/archive.json', []);
        expect(emit.mock.calls).toEqual([
          ['item:deleted', { id: 'live' }],
          ['item:deleted', { id: 'archived' }]
        ]);
      } finally {
        emit.mockRestore();
      }
    });

    it('does not auto-resolve task obligations from execution outcomes', () => {
      expect(registeredHandlers['agent:completed']).toBeUndefined();
      expect(registeredHandlers['tasks:changed']).toBeUndefined();
      expect(registeredHandlers['task:ready']).toBeUndefined();
    });
  });

  describe('items.json read cache', () => {
    it('parses the file once across two consecutive getPendingCounts calls with no write between', async () => {
      stat.mockResolvedValue({ mtimeMs: 811001, size: 1 });
      readFile.mockResolvedValueOnce(JSON.stringify([{ id: 'a', type: 'todo', status: 'pending' }]));

      const first = await getPendingCounts();
      const second = await getPendingCounts();

      expect(first.total).toBe(1);
      expect(second.total).toBe(1);
      expect(readFile).toHaveBeenCalledTimes(1);
    });

    it('detects an external rewrite (changed mtime/size) and re-parses', async () => {
      stat.mockResolvedValueOnce({ mtimeMs: 812001, size: 100 });
      readFile.mockResolvedValueOnce(JSON.stringify([{ id: 'a', type: 'todo', status: 'pending' }]));
      const first = await getPendingCounts();
      expect(first.total).toBe(1);

      // A different process rewrote items.json — stat now reports a new identity.
      stat.mockResolvedValueOnce({ mtimeMs: 812002, size: 140 });
      readFile.mockResolvedValueOnce(JSON.stringify([
        { id: 'a', type: 'todo', status: 'pending' },
        { id: 'b', type: 'alert', status: 'pending' }
      ]));
      const second = await getPendingCounts();

      expect(second.total).toBe(2);
      expect(readFile).toHaveBeenCalledTimes(2);
    });

    it('treats a missing items.json as an empty, cache-cleared list', async () => {
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      stat.mockRejectedValueOnce(enoent);
      readFile.mockRejectedValueOnce(enoent);

      const whileMissing = await getPendingCounts();
      expect(whileMissing.total).toBe(0);
      // The read still goes through the swap-aware reader (which returns [] for
      // a genuinely absent file) rather than short-circuiting on the stat alone.
      expect(readJSONFile).toHaveBeenCalledTimes(1);

      // The file reappears — the cleared cache must not keep reporting the
      // pre-deletion (or pre-existence) state.
      stat.mockResolvedValueOnce({ mtimeMs: 813001, size: 1 });
      readFile.mockResolvedValueOnce(JSON.stringify([{ id: 'a', type: 'todo', status: 'pending' }]));
      const afterRecreate = await getPendingCounts();
      expect(afterRecreate.total).toBe(1);
    });

    it('does not collapse a stat ENOENT to an empty list while the file is still readable (win32 atomicWrite swap window)', async () => {
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      stat.mockRejectedValueOnce(enoent);
      readFile.mockResolvedValueOnce(JSON.stringify([{ id: 'a', type: 'todo', status: 'pending' }]));

      const midSwap = await getPendingCounts();
      expect(midSwap.total).toBe(1);

      // Nothing was cached under an unknown file identity — the next read re-parses.
      stat.mockResolvedValueOnce({ mtimeMs: 813101, size: 1 });
      readFile.mockResolvedValueOnce(JSON.stringify([
        { id: 'a', type: 'todo', status: 'pending' },
        { id: 'b', type: 'todo', status: 'pending' }
      ]));
      const afterSwap = await getPendingCounts();
      expect(afterSwap.total).toBe(2);
      expect(readFile).toHaveBeenCalledTimes(2);
    });

    it('invalidates the cache on a write, so the very next read re-parses the file', async () => {
      stat.mockResolvedValueOnce({ mtimeMs: 814001, size: 1 }); // loadItems() inside createItem
      readFile.mockResolvedValueOnce('[]');
      stat.mockResolvedValueOnce({ mtimeMs: 814002, size: 2 }); // getPendingCounts' loadItems after the write
      readFile.mockResolvedValueOnce(JSON.stringify([{ id: 'a', type: 'todo', status: 'pending' }]));

      await createItem({ type: 'todo', title: 'First item' });
      const counts = await getPendingCounts();

      expect(counts.total).toBe(1);
      // createItem's own cache-miss read plus the re-parse the write forces —
      // never the pre-write cached list.
      expect(readFile).toHaveBeenCalledTimes(2);
    });
  });

  describe('getItems merges archive.json', () => {
    it('includes archive for completed/dismissed and unfiltered queries, but not a pending-only query', async () => {
      stat.mockResolvedValue({ mtimeMs: 816001, size: 1 });
      const liveItems = [
        { id: 'live-pending', type: 'todo', status: 'pending', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'live-completed', type: 'todo', status: 'completed', createdAt: '2026-01-02T00:00:00Z' }
      ];
      const archivedItems = [
        { id: 'archived-completed', type: 'todo', status: 'completed', createdAt: '2025-01-01T00:00:00Z' }
      ];
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? JSON.stringify(archivedItems) : JSON.stringify(liveItems)));

      const completedView = await getItems({ status: 'completed' });
      expect(completedView.map(i => i.id).sort()).toEqual(['archived-completed', 'live-completed']);
      const older = await getItems({ status: 'completed', type: 'todo', limit: 1, offset: 1 });
      expect(older).toEqual({ items: archivedItems, total: 2, limit: 1, offset: 1 });

      const allView = await getItems({});
      expect(allView.map(i => i.id).sort()).toEqual(['archived-completed', 'live-completed', 'live-pending']);

      const pendingView = await getItems({ status: 'pending' });
      expect(pendingView.map(i => i.id)).toEqual(['live-pending']);
    });

    it('shares in-flight archive reads, reuses the parse, and isolates paged results', async () => {
      let archiveStats = { mtimeMs: 830001, size: 1 };
      const isArchive = path => String(path).endsWith('archive.json');
      const archived = { id: 'old', type: 'todo', metadata: { options: { pinned: true } } };
      const fixture = JSON.stringify([archived]);
      stat.mockImplementation(path => isArchive(path) ? Promise.resolve(archiveStats) : freshStat());
      const { promise: archiveContents, resolve } = Promise.withResolvers();
      readFile.mockImplementation(path => isArchive(path) ? archiveContents : Promise.resolve('[]'));

      const firstRead = getItems({ limit: 1 });
      const concurrentRead = getItems({ limit: 1 });
      await vi.waitFor(() => expect(readFile.mock.calls.filter(([path]) => isArchive(path))).toHaveLength(1));
      resolve(fixture);
      const [first, concurrent] = await Promise.all([firstRead, concurrentRead]);
      first.items[0].metadata.options.pinned = false;
      expect(concurrent.items).toEqual([archived]);
      expect((await getItems({ limit: 1 })).items).toEqual([archived]);
      expect(readFile.mock.calls.filter(([path]) => isArchive(path))).toHaveLength(1);

      archiveStats = { ...archiveStats, size: 2 };
      await getItems({ limit: 1 });
      archiveStats = { ...archiveStats, mtimeMs: 830002 };
      await getItems({ limit: 1 });
      expect(readFile.mock.calls.filter(([path]) => isArchive(path))).toHaveLength(3);
    });

    it('dedupes by id when the same item is (transiently) in both files, preferring the live copy', async () => {
      stat.mockResolvedValue({ mtimeMs: 825001, size: 1 });
      // Models the crash-recovery window applyRetention's doc comment
      // describes: the same id present in both items.json and archive.json.
      const liveCopy = { id: 'dup-1', type: 'todo', status: 'completed', title: 'live version', createdAt: '2026-01-01T00:00:00Z' };
      const archiveCopy = { id: 'dup-1', type: 'todo', status: 'completed', title: 'archived version', createdAt: '2026-01-01T00:00:00Z' };
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? JSON.stringify([archiveCopy]) : JSON.stringify([liveCopy])));

      const result = await getItems({});
      expect(result).toHaveLength(1);
      expect(result[0].title).toBe('live version');
    });

    it('degrades to no archived items when archive.json is unreadable, instead of failing the whole read', async () => {
      stat.mockResolvedValue({ mtimeMs: 826001, size: 1 });
      readJSONFile.mockImplementation((path) =>
        String(path).endsWith('archive.json')
          ? Promise.reject(new Error('Unreadable JSON file: archive.json'))
          : Promise.resolve([{ id: 'live-1', type: 'todo', status: 'completed', createdAt: '2026-01-01T00:00:00Z' }]));

      try {
        const result = await getItems({ status: 'completed' });
        expect(result.map(i => i.id)).toEqual(['live-1']);
      } finally {
        readJSONFile.mockImplementation(async (path, fallback) => {
          try {
            return JSON.parse(await readFile(path));
          } catch {
            return fallback;
          }
        });
      }
    });
  });

  it('creates an alert without reading the archive when the live duplicate check misses', async () => {
    stat.mockResolvedValue({ mtimeMs: 817001, size: 1 });
    readFile.mockResolvedValue('[]');

    const item = await createItem({
      type: 'alert',
      title: 'New alert for same ref',
      metadata: { referenceId: 'ref-archived' }
    });

    expect(item).toMatchObject({ title: 'New alert for same ref', status: 'pending' });
    expect(readFile.mock.calls.map(([path]) => String(path))).toEqual([expect.stringMatching(/items\.json$/)]);
    expect(atomicWrite).toHaveBeenCalledOnce();
  });

  describe('retention', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('moves completed/dismissed items older than 30 days into archive.json and keeps pending/recent items in items.json', async () => {
      vi.useFakeTimers();
      // Push the clock far enough ahead that the 24h retention-interval gate
      // is guaranteed open, however recently an earlier test in this file
      // triggered a save — `lastRetentionAt` is module state shared across
      // the whole file, not reset between tests.
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 400);

      const now = Date.now();
      const old = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
      const recent = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
      const fixture = [
        { id: 'p1', type: 'todo', status: 'pending', metadata: {}, createdAt: old, updatedAt: old },
        { id: 'c-old', type: 'todo', status: 'completed', metadata: {}, createdAt: old, updatedAt: old },
        { id: 'd-old', type: 'alert', status: 'dismissed', metadata: {}, createdAt: old, updatedAt: old },
        { id: 'c-recent', type: 'todo', status: 'completed', metadata: {}, createdAt: recent, updatedAt: recent }
      ];

      stat.mockResolvedValue({ mtimeMs: 815001, size: 1 });
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? '[]' : JSON.stringify(fixture)));

      await createItem({ type: 'todo', title: 'trigger a save' });

      expect(atomicWrite).toHaveBeenCalledTimes(2);
      const [archivePath, archiveData] = atomicWrite.mock.calls[0];
      const [itemsPath, itemsData] = atomicWrite.mock.calls[1];

      expect(archivePath).toMatch(/archive\.json$/);
      expect(archiveData.map(i => i.id).sort()).toEqual(['c-old', 'd-old']);

      expect(itemsPath).toMatch(/items\.json$/);
      const survivingIds = itemsData.map(i => i.id);
      expect(survivingIds).toEqual(expect.arrayContaining(['p1', 'c-recent']));
      expect(survivingIds).not.toEqual(expect.arrayContaining(['c-old']));
      expect(survivingIds).not.toEqual(expect.arrayContaining(['d-old']));

      // The write invalidated the cache: the next read re-parses items.json —
      // now holding exactly what retention left behind — so the counts reflect
      // the trimmed list, not the pre-retention fixture.
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? JSON.stringify(archiveData) : JSON.stringify(itemsData)));
      const counts = await getPendingCounts();
      expect(counts.total).toBe(2); // p1 + the new item createItem just added
      expect(readFile).toHaveBeenCalledTimes(3); // items.json + archive.json during the save, items.json again after it
    });

    it('does not block a live write when archive.json is unreadable — retention is skipped, items.json still saves', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 500);

      const now = Date.now();
      const old = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
      const fixture = [
        { id: 'c-old', type: 'todo', status: 'completed', metadata: {}, createdAt: old, updatedAt: old }
      ];

      // Drive readJSONFile directly, keyed on path rather than call count/
      // order (items.json always resolves, archive.json always rejects) —
      // simulates a corrupt archive.json, since the real
      // readJSONFile(..., { strict: true }) throws on unparseable content
      // rather than degrading to the [] fallback.
      readJSONFile.mockImplementation((path) =>
        String(path).endsWith('archive.json')
          ? Promise.reject(new Error('Unreadable JSON file: archive.json'))
          : Promise.resolve(fixture));

      try {
        const created = await createItem({ type: 'todo', title: 'trigger a save while archive is corrupt' });
        expect(created.title).toBe('trigger a save while archive is corrupt');

        // The live write was NOT blocked by the corrupt archive...
        expect(atomicWrite).toHaveBeenCalledTimes(1);
        expect(atomicWrite.mock.calls[0][0]).toMatch(/items\.json$/);
        // ...and c-old was left in items.json rather than silently dropped,
        // since retention could not safely move it anywhere.
        const written = atomicWrite.mock.calls[0][1];
        expect(written.some(i => i.id === 'c-old')).toBe(true);
      } finally {
        // This test overrides readJSONFile itself (not just readFile), so
        // restore the shared default — later tests in this file rely on it
        // delegating to the mocked readFile the normal way.
        readJSONFile.mockImplementation(async (path, fallback) => {
          try {
            return JSON.parse(await readFile(path));
          } catch {
            return fallback;
          }
        });
      }
    });

    it('upserts by id when the same item is archived twice — one archive entry, the live copy winning', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 600);

      const now = Date.now();
      const old = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
      const fixture = [
        { id: 'c-old', type: 'todo', title: 'edited live copy', status: 'completed', metadata: {}, createdAt: old, updatedAt: old }
      ];
      // Models the crash-recovery case: a prior retention pass wrote the
      // archive but items.json was never rewritten, so the same eligible
      // item resurfaces in items.json on this pass — edited since, so the
      // archived snapshot is the stale one.
      const existingArchive = [{ id: 'c-old', type: 'todo', title: 'stale snapshot', status: 'completed', metadata: {}, createdAt: old, updatedAt: old }];

      stat.mockResolvedValue({ mtimeMs: 821001, size: 1 });
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? JSON.stringify(existingArchive) : JSON.stringify(fixture)));

      await createItem({ type: 'todo', title: 'trigger a save' });

      // One archive entry for c-old, and it is the live (newer) copy — not a
      // second entry, and not the stale archived snapshot.
      const archiveWrites = atomicWrite.mock.calls.filter(([path]) => String(path).endsWith('archive.json'));
      expect(archiveWrites).toHaveLength(1);
      const archivedCopies = archiveWrites[0][1].filter(i => i.id === 'c-old');
      expect(archivedCopies).toHaveLength(1);
      expect(archivedCopies[0].title).toBe('edited live copy');
      // It is still dropped from items.json — it is archived either way, so
      // there is no reason to keep the stale live-side copy around.
      const itemsWrite = atomicWrite.mock.calls.find(([path]) => String(path).endsWith('items.json'));
      expect(itemsWrite[1].some(i => i.id === 'c-old')).toBe(false);
    });

    it('does not block a live write when the archive WRITE fails — retention is skipped, items.json still saves', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 700);

      const now = Date.now();
      const old = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
      const fixture = [
        { id: 'c-old', type: 'todo', status: 'completed', metadata: {}, createdAt: old, updatedAt: old }
      ];

      stat.mockResolvedValue({ mtimeMs: 827001, size: 1 });
      readFile.mockImplementation((path) =>
        Promise.resolve(String(path).endsWith('archive.json') ? '[]' : JSON.stringify(fixture)));
      // The archive write itself fails (disk full, permission error, ...).
      atomicWrite.mockImplementationOnce(() => Promise.reject(new Error('ENOSPC: no space left on device')));

      const created = await createItem({ type: 'todo', title: 'trigger a save while archive write fails' });
      expect(created.title).toBe('trigger a save while archive write fails');

      // The archive write was attempted and failed (consuming the rejection
      // above), then the live write still landed as a second, successful
      // atomicWrite — with c-old left in items.json since retention could
      // not confirm the archive write actually succeeded.
      expect(atomicWrite).toHaveBeenCalledTimes(2);
      expect(atomicWrite.mock.calls[0][0]).toMatch(/archive\.json$/);
      expect(atomicWrite.mock.calls[1][0]).toMatch(/items\.json$/);
      expect(atomicWrite.mock.calls[1][1].some(i => i.id === 'c-old')).toBe(true);
    });
    it('preserves items moved to the archive while reopening an archived item', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 800);
      const files = {
        'items.json': [{ id: 'retire', type: 'todo', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' }],
        'archive.json': [{ id: 'reopen', type: 'todo', status: 'completed' }],
      };
      const filename = path => String(path).split(/[\\/]/).at(-1);
      stat.mockResolvedValue({ mtimeMs: 833001, size: 1 });
      readFile.mockImplementation(async path => JSON.stringify(files[filename(path)]));
      atomicWrite.mockImplementation(async (path, items) => { files[filename(path)] = structuredClone(items); });
      try {
        await expect(reopenItem('reopen')).resolves.toMatchObject({ id: 'reopen', status: 'pending' });
        expect(await getItems({ status: 'completed' })).toMatchObject([{ id: 'retire' }]);
        expect(files['archive.json']).toMatchObject([{ id: 'retire' }]);
      } finally {
        atomicWrite.mockResolvedValue(undefined);
      }
    });
  });

  describe('read results do not leak a mutable cache reference', () => {
    it('does not let a caller mutating a getItems() result pollute a later unrelated save', async () => {
      stat.mockResolvedValue({ mtimeMs: 828001, size: 1 });
      // Persisting (not "once"): item 'a' is served identically whether a
      // later loadItems() call is a cache hit or a fresh parse, so this test
      // pins the actual property under test (no leaked mutation) rather than
      // an incidental call count.
      readFile.mockResolvedValue(JSON.stringify([
        { id: 'a', type: 'todo', status: 'pending', metadata: {} }
      ]));

      const items = await getItems({});
      // Simulates a caller decorating/editing a returned item in place —
      // must not reach the module's internal cache.
      items[0].injected = 'leaked';
      items[0].metadata.injected = 'leaked-meta';

      await createItem({ type: 'todo', title: 'unrelated new item' });

      const written = atomicWrite.mock.calls[0][1];
      const original = written.find(i => i.id === 'a');
      expect(original).toBeTruthy();
      expect(original.injected).toBeUndefined();
      expect(original.metadata.injected).toBeUndefined();
    });
  });

  describe('bulkUpdateStatus events', () => {
    it('emits exactly one items:bulk-updated event and zero per-item item:updated events', async () => {
      const emitSpy = vi.spyOn(reviewEvents, 'emit');
      try {
        stat.mockResolvedValue({ mtimeMs: 818001, size: 1 });
        const items = [
          { id: 'a', status: 'pending', metadata: {} },
          { id: 'b', status: 'pending', metadata: {} },
          { id: 'c', status: 'completed', metadata: {} }
        ];
        readFile.mockResolvedValue(JSON.stringify(items));

        const updated = await bulkUpdateStatus({ status: 'dismissed' });

        expect(updated).toHaveLength(2);
        const bulkCalls = emitSpy.mock.calls.filter(([event]) => event === 'items:bulk-updated');
        const perItemCalls = emitSpy.mock.calls.filter(([event]) => event === 'item:updated');
        expect(bulkCalls).toHaveLength(1);
        expect(perItemCalls).toHaveLength(0);
        expect(bulkCalls[0][1]).toEqual({
          ids: expect.arrayContaining(['a', 'b']),
          status: 'dismissed',
          updatedAt: expect.any(String)
        });
        expect(bulkCalls[0][1].ids).toHaveLength(2);
      } finally {
        emitSpy.mockRestore();
      }
    });
  });
});
