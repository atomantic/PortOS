import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  fetchPeer: vi.fn(),
  fetchHostedInventory: vi.fn(),
  fetchImageLibraryInventory: vi.fn(),
  hasUnattributedMedia: vi.fn(),
  applyRemote: vi.fn(),
}));

vi.mock('./peerSyncHttp.js', () => ({
  fetchPeer: deps.fetchPeer,
  fetchHostedInventory: deps.fetchHostedInventory,
  fetchImageLibraryInventory: deps.fetchImageLibraryInventory,
  syncImageFromPeer: vi.fn(),
  isPlainObjectShallow: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  recordPeerSchemaGap: vi.fn(),
  schemaGapMayHaveCleared: vi.fn(() => true),
  clearPeerSchemaGap: vi.fn(),
}));
vi.mock('../dataSync.js', () => ({
  getManifest: vi.fn(),
  applyRemote: deps.applyRemote,
}));
vi.mock('../mediaOriginReconcile.js', () => ({
  hasUnattributedMedia: deps.hasUnattributedMedia,
}));

const { syncDataCategoryFromPeer } = await import('./snapshotSync.js');

const peer = (instanceId) => ({ instanceId, mediaSyncMode: 'copy' });
const library = { filenames: ['image.png'], version: 1 };
const tick = (instanceId) => syncDataCategoryFromPeer(
  peer(instanceId), instanceId, 'mediaCollections', { mediaCollections: 'same' }, 'local-instance',
);

describe('snapshot media library inventory cadence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('refetches only after the 15 minute interval when the inventory is unchanged', async () => {
    deps.fetchPeer.mockResolvedValue({ checksum: 'same' });
    deps.fetchHostedInventory.mockResolvedValue({ filenames: [], checked: [] });
    deps.fetchImageLibraryInventory.mockResolvedValue(library);
    deps.hasUnattributedMedia.mockResolvedValue(true);
    deps.applyRemote.mockResolvedValue({ changed: false });

    await tick('peer-cadence');
    await tick('peer-cadence');
    expect(deps.fetchImageLibraryInventory).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 15 * 60 * 1000);
    await tick('peer-cadence');
    expect(deps.fetchImageLibraryInventory).toHaveBeenCalledTimes(2);
  });

  it('retries a failed or empty library fetch on the next tick', async () => {
    deps.fetchPeer.mockResolvedValue({ checksum: 'same' });
    deps.fetchHostedInventory.mockResolvedValue({ filenames: [], checked: [] });
    deps.fetchImageLibraryInventory.mockResolvedValueOnce(null).mockResolvedValueOnce({ filenames: [] }).mockResolvedValueOnce(library);
    deps.hasUnattributedMedia.mockResolvedValue(true);
    deps.applyRemote.mockResolvedValue({ changed: false });

    await tick('peer-retry');
    await tick('peer-retry');
    await tick('peer-retry');
    expect(deps.fetchImageLibraryInventory).toHaveBeenCalledTimes(3);
  });

  it('fetches the library again when the same tick changes the peer inventory', async () => {
    deps.fetchPeer.mockResolvedValue({ checksum: 'same' });
    deps.fetchHostedInventory.mockResolvedValue({ filenames: ['image.png'], checked: ['image.png'] });
    deps.fetchImageLibraryInventory.mockResolvedValue(library);
    deps.hasUnattributedMedia.mockResolvedValue(true);
    let imageInventoryApplications = 0;
    deps.applyRemote.mockImplementation((_category, _inventory, options) => ({
      changed: options.inventoryKind === 'image' && !options.inventoryScope && imageInventoryApplications++ > 0,
    }));

    await tick('peer-changed');
    await tick('peer-changed');
    expect(deps.fetchImageLibraryInventory).toHaveBeenCalledTimes(2);
  });
});
