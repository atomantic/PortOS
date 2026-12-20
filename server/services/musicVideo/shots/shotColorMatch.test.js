import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';
import { _collectColorMatchMeasurements, measureShotColorMatch } from './shotColorMatch.js';
import * as projects from '../projects/projects.js';
import * as file from '../projects/projectsFile.js';

vi.mock('../../../lib/paths.js', async (load) => makePathsProxy(await load(), {
  dataRoot: () => lazyTempDataRoot('portos-shot-color-match-'),
}));
vi.mock('../../instances.js', async () => (await import('../../../lib/mockPathsDataRoot.js')).mockNoPeers());
vi.mock('../../sharing/peerSync.js', async () => (await import('../../../lib/mockPathsDataRoot.js')).mockNoPeerSync());

afterAll(() => cleanupTempDataRoots());

const stats = { lumaP5: 0.1, lumaP50: 0.4, lumaP95: 0.8, lumaMean: 0.4, chromaU: 0, chromaV: 0 };

describe('_collectColorMatchMeasurements', () => {
  it('skips a shot that has no location or time of day', async () => {
    const readImage = vi.fn(async () => stats);
    const measurements = await _collectColorMatchMeasurements({
      cameras: [{ id: 'cam', name: 'Observer', kind: 'observer' }],
      scenes: [{ sceneId: 's1', referenceImageId: 'img-1', shotSheet: { cameraId: 'cam' } }],
    }, { resolveImage: () => '/tmp/fake.png', readImage });
    expect(measurements).toEqual([]);
    expect(readImage).not.toHaveBeenCalled();
  });
});

describe('measureShotColorMatch', () => {
  it('leaves both projects writable, rejects duplicate work and only stores stats for current takes', async () => {
    const { id } = await projects.createProject({ name: 'Example Film' });
    const { id: otherId } = await projects.createProject({ name: 'Other Film' });
    const replacement = { takeId: 'replaced', kind: 'image', assetId: 'replacement.png' };
    // Seed a legacy selected image without going through the newer take-writing paths.
    await file.updateProject(id, {
      cameras: [{ id: 'cam' }],
      scenes: [{
        sceneId: 's1', referenceImageId: 'keep.png', visualLayer: 'still',
        shotSheet: { cameraId: 'cam', location: 'Lawn', timeOfDay: 'Night' },
        takes: [
          { takeId: 'removed', kind: 'image', assetId: 'removed.png' },
          { ...replacement, assetId: 'old.png' },
        ],
      }],
    });
    const entered = Promise.withResolvers();
    const read = Promise.withResolvers();
    const readImage = vi.fn(() => {
      entered.resolve();
      return read.promise;
    });
    const measurement = measureShotColorMatch(id, {}, { readImage, resolveImage: assetId => assetId });
    let writes;
    try {
      await entered.promise;
      await expect(measureShotColorMatch(id, { sceneId: 's1' })).rejects.toMatchObject({
        status: 409, code: 'COLOR_MATCH_IN_PROGRESS',
      });
      const saved = vi.fn();
      writes = Promise.all([
        projects.updateProject(otherId, { name: 'Edited Other Film' }),
        projects.mutateProjectRecord(id, current => ({
          project: { ...current, name: 'Edited Film', scenes: [{ ...current.scenes[0], takes: [replacement] }] },
        })),
      ]).then(saved);
      await vi.waitFor(() => expect(saved).toHaveBeenCalled());
    } finally {
      read.resolve(stats);
      await Promise.all([measurement, writes]);
    }
    expect(readImage).toHaveBeenCalledTimes(3);
    expect((await projects.getProject(otherId)).name).toBe('Edited Other Film');
    const saved = await projects.getStoredProjectRecord(id);
    expect(saved.name).toBe('Edited Film');
    const takes = saved.scenes[0].takes;
    expect(takes).toHaveLength(2);
    const replaced = takes.find(take => take.takeId === replacement.takeId);
    expect(replaced).toMatchObject(replacement);
    expect(replaced).not.toHaveProperty('colorMatch');
    expect(takes).toContainEqual(expect.objectContaining({
      assetId: 'keep.png', takeId: expect.any(String), colorMatch: expect.objectContaining({ stats }),
    }));
  });
});
