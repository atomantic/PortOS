import { EventEmitter } from 'node:events';
import { posix, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/fsWatcher.js', () => ({ watchPaths: vi.fn() }));
vi.mock('./importer.js', () => ({
  processManifest: vi.fn(), processBacklog: vi.fn(), handleUnshare: vi.fn(),
  sharingEvents: { emit: vi.fn() },
}));
vi.mock('./buckets.js', () => ({
  deleteBucket: vi.fn(), getBucket: vi.fn(), listBuckets: vi.fn().mockResolvedValue([]),
  ERR_NOT_FOUND: 'SHARING_BUCKET_NOT_FOUND',
  ensureBucketLayout: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./manifest.js', () => ({ isManifestPruning: vi.fn(), pruneBucketManifests: vi.fn(), removeBucketCursor: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./bucketAssetIndex.js', () => ({ removeAssetIndex: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./importerInbox.js', () => ({ removeBucketInbox: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn() }));
vi.mock('./subscriptions.js', () => ({ reconcileSubscriptionsOnBoot: vi.fn(), unsubscribeAllForBucket: vi.fn().mockResolvedValue({ removed: [] }) }));

import { unreadableStoreError } from '../../lib/jsonIo.js';
import { watchPaths as watch } from '../../lib/fsWatcher.js';
import { processBacklog, processManifest, handleUnshare, sharingEvents } from './importer.js';
import { deleteBucket, getBucket, listBuckets, ensureBucketLayout } from './buckets.js';
import { isManifestPruning, pruneBucketManifests, removeBucketCursor } from './manifest.js';
import { removeBucketInbox } from './importerInbox.js';
import { removeAssetIndex } from './bucketAssetIndex.js';
import { getInstanceId } from '../instanceIdentity.js';
import { reconcileSubscriptionsOnBoot, unsubscribeAllForBucket } from './subscriptions.js';

let shutdown;
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
// Deliver a real attached listener's event and expose its completion to the test.
const deliver = (watcher, event, path) => Promise.all(watcher.listeners(event).map(listener => listener(path)));

async function loadWatcher(paths = posix, root = '/example/bucket') {
  vi.doMock('node:path', () => ({ join: paths.join, basename: paths.basename, sep: paths.sep }));
  getBucket.mockImplementation(async id => ({ id, name: 'Example bucket', path: root }));
  const module = await import('./watcher.js');
  shutdown = module.shutdownAllWatchers;
  return { ...module, root, paths };
}

async function attach(paths = posix, root = '/example/bucket') {
  const module = await loadWatcher(paths, root);
  return { ...module, watcher: await module.attachWatcher('bucket-example') };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  watch.mockImplementation(() => {
    const watcher = Object.assign(new EventEmitter(), { closed: false });
    watcher.close = vi.fn().mockImplementation(async () => {
      watcher.closed = true;
      watcher.removeAllListeners();
    });
    return watcher;
  });
  getInstanceId.mockReset().mockResolvedValue(null);
  reconcileSubscriptionsOnBoot.mockReset().mockResolvedValue({ checked: 0, reexported: 0 });
  listBuckets.mockReset().mockResolvedValue([]);
  ensureBucketLayout.mockReset().mockResolvedValue(undefined);
  processBacklog.mockReset().mockResolvedValue(undefined);
  processManifest.mockReset().mockResolvedValue(undefined);
  handleUnshare.mockReset().mockResolvedValue(undefined);
  isManifestPruning.mockReset().mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await shutdown?.();
  shutdown = null;
  vi.useRealTimers();
  vi.doUnmock('path');
  vi.restoreAllMocks();
});

it('reports an unreadable bucket file by bucket id and error code', async () => {
  const { attachAllWatchers, root } = await loadWatcher();
  listBuckets.mockResolvedValue([{ id: 'bucket-example', name: 'Example bucket', path: root }]);
  ensureBucketLayout.mockRejectedValueOnce(unreadableStoreError(posix.join(root, 'bucket.json')));

  expect(await attachAllWatchers()).toEqual({ attached: 0 });
  expect(console.error).toHaveBeenCalledExactlyOnceWith(
    '❌ sharing.watcher: failed to attach bucket=bucket-example: UNREADABLE_JSON_FILE',
  );
});

it('recovers one failed boot watcher on schedule without disrupting another bucket', async () => {
  vi.useFakeTimers();
  const { attachAllWatchers, getWatcherStates, listAttachedWatchers, root } = await loadWatcher();
  listBuckets.mockResolvedValue([{ id: 'bucket-example', path: root }, { id: 'bucket-other', path: root }]);
  getInstanceId.mockResolvedValue('instance-example');
  ensureBucketLayout.mockRejectedValueOnce(unreadableStoreError(posix.join(root, 'bucket.json')));
  const failedAt = new Date().toISOString();

  expect(await attachAllWatchers()).toEqual({ attached: 1 });
  expect(listAttachedWatchers()).toEqual(['bucket-other']);
  expect(getWatcherStates().get('bucket-example')).toEqual({
    status: 'failed', code: 'UNREADABLE_JSON_FILE', attempts: 1, failedAt,
    nextRetryAt: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(processBacklog.mock.calls).toEqual([['bucket-other']]);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(listAttachedWatchers()).toEqual(['bucket-other', 'bucket-example']);
  expect(pruneBucketManifests).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'bucket-example' }), { localInstanceId: 'instance-example' });
  expect(processBacklog.mock.calls).toEqual([['bucket-other'], ['bucket-example']]);
  expect(sharingEvents.emit).toHaveBeenCalledWith('watcher-changed', {
    bucketId: 'bucket-example', watch: { status: 'attached', code: null, failedAt: null, nextRetryAt: null },
  });
  expect(console.log).toHaveBeenCalledWith('👁️  sharing.watcher: recovered bucket=bucket-example');
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(ensureBucketLayout).toHaveBeenCalledTimes(3);
});

it('backs off at 1, 5, 15 and then recurring 30-minute intervals with one stderr line per code', async () => {
  vi.useFakeTimers();
  const { attachAllWatchers, getWatcherStates, root } = await loadWatcher();
  listBuckets.mockResolvedValue([{ id: 'bucket-example', path: '/example/bucket' }]);
  ensureBucketLayout.mockRejectedValue(unreadableStoreError(posix.join(root, 'bucket.json')));
  await attachAllWatchers();

  for (const [index, minutes] of [1, 5, 15, 30, 30].entries()) {
    const delay = minutes * 60_000;
    expect(getWatcherStates().get('bucket-example')).toMatchObject({
      attempts: index + 1,
      nextRetryAt: new Date(Date.now() + delay).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(ensureBucketLayout).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(console.error).toHaveBeenCalledExactlyOnceWith('❌ sharing.watcher: failed to attach bucket=bucket-example: UNREADABLE_JSON_FILE');
  ensureBucketLayout.mockRejectedValue(Object.assign(new Error(root), { code: 'EIO' }));
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(console.error).toHaveBeenCalledTimes(2);
  expect(console.error).toHaveBeenLastCalledWith('❌ sharing.watcher: failed to attach bucket=bucket-example: EIO');
});

it.each(['detachWatcher', 'unregisterWatchedBucket', 'shutdownAllWatchers', 'quiesceAllWatchersForExit'])(
  '%s cancels the outstanding retry for a failed bucket',
  async (stop) => {
    vi.useFakeTimers();
    const service = await loadWatcher();
    listBuckets.mockResolvedValue([{ id: 'bucket-example', path: '/example/bucket' }]);
    ensureBucketLayout.mockRejectedValue(new Error('Example unavailable bucket'));
    await service.attachAllWatchers();

    await service[stop]('bucket-example');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(ensureBucketLayout).toHaveBeenCalledTimes(1);
    expect(service.getBucketWatch('bucket-example')).toEqual({
      status: 'detached', code: null, failedAt: null, nextRetryAt: null,
    });
    if (stop === 'unregisterWatchedBucket') expect(deleteBucket).toHaveBeenCalledExactlyOnceWith('bucket-example');
  },
);

it('unregisterWatchedBucket drops the bucket subscriptions and its inbox and cursor state', async () => {
  const service = await loadWatcher();
  await service.unregisterWatchedBucket('bucket-example');
  expect(unsubscribeAllForBucket).toHaveBeenCalledExactlyOnceWith('bucket-example');
  expect(removeBucketInbox).toHaveBeenCalledExactlyOnceWith('bucket-example');
  expect(removeBucketCursor).toHaveBeenCalledExactlyOnceWith('bucket-example');
  expect(removeAssetIndex).toHaveBeenCalledExactlyOnceWith('bucket-example');
});

it('retries immediately after a native watcher error and replaces the failed handle', async () => {
  vi.useFakeTimers();
  const { watcher, retryWatcher, getBucketWatch } = await attach();
  await deliver(watcher, 'error', Object.assign(new Error('Example watch failure'), { code: 'EIO' }));
  expect(watcher.closed).toBe(true);
  expect(getBucketWatch('bucket-example')).toMatchObject({ status: 'failed', code: 'EIO' });

  await expect(retryWatcher('bucket-example')).resolves.toMatchObject({ status: 'attached' });
  expect(processBacklog).toHaveBeenCalledExactlyOnceWith('bucket-example');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(watch).toHaveBeenCalledTimes(2);
});

it('does not report recovery when native setup fails again', async () => {
  vi.useFakeTimers();
  const { attachAllWatchers, getBucketWatch } = await loadWatcher();
  listBuckets.mockResolvedValue([{ id: 'bucket-example', path: '/example/bucket' }]);
  const createHandle = watch.getMockImplementation();
  watch.mockImplementation(() => {
    const handle = createHandle();
    handle.ready = Promise.reject(Object.assign(new Error('Example watch setup failure'), { code: 'EIO' }));
    return handle;
  });

  expect(await attachAllWatchers()).toEqual({ attached: 0 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(watch).toHaveBeenCalledTimes(2);
  expect(liveHandles()).toEqual([]);
  expect(getBucketWatch('bucket-example')).toMatchObject({ status: 'failed', code: 'EIO' });
  expect(console.error).toHaveBeenCalledExactlyOnceWith('❌ sharing.watcher: failed to attach bucket=bucket-example: EIO');
  expect(processBacklog).not.toHaveBeenCalled();
  expect(sharingEvents.emit).not.toHaveBeenCalledWith('watcher-attached', expect.anything());
});

it('does not reopen a bucket when a manual retry queues behind deletion', async () => {
  const { watcher, retryWatcher, unregisterWatchedBucket } = await attach();
  deleteBucket.mockImplementationOnce(async (id) => {
    expect(watcher.closed).toBe(true);
    getBucket.mockRejectedValueOnce(Object.assign(new Error('Bucket removed'), { code: 'SHARING_BUCKET_NOT_FOUND' }));
    return { id };
  });

  const deleting = unregisterWatchedBucket('bucket-example');
  const retrying = retryWatcher('bucket-example');
  await expect(deleting).resolves.toEqual({ id: 'bucket-example' });
  await expect(retrying).rejects.toMatchObject({ code: 'SHARING_BUCKET_NOT_FOUND' });
  expect(watch).toHaveBeenCalledTimes(1);
});

describe.each([
  ['POSIX', posix, '/example/bucket'],
  ['Windows', win32, 'C:\\example\\bucket'],
])('share-bucket watcher on %s', (_label, paths, root) => {
  it('retries late assets and records, while dispatching only manifests for import and unshare', async () => {
    const { watcher } = await attach(paths, root);
    const asset = paths.join(root, 'assets', 'blobs', 'example-blob');
    const record = paths.join(root, 'records', 'universes', 'example.json');
    const manifest = paths.join(root, 'manifests', 'example-manifest.json');
    await deliver(watcher, 'add', asset);
    await deliver(watcher, 'change', record);
    expect(processBacklog).toHaveBeenCalledTimes(2);
    expect(processManifest).not.toHaveBeenCalled();
    await deliver(watcher, 'add', manifest);
    await deliver(watcher, 'change', manifest);
    expect(processManifest.mock.calls).toEqual([
      ['bucket-example', 'example-manifest.json'], ['bucket-example', 'example-manifest.json'],
    ]);
    await deliver(watcher, 'unlink', asset);
    await deliver(watcher, 'unlink', record);
    await deliver(watcher, 'unlink', paths.join(root, 'manifests-old', 'example.json'));
    expect(handleUnshare).not.toHaveBeenCalled();
    await deliver(watcher, 'unlink', manifest);
    expect(handleUnshare).toHaveBeenCalledExactlyOnceWith('bucket-example', 'example-manifest.json');
    isManifestPruning.mockReturnValue(true);
    await deliver(watcher, 'unlink', manifest);
    expect(handleUnshare).toHaveBeenCalledTimes(1);
  });
});

describe('share-bucket watcher backlog lifecycle', () => {
  it('coalesces each burst without overlapping or losing events during a follow-up scan', async () => {
    const { watcher, paths, root } = await attach();
    const first = deferred();
    const second = deferred();
    const secondStarted = deferred();
    let active = 0;
    let peak = 0;
    const scan = async pending => {
      active++;
      peak = Math.max(peak, active);
      await pending;
      active--;
    };
    processBacklog
      .mockImplementationOnce(() => scan(first.promise))
      .mockImplementationOnce(() => { secondStarted.resolve(); return scan(second.promise); })
      .mockImplementation(() => scan(Promise.resolve()));
    const event = () => deliver(watcher, 'add', paths.join(root, 'assets', 'blobs', 'example-blob'));
    const initial = event();
    const burst = [event(), event(), event()];
    expect(processBacklog).toHaveBeenCalledTimes(1);
    first.resolve();
    await secondStarted.promise;
    const late = event();
    const scansWhileFollowupRuns = processBacklog.mock.calls.length;
    second.resolve();
    await Promise.all([initial, ...burst, late]);
    expect(scansWhileFollowupRuns).toBe(2);
    expect(peak).toBe(1);
    expect(processBacklog).toHaveBeenCalledTimes(3);
    await event();
    expect(processBacklog).toHaveBeenCalledTimes(4);
  });

  it('recovers from a failed scan and lets a different bucket make progress', async () => {
    const { watcher, attachWatcher, paths, root } = await attach();
    const other = await attachWatcher('bucket-other');
    const blocked = deferred();
    processBacklog
      .mockImplementationOnce(() => blocked.promise.then(() => { throw new Error('Example scan failure'); }))
      .mockResolvedValue(undefined);
    const path = paths.join(root, 'records', 'example.json');
    const pending = deliver(watcher, 'change', path);
    const trailing = deliver(watcher, 'change', path);
    await deliver(other, 'change', path);
    expect(processBacklog.mock.calls.map(([id]) => id)).toEqual(['bucket-example', 'bucket-other']);
    blocked.resolve();
    await Promise.all([pending, trailing]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('❌ sharing.watcher: backlog process failed bucket=bucket-example: Error');
    expect(processBacklog.mock.calls.map(([id]) => id)).toEqual(['bucket-example', 'bucket-other', 'bucket-example']);
    await deliver(watcher, 'change', path);
    expect(processBacklog).toHaveBeenCalledTimes(4);
  });

  it('bundle-sync path event with failing backlog scan does not produce unhandled rejection and subsequent scan still runs', async () => {
    const { watcher, paths, root } = await attach();
    const blocked = deferred();
    const secondStarted = deferred();
    processBacklog
      .mockImplementationOnce(() => blocked.promise.then(() => { throw new Error('Bundle sync backlog failure'); }))
      .mockImplementationOnce(() => { secondStarted.resolve(); return Promise.resolve(); });
    const assetPath = paths.join(root, 'assets', 'blobs', 'example-blob');
    const pending = deliver(watcher, 'add', assetPath);
    const trailing = deliver(watcher, 'add', assetPath);
    expect(processBacklog).toHaveBeenCalledTimes(1);
    blocked.resolve();
    await secondStarted.promise;
    await Promise.all([pending, trailing]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('❌ sharing.watcher: backlog process failed bucket=bucket-example: Error');
    expect(processBacklog).toHaveBeenCalledTimes(2);
  });
});

// Pause preparation before a handle exists, exposing admission/teardown races.
function pauseLayout() {
  const started = deferred();
  const layout = deferred();
  ensureBucketLayout.mockImplementationOnce(() => {
    started.resolve();
    return layout.promise;
  });
  return { started: started.promise, resume: layout.resolve };
}
const liveHandles = () => watch.mock.results.map(result => result.value).filter(watcher => !watcher.closed);

describe('share-bucket watcher attachment lifecycle', () => {
  it('serializes overlapping attachments and waits for the replaced handle to close', async () => {
    const { attachWatcher, listAttachedWatchers } = await loadWatcher();
    const layout = pauseLayout();
    const closing = deferred();
    const closeStarted = deferred();
    const old = Object.assign(new EventEmitter(), { closed: false });
    old.close = vi.fn(async () => {
      closeStarted.resolve();
      await closing.promise;
      old.closed = true;
      old.removeAllListeners();
    });
    watch.mockImplementationOnce(() => old);
    const first = attachWatcher('bucket-example');
    await layout.started;
    const second = attachWatcher('bucket-example');
    layout.resume();
    await first;
    await closeStarted.promise;
    expect(watch).toHaveBeenCalledTimes(1);
    closing.resolve();
    const current = await second;
    expect(liveHandles()).toEqual([current]);
    expect(listAttachedWatchers()).toEqual(['bucket-example']);
    await shutdown();
    expect(liveHandles()).toEqual([]);
  });

  it('detach during preparation waits for publication and closure before returning', async () => {
    const { attachWatcher, detachWatcher, listAttachedWatchers } = await loadWatcher();
    const layout = pauseLayout();
    const attaching = attachWatcher('bucket-example');
    await layout.started;
    let detached = false;
    const detaching = detachWatcher('bucket-example').then(() => { detached = true; });
    await Promise.resolve();
    expect(detached).toBe(false);
    layout.resume();
    const watcher = await attaching;
    await detaching;
    expect(watcher.closed).toBe(true);
    expect(listAttachedWatchers()).toEqual([]);
    expect(liveHandles()).toEqual([]);
  });

  it('boot attach reconciles stale share subscriptions, and a reconcile failure does not fail the attach', async () => {
    const { attachAllWatchers, listAttachedWatchers } = await loadWatcher();
    await attachAllWatchers();
    expect(reconcileSubscriptionsOnBoot).toHaveBeenCalledTimes(1);

    reconcileSubscriptionsOnBoot.mockRejectedValueOnce(new Error('export exploded'));
    await expect(attachAllWatchers()).resolves.toEqual({ attached: listAttachedWatchers().length });
    expect(reconcileSubscriptionsOnBoot).toHaveBeenCalledTimes(2);
  });

  it('shutdown drains overlapping admitted attachments and synchronously rejects later ones', async () => {
    const { attachWatcher, listAttachedWatchers, attachAllWatchers } = await loadWatcher();
    const layout = pauseLayout();
    const first = attachWatcher('bucket-example');
    await layout.started;
    const second = attachWatcher('bucket-example');
    let stopped = false;
    const stopping = shutdown().then(() => { stopped = true; });
    await expect(attachWatcher('bucket-late')).rejects.toThrow('watchers are shut down');
    expect(stopped).toBe(false);
    layout.resume();
    await Promise.all([first, second, stopping]);
    expect(watch).toHaveBeenCalledTimes(2);
    expect(listAttachedWatchers()).toEqual([]);
    expect(liveHandles()).toEqual([]);
    await expect(attachWatcher('bucket-late')).rejects.toThrow('watchers are shut down');
    listBuckets.mockResolvedValue([{ id: 'bucket-example', name: 'Example bucket', path: '/example/bucket' }]);
    await expect(attachAllWatchers()).resolves.toEqual({ attached: 1 });
    expect(liveHandles()).toHaveLength(1);
    await attachWatcher('bucket-other');
    expect(listAttachedWatchers()).toEqual(['bucket-example', 'bucket-other']);
  });

  it('explicit reinitialization waits for teardown and an older queued initialization cannot reopen admission', async () => {
    const { watcher, attachAllWatchers, attachWatcher, listAttachedWatchers } = await attach();
    const closing = deferred();
    const closeStarted = deferred();
    watcher.close.mockImplementationOnce(async () => {
      closeStarted.resolve();
      await closing.promise;
      watcher.closed = true;
      watcher.removeAllListeners();
    });
    const stopping = shutdown();
    await closeStarted.promise;
    const supersededInit = attachAllWatchers();
    const laterShutdown = shutdown();
    const freshInit = attachAllWatchers();
    expect(listBuckets).not.toHaveBeenCalled();
    await expect(attachWatcher('bucket-late')).rejects.toThrow('watchers are shut down');
    closing.resolve();
    await Promise.all([stopping, supersededInit, laterShutdown, freshInit]);
    expect(listBuckets).toHaveBeenCalledTimes(1);
    expect(liveHandles()).toEqual([]);
    await attachWatcher('bucket-example');
    expect(listAttachedWatchers()).toEqual(['bucket-example']);
  });

  it('shutdown during boot preparation closes its handles and boot cannot reopen admission', async () => {
    const { attachAllWatchers, attachWatcher, listAttachedWatchers } = await loadWatcher();
    listBuckets.mockResolvedValue([{ id: 'bucket-example', name: 'Example bucket', path: '/example/bucket' }]);
    const layout = pauseLayout();
    const initializing = attachAllWatchers();
    await layout.started;
    const stopping = shutdown();
    layout.resume();
    await Promise.all([initializing, stopping]);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(liveHandles()).toEqual([]);
    expect(listAttachedWatchers()).toEqual([]);
    await expect(attachWatcher('bucket-late')).rejects.toThrow('watchers are shut down');
  });

  it('a failed replacement leaves no closed handle tracked and does not poison queued attachment or detach', async () => {
    const { watcher, attachWatcher, detachWatcher, listAttachedWatchers } = await attach();
    ensureBucketLayout.mockRejectedValueOnce(new Error('Example layout failure'));
    const failed = expect(attachWatcher('bucket-example')).rejects.toThrow('Example layout failure');
    const next = attachWatcher('bucket-other');
    const detaching = detachWatcher('bucket-other');
    await failed;
    const other = await next;
    await detaching;
    expect(watcher.closed).toBe(true);
    expect(other.closed).toBe(true);
    expect(listAttachedWatchers()).toEqual([]);
    expect(liveHandles()).toEqual([]);
  });

  it('exit quiesce keeps handles open, drops their events and refuses later admission (#12853)', async () => {
    const { watcher, quiesceAllWatchersForExit, attachWatcher, attachAllWatchers, listAttachedWatchers, paths, root } = await attach();
    const queuedInit = attachAllWatchers();
    quiesceAllWatchersForExit();
    await queuedInit;
    expect(watcher.close).not.toHaveBeenCalled();
    expect(listBuckets).not.toHaveBeenCalled();
    await expect(attachWatcher('bucket-late')).rejects.toThrow('watchers are shut down');
    await deliver(watcher, 'add', paths.join(root, 'manifests', 'example-manifest.json'));
    await deliver(watcher, 'change', paths.join(root, 'assets', 'blobs', 'example-blob'));
    await deliver(watcher, 'unlink', paths.join(root, 'manifests', 'example-manifest.json'));
    expect(processManifest).not.toHaveBeenCalled();
    expect(processBacklog).not.toHaveBeenCalled();
    expect(handleUnshare).not.toHaveBeenCalled();
    expect(listAttachedWatchers()).toEqual(['bucket-example']);
  });

  it('failed closure retains ownership, drains other closes, and allows teardown to retry', async () => {
    const { watcher, attachWatcher, listAttachedWatchers } = await attach();
    const other = await attachWatcher('bucket-other');
    watcher.close.mockRejectedValueOnce(new Error('Example close failure'));
    await expect(shutdown()).rejects.toThrow('Failed to close share bucket watchers');
    expect(other.closed).toBe(true);
    expect(liveHandles()).toEqual([watcher]);
    expect(listAttachedWatchers()).toEqual(['bucket-example']);
    await shutdown();
    expect(liveHandles()).toEqual([]);
    expect(listAttachedWatchers()).toEqual([]);
  });
});
