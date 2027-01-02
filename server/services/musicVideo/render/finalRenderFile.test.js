import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../lib/fileUtils.js', () => ({
  PATHS: { videos: '/mock/videos' },
}));

vi.mock('../../../lib/ffmpeg.js', () => ({
  safeUnder: vi.fn((root, filename) => (filename && !filename.includes('..') ? `${root}/${filename}` : null)),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

vi.mock('../../videoGen/history.js', () => ({
  getHistoryItem: vi.fn(),
  readHistoryById: vi.fn(),
  mutateVideoHistory: vi.fn(async (mutator) => mutator([])),
  HISTORY_UNCHANGED: Symbol('unchanged'),
}));

vi.mock('../../mediaCollectionRules.js', () => ({
  fileOwnedMediaBestEffort: vi.fn(async () => {}),
  videoItem: (ref) => ({ kind: 'video', ref }),
}));

vi.mock('../projects/projects.js', () => ({
  getProject: vi.fn(async (id) => ({ id, name: 'Example Video' })),
}));

import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { getHistoryItem, readHistoryById, mutateVideoHistory } from '../../videoGen/history.js';
import { fileOwnedMediaBestEffort } from '../../mediaCollectionRules.js';
import { associateAdoptedFinal, resolveRenderVideoFile, resolveRenderVideoFiles } from './finalRenderFile.js';

describe('finalRenderFile helper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('resolveRenderVideoFile', () => {
    it('returns null for null or empty renderHistoryId', async () => {
      expect(await resolveRenderVideoFile(null)).toBeNull();
      expect(await resolveRenderVideoFile('')).toBeNull();
      expect(await resolveRenderVideoFile(undefined)).toBeNull();
      expect(getHistoryItem).not.toHaveBeenCalled();
    });

    it('returns null if history item is not found', async () => {
      getHistoryItem.mockResolvedValueOnce(null);
      expect(await resolveRenderVideoFile('unknown-id')).toBeNull();
      expect(getHistoryItem).toHaveBeenCalledWith('unknown-id');
    });

    it('returns null if history item has missing or unsafe filename', async () => {
      getHistoryItem.mockResolvedValueOnce({ id: 'bad-fn', filename: null });
      expect(await resolveRenderVideoFile('bad-fn')).toBeNull();

      getHistoryItem.mockResolvedValueOnce({ id: 'traversal', filename: '../outside.mp4' });
      expect(await resolveRenderVideoFile('traversal')).toBeNull();
    });

    it('returns null if the file does not exist on disk', async () => {
      getHistoryItem.mockResolvedValueOnce({ id: 'r1', filename: 'render-1.mp4' });
      existsSync.mockReturnValueOnce(false);
      expect(await resolveRenderVideoFile('r1')).toBeNull();
      expect(existsSync).toHaveBeenCalledWith('/mock/videos/render-1.mp4');
    });

    it('returns { entry, path } when entry and file exist', async () => {
      const entry = { id: 'r1', filename: 'render-1.mp4' };
      getHistoryItem.mockResolvedValueOnce(entry);
      existsSync.mockReturnValueOnce(true);
      const res = await resolveRenderVideoFile('r1');
      expect(res).toEqual({ entry, path: '/mock/videos/render-1.mp4' });
    });
  });

  describe('resolveRenderVideoFiles', () => {
    it('returns an empty Map without reading history when given no valid ids', async () => {
      const res = await resolveRenderVideoFiles([null, '', undefined]);
      expect(res.size).toBe(0);
      expect(readHistoryById).not.toHaveBeenCalled();
      expect(access).not.toHaveBeenCalled();
    });

    it('reads history once, deduplicates ids, and verifies files via async access', async () => {
      const e1 = { id: 'r1', filename: 'render-1.mp4' };
      const e2 = { id: 'r2', filename: 'missing.mp4' };
      const e3 = { id: 'r3', filename: '../outside.mp4' };
      readHistoryById.mockResolvedValueOnce(new Map([['r1', e1], ['r2', e2], ['r3', e3]]));
      access.mockImplementation(async (p) => {
        if (p === '/mock/videos/render-1.mp4') return undefined;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      const res = await resolveRenderVideoFiles(['r1', 'r1', 'r2', 'r3', 'unknown']);
      expect(readHistoryById).toHaveBeenCalledTimes(1);
      expect(access).toHaveBeenCalledTimes(2);
      expect(res.get('r1')).toEqual({ entry: e1, path: '/mock/videos/render-1.mp4' });
      expect(res.get('r2')).toBeNull();
      expect(res.get('r3')).toBeNull();
      expect(res.get('unknown')).toBeNull();
    });

    it('reuses a caller-supplied historyById map without calling readHistoryById', async () => {
      const e1 = { id: 'r1', filename: 'render-1.mp4' };
      access.mockResolvedValueOnce(undefined);
      const res = await resolveRenderVideoFiles(['r1'], { historyById: new Map([['r1', e1]]) });
      expect(readHistoryById).not.toHaveBeenCalled();
      expect(res.get('r1')).toEqual({ entry: e1, path: '/mock/videos/render-1.mp4' });
    });
  });

  describe('associateAdoptedFinal', () => {
    it('tags an unlabeled adopted final and files it with the project', async () => {
      mutateVideoHistory.mockImplementationOnce(async (mutator) => mutator([
        { id: 'upload-1', filename: 'cut.mp4' },
      ]));
      await associateAdoptedFinal('mv-1', 'upload-1');
      expect(mutateVideoHistory).toHaveBeenCalledOnce();
      const next = await mutateVideoHistory.mock.calls[0][0]([{ id: 'upload-1', filename: 'cut.mp4' }]);
      expect(next).toEqual([{ id: 'upload-1', filename: 'cut.mp4', musicVideoProjectId: 'mv-1' }]);
      expect(fileOwnedMediaBestEffort).toHaveBeenCalledWith('musicVideo', { id: 'mv-1', name: 'Example Video' }, [{ kind: 'video', ref: 'upload-1' }]);
    });

    it('leaves a final that already belongs to another project untagged and unfiled', async () => {
      mutateVideoHistory.mockImplementationOnce(async (mutator) => mutator([
        { id: 'owned', filename: 'owned.mp4', musicVideoProjectId: 'mv-other' },
      ]));
      await associateAdoptedFinal('mv-1', 'owned');
      const next = await mutateVideoHistory.mock.calls[0][0]([
        { id: 'owned', filename: 'owned.mp4', musicVideoProjectId: 'mv-other' },
      ]);
      expect(next).toBe((await import('../../videoGen/history.js')).HISTORY_UNCHANGED);
      expect(fileOwnedMediaBestEffort).not.toHaveBeenCalled();
    });

    it('does not file a missing history entry', async () => {
      mutateVideoHistory.mockImplementationOnce(async (mutator) => mutator([]));
      await associateAdoptedFinal('mv-1', 'missing');
      expect(fileOwnedMediaBestEffort).not.toHaveBeenCalled();
    });
  });
});
