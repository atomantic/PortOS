/**
 * Boot wiring + live-hook tests for the media asset index. No live DB — the DB
 * layer (db.js) and the disk readers are mocked, so we assert the orchestration:
 * escape-hatch no-op, the post-listen boot sweep, and the completed-event hooks turning a
 * generated asset into one upsert with the right key/shape.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const upsertAsset = vi.fn(async () => {});
const removeAsset = vi.fn(async () => {});
const reconcileMediaAssets = vi.fn(async () => ({ ok: true, indexed: 0, pruned: 0 }));
const checkHealth = vi.fn(async () => ({ connected: true }));
const ensureSchema = vi.fn(async () => {});
const readImageSidecar = vi.fn(async () => ({ metadata: { prompt: 'p', createdAt: '2026-01-01T00:00:00.000Z' } }));
const loadHistory = vi.fn(async () => ([{ id: 'job-1', filename: 'job-1.mp4', createdAt: '2026-01-02T00:00:00.000Z' }]));

vi.mock('./db.js', async () => ({ upsertAsset, reconcileMediaAssets, removeAsset,
  queueMediaIndexRefresh: (await import('../../lib/fileWriteQueue.js')).createFileWriteQueue() }));
vi.mock('../../lib/db.js', () => ({ checkHealth, ensureSchema }));
vi.mock('../imageGen/local.js', () => ({ readImageSidecar, listGallery: vi.fn(async () => []) }));
vi.mock('../videoGen/history.js', () => ({ loadHistory }));
const clearRestoredMediaTombstones = vi.fn(async () => ({ videos: [], images: [] }));
vi.mock('../mediaRestoreTombstones.js', () => ({ clearRestoredMediaTombstones }));

import { imageGenEvents } from '../imageGenEvents.js';
import { peerSyncBus } from '../peer/peerSyncEventBus.js';
import { videoGenEvents } from '../videoGen/events.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VITEST', undefined);
  checkHealth.mockResolvedValue({ connected: true });
});

afterEach(() => vi.unstubAllEnvs());

// A tiny tick helper so the fire-and-forget event handlers settle.
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('initMediaAssetIndex', () => {
  it.each([['test', undefined], [undefined, '1'], ['development', '1']])('no-ops with NODE_ENV=%s and VITEST=%s', async (nodeEnv, vitest) => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('VITEST', vitest);
    const { initMediaAssetIndex } = await import('./index.js');
    const res = await initMediaAssetIndex();
    expect(res.reason).toBe('escape-hatch');
    expect(reconcileMediaAssets).not.toHaveBeenCalled();
    expect(checkHealth).not.toHaveBeenCalled();
  });

  it('bails when Postgres is unreachable', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    checkHealth.mockResolvedValue({ connected: false, error: 'down' });
    const { initMediaAssetIndex } = await import('./index.js');
    const res = await initMediaAssetIndex();
    expect(res.reason).toBe('db-unreachable');
    expect(reconcileMediaAssets).not.toHaveBeenCalled();
  });

  it('ensures schema without sweeping the library, and indexes a completed image/video via the hooks', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { initMediaAssetIndex } = await import('./index.js');
    await initMediaAssetIndex();
    expect(ensureSchema).toHaveBeenCalled();
    // The sweep waits for listen() (#16556); init only subscribes the hooks.
    expect(reconcileMediaAssets).not.toHaveBeenCalled();
    expect(clearRestoredMediaTombstones).not.toHaveBeenCalled();

    // A finished image render → one upsert keyed image:<filename>, sidecar merged.
    imageGenEvents.emit('completed', { generationId: 'g1', filename: 'img-1.png' });
    await flush();
    expect(upsertAsset).toHaveBeenCalledWith(expect.objectContaining({
      mediaKey: 'image:img-1.png', kind: 'image', ref: 'img-1.png',
      data: expect.objectContaining({ filename: 'img-1.png', prompt: 'p' }),
    }));

    // A finished video render → one upsert keyed video:<id>, history entry merged.
    upsertAsset.mockClear();
    videoGenEvents.emit('completed', { generationId: 'job-1', filename: 'job-1.mp4' });
    await flush();
    expect(upsertAsset).toHaveBeenCalledWith(expect.objectContaining({
      mediaKey: 'video:job-1', kind: 'video', ref: 'job-1',
    }));
    // A multi-format composition (#8960) lists one history entry per format;
    // none of them is keyed by the job id, so each is indexed from `videos`.
    upsertAsset.mockClear();
    loadHistory.mockResolvedValueOnce([
      { id: 'job-2-landscape', filename: 'a.mp4', createdAt: '2026-01-03T00:00:00.000Z' },
      { id: 'job-2-vertical', filename: 'b.mp4', createdAt: '2026-01-03T00:00:00.000Z' },
    ]);
    videoGenEvents.emit('completed', { generationId: 'job-2', videos: [{ id: 'job-2-landscape' }, { id: 'job-2-vertical' }] });
    await flush();
    expect(upsertAsset.mock.calls.map(([row]) => row.mediaKey)).toEqual(['video:job-2-landscape', 'video:job-2-vertical']);
  });
});

describe('reconcileMediaAssetIndexAtBoot (post-listen sweep, #16556)', () => {
  it('does nothing when init never armed it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    checkHealth.mockResolvedValue({ connected: false, error: 'down' });
    const { initMediaAssetIndex, reconcileMediaAssetIndexAtBoot } = await import('./index.js');
    // Drain any arming left by an earlier test in this file.
    await reconcileMediaAssetIndexAtBoot();
    vi.clearAllMocks();
    await initMediaAssetIndex();
    await expect(reconcileMediaAssetIndexAtBoot()).resolves.toEqual({ ok: false, reason: 'not-armed' });
    expect(reconcileMediaAssets).not.toHaveBeenCalled();
    expect(clearRestoredMediaTombstones).not.toHaveBeenCalled();
  });

  it('reconciles + clears restored tombstones once per armed boot, then tells open lists to refetch', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const notices = [];
    const onNotice = (payload) => notices.push(payload);
    peerSyncBus.on('media-history-changed', onNotice);
    const { initMediaAssetIndex, reconcileMediaAssetIndexAtBoot } = await import('./index.js');
    await initMediaAssetIndex();
    await expect(reconcileMediaAssetIndexAtBoot()).resolves.toEqual({ ok: true, indexed: 0, pruned: 0 });
    peerSyncBus.off('media-history-changed', onNotice);
    // Galleries do not poll: one that opened mid-sweep would show stale rows.
    expect(notices).toEqual([
      { kind: 'image', op: 'reconcile', ids: [] },
      { kind: 'video', op: 'reconcile', ids: [] },
    ]);
    await expect(reconcileMediaAssetIndexAtBoot()).resolves.toEqual({ ok: false, reason: 'not-armed' });
    expect(reconcileMediaAssets).toHaveBeenCalledTimes(1);
    // Boot is where a Put Back from the OS Trash sheds its delete record.
    expect(clearRestoredMediaTombstones).toHaveBeenCalledTimes(1);
  });

  it('sends the refetch notice only after renders that completed mid-sweep are indexed', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { initMediaAssetIndex, reconcileMediaAssetIndexAtBoot } = await import('./index.js');
    await initMediaAssetIndex();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const order = [];
    upsertAsset.mockImplementationOnce(async (row) => {
      entered.resolve();
      await release.promise;
      order.push(`upsert ${row.mediaKey}`);
    });
    const onNotice = (payload) => order.push(`notice ${payload.kind}`);
    peerSyncBus.on('media-history-changed', onNotice);
    try {
      // The render's completion event already reached clients; its row write is
      // still queued. The notice must not overtake it.
      imageGenEvents.emit('completed', { filename: 'img-mid-sweep.png' });
      await entered.promise;
      const sweep = reconcileMediaAssetIndexAtBoot();
      await flush();
      expect(order).toEqual([]);
      release.resolve();
      await sweep;
      expect(order).toEqual(['upsert image:img-mid-sweep.png', 'notice image', 'notice video']);
    } finally {
      release.resolve();
      peerSyncBus.off('media-history-changed', onNotice);
    }
  });

  it('logs a reconcile failure without rejecting, and still runs the tombstone check', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    reconcileMediaAssets.mockRejectedValueOnce(new Error('disk gone'));
    const onNotice = vi.fn();
    peerSyncBus.on('media-history-changed', onNotice);
    const { initMediaAssetIndex, reconcileMediaAssetIndexAtBoot } = await import('./index.js');
    await initMediaAssetIndex();
    await expect(reconcileMediaAssetIndexAtBoot()).resolves.toEqual({ ok: false, reason: 'reconcile-failed' });
    peerSyncBus.off('media-history-changed', onNotice);
    expect(onNotice).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Media asset index boot reconcile failed: disk gone'));
    expect(clearRestoredMediaTombstones).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});

describe('completed hooks across a queued restore refresh', () => {
  it.each(['image', 'video'])('reads %s metadata only when its queued publication starts', async kind => {
    vi.stubEnv('NODE_ENV', 'production');
    const { initMediaAssetIndex } = await import('./index.js');
    const { queueMediaIndexRefresh } = await import('./db.js');
    await initMediaAssetIndex();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const reader = kind === 'image' ? readImageSidecar : loadHistory;
    const originalReader = reader.getMockImplementation();
    const originalUpsert = upsertAsset.getMockImplementation();
    let sourcePrompt = 'before restore';
    let mirroredPrompt;
    const written = [];
    reader.mockImplementation(async () => {
      const metadata = { prompt: sourcePrompt, createdAt: '2026-01-01T00:00:00.000Z' };
      return kind === 'image' ? { metadata } : [{ id: 'job-1', filename: 'job-1.mp4', ...metadata }];
    });
    upsertAsset.mockImplementation(async row => {
      if (!written.length) {
        entered.resolve();
        await release.promise;
      }
      written.push(row.data.prompt);
      mirroredPrompt = row.data.prompt;
    });
    const emit = () => kind === 'image'
      ? imageGenEvents.emit('completed', { filename: 'img-1.png' })
      : videoGenEvents.emit('completed', { generationId: 'job-1' });
    let rebuild;
    try {
      emit();
      await entered.promise;
      // This occupies the same queue as the real transactional rebuild (whose
      // persistence is covered by db.test). A later completion must not read
      // its source until that replacement has finished.
      rebuild = queueMediaIndexRefresh(() => {
        sourcePrompt = 'restored metadata';
        mirroredPrompt = sourcePrompt;
      });
      emit();
      await flush();
      expect(reader).toHaveBeenCalledTimes(1);
      expect(mirroredPrompt).toBeUndefined();
      release.resolve();
      await queueMediaIndexRefresh(() => {});
      expect(written).toEqual(['before restore', 'restored metadata']);
      expect(mirroredPrompt).toBe('restored metadata');
    } finally {
      release.resolve();
      await rebuild;
      await queueMediaIndexRefresh(() => {});
      reader.mockImplementation(originalReader);
      upsertAsset.mockImplementation(originalUpsert);
    }
  });
});

describe('unindexImage / unindexVideo (delete hooks, #2738)', () => {
  // The whole point of the hook: the key it deletes must be the key the upsert
  // hook wrote, or the delete silently misses and the row lingers to the next
  // boot. Pin both halves against the SAME asset rather than a hardcoded string.
  it('removes exactly the key the completed hook indexed', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { initMediaAssetIndex, unindexImage, unindexVideo } = await import('./index.js');
    await initMediaAssetIndex();

    imageGenEvents.emit('completed', { generationId: 'g1', filename: 'img-1.png' });
    videoGenEvents.emit('completed', { generationId: 'job-1', filename: 'job-1.mp4' });
    await flush();
    const indexedKeys = upsertAsset.mock.calls.map(([row]) => row.mediaKey);

    await unindexImage('img-1.png');
    await unindexVideo('job-1');
    expect(removeAsset.mock.calls.map(([key]) => key)).toEqual(indexedKeys);
    // A video is keyed by job id, NOT its filename — the easy derivation to get wrong.
    expect(removeAsset).toHaveBeenCalledWith('video:job-1');
  });

  it('is non-fatal: a failing removal does not reject the caller (the delete already happened)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    removeAsset.mockRejectedValueOnce(new Error('db down'));
    const { unindexImage } = await import('./index.js');

    await expect(unindexImage('img-1.png')).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('db down'));
    errSpy.mockRestore();
  });

  it('propagates strict video-removal failures so a pre-delete caller can retain its retry evidence', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    removeAsset.mockRejectedValueOnce(new Error('db down'));
    const { unindexVideo } = await import('./index.js');
    await expect(unindexVideo('job-1', { strict: true })).rejects.toThrow('db down');
    await expect(unindexVideo('job-1', { strict: true })).resolves.toBeUndefined();
    expect(removeAsset).toHaveBeenCalledWith('video:job-1');
  });

  it('no-ops under the escape hatch and on an unusable ref', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const { unindexImage } = await import('./index.js');
    await unindexImage('img-1.png');
    expect(removeAsset).not.toHaveBeenCalled();

    // A ref-less asset never produced a row, so there's nothing to delete.
    vi.stubEnv('NODE_ENV', 'production');
    const { unindexImage: liveUnindex, unindexVideo: liveUnindexVideo } = await import('./index.js');
    await liveUnindex(undefined);
    await liveUnindexVideo('');
    expect(removeAsset).not.toHaveBeenCalled();
  });
});
