import { afterAll, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../server/lib/mockPathsDataRoot.js';
import { PATHS } from '../../server/lib/fileUtils.js';
import { getTrack, listTracks } from '../../server/services/tracks/index.js';
import { recordEvents } from '../../server/services/sharing/recordEvents.js';
import migration from './476-remove-empty-music-drafts.js';

vi.mock('../../server/lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-empty-music-drafts-') }));

afterAll(cleanupTempDataRoots);

it('tombstones only untouched empty drafts through the track service and is idempotent', async () => {
  const stamp = '2026-01-01T00:00:00.000Z';
  const track = (id, patch = {}) => ({ id, title: 'Untitled music draft', createdAt: stamp, updatedAt: stamp, ...patch });
  const preserved = [
    track('track-lyrics', { lyrics: '[verse]\nFictional lyrics' }),
    track('track-space', { concept: ' ' }),
    track('track-edited', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    track('track-album', { albumId: 'album-example' }),
    track('track-title', { title: 'Example draft' }),
    track('track-audio', { audioFilename: 'example.wav' }),
    track('track-render', { renders: [{ id: 'r-1', audioFilename: 'take.wav', createdAt: stamp }] }),
    track('track-score-prompt', { chiptunePrompt: 'Example brief' }),
    track('track-wave-prompt', { waveSketchPrompt: 'Example brief' }),
    track('track-artist', { artist: 'Example artist' }),
  ];
  await writeFile(join(PATHS.data, 'tracks.json'), JSON.stringify([track('track-empty'), ...preserved]));
  const onDeleted = vi.fn();
  recordEvents.on('deleted', onDeleted);
  try {
    await expect(migration.up()).resolves.toEqual({ deleted: 1 });
    const tombstone = await getTrack('track-empty', { includeDeleted: true });
    expect(tombstone).toMatchObject({ deleted: true, deletedAt: tombstone.updatedAt });
    expect(tombstone.updatedAt).not.toBe(stamp);
    expect(onDeleted).toHaveBeenCalledExactlyOnceWith({ recordKind: 'track', recordId: 'track-empty' });
    expect((await listTracks()).map((item) => item.id).sort()).toEqual(preserved.map((item) => item.id).sort());

    await expect(migration.up()).resolves.toEqual({ deleted: 0 });
    expect(await getTrack('track-empty', { includeDeleted: true })).toEqual(tombstone);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  } finally {
    recordEvents.off('deleted', onDeleted);
  }
});
