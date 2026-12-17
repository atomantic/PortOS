import { afterAll, describe, it, expect, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-importer-assets-'),
}));
afterAll(() => cleanupTempDataRoots());

import { manifestAssetRefs, copyAssetsLocally } from './importerAssets.js';

const HASH = 'a'.repeat(64);
const HOSTILE = ['..', '.', 'foo\\bar.png', 'a\\..\\b.png', '.hidden.png', 'payload.html', 'payload.svg', 'victim.metadata.json', 'sub/x.png'];

describe('importerAssets hostile peer refs', () => {
  it.each(HOSTILE)('manifestAssetRefs drops %s for image and video kinds', (ref) => {
    const manifest = { assetRefs: [{ kind: 'image', ref, hash: HASH }, { kind: 'video', ref, hash: HASH }, { kind: 'image-ref', ref }] };
    expect(manifestAssetRefs(manifest)).toEqual([]);
  });

  it('keeps legitimate media refs', () => {
    const manifest = { assetRefs: [{ kind: 'image', ref: 'my..render.png', hash: HASH }, { kind: 'video', ref: 'clip.mp4' }] };
    expect(manifestAssetRefs(manifest).map(r => r.ref)).toEqual(['my..render.png', 'clip.mp4']);
  });

  it('copyAssetsLocally refuses hostile refs before touching disk', async () => {
    const result = await copyAssetsLocally('/nonexistent-bucket', HOSTILE.map(ref => ({ kind: 'image', ref, hash: HASH })));
    expect(result).toEqual({ copied: [], available: [], missing: [] });
  });
});
