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
    await writeFile(join(PATHS.images, img('damaged')), 'png');
    await writeFile(sidecar('damaged'), '{"prompt": "cut sho');

    const release = await acquireBackupSnapshotCut({ purpose: 'restore-db' });
    let outcome = null;
    const done = up(fakeClient(['depth', 'kept', 'damaged', 'missing', '../escape']))
      .then(() => { outcome = 'resolved'; }, (error) => { outcome = `rejected: ${error.message}`; });
    try {
      // Watch for a parked publication, not the clock: a slow host must not read as a deadlock.
      while (!outcome && _backupSnapshotWaitersForTests().publications === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(outcome ?? 'parked').toBe('resolved');
      expect(_backupSnapshotWaitersForTests()).toEqual({ publications: 0, drains: 0 });
      expect(JSON.parse(await readFile(sidecar('depth'), 'utf8'))).toEqual({ hidden: true });
      expect(JSON.parse(await readFile(sidecar('kept'), 'utf8'))).toEqual({ hidden: false });
      expect(await readFile(sidecar('damaged'), 'utf8')).toBe('{"prompt": "cut sho');
      expect(existsSync(sidecar('missing'))).toBe(false);
    } finally {
      release();
      await done;
    }
  });
});
