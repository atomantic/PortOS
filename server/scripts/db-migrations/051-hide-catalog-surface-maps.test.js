/**
 * Migration 051 runs while a restore holds the backup snapshot cut. It must not
 * wait on that cut (the cut is waiting for it). The sidecar writes run against a
 * temp data root; the collection store is file-backed and empty here.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeerSync } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('surface-maps-cut-'),
}));
vi.mock('../../services/sharing/peerSync.js', async () => mockNoPeerSync());
vi.mock('../../services/mediaAssetIndex/index.js', () => ({ indexImage: async () => {} }));

const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { up } = await import('./051-hide-catalog-surface-maps.js');

afterAll(cleanupTempDataRoots);

const img = (name) => `${name}.png`;
const sidecar = (name) => join(PATHS.images, `${name}.metadata.json`);
const fakeClient = (names) => ({ query: async () => ({ rows: names.map((name) => ({ media_key: img(name) })) }) });

describe('migration 051 under a backup restore cut', () => {
  it('finishes promptly, parks no publications, and writes sidecars directly', async () => {
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, img('depth')), 'png');
    await writeFile(join(PATHS.images, img('kept')), 'png');
    await writeFile(sidecar('kept'), JSON.stringify({ hidden: false }));

    const release = await acquireBackupSnapshotCut({ purpose: 'restore-db' });
    const done = up(fakeClient(['depth', 'kept', 'missing', '../escape']));
    try {
      // Parked publications would wait out the 120-second drain; a fixed-latency race keeps the failure fast.
      const outcome = await Promise.race([
        done.then(() => 'resolved', (error) => `rejected: ${error.message}`),
        new Promise((resolve) => setTimeout(() => resolve('parked'), 2000)),
      ]);
      expect(outcome).toBe('resolved');
      expect(_backupSnapshotWaitersForTests()).toEqual({ publications: 0, drains: 0 });
      expect(JSON.parse(await readFile(sidecar('depth'), 'utf8'))).toEqual({ hidden: true });
      expect(JSON.parse(await readFile(sidecar('kept'), 'utf8'))).toEqual({ hidden: false });
      expect(existsSync(sidecar('missing'))).toBe(false);
    } finally {
      release();
      await done.catch(() => {});
    }
  }, 5000);
});
