/**
 * Share Bucket — fsWatcher on each bucket's `manifests/` and `assets/`
 * directories.
 *
 * When a peer's cloud-sync app drops a new manifest into the shared folder,
 * the watcher fires `add` and we ingest it via importer.processManifest. When
 * asset files arrive after the manifest, we rescan the backlog so pending
 * manifests can finish. The watcher options are persistent + ignoreInitial +
 * awaitWriteFinish so we don't pick up the file mid-write.
 *
 * Per-bucket watchers are kept in a map keyed by bucket id so a bucket
 * registration / removal can attach / detach individually without restarting
 * everything.
 */

import { join, basename, sep } from 'node:path';
import { processManifest, processBacklog, handleUnshare, sharingEvents } from './importer.js';
import { deleteBucket, getBucket, listBuckets, ensureBucketLayout, ERR_NOT_FOUND } from './buckets.js';
import { isManifestPruning, pruneBucketManifests, removeBucketCursor } from './manifest.js';
import { reconcileSubscriptionsOnBoot, unsubscribeAllForBucket } from './subscriptions.js';
import { removeBucketInbox } from './importerInbox.js';
import { removeAssetIndex } from './bucketAssetIndex.js';
import { getInstanceId } from '../instanceIdentity.js';
import { schedule, cancel } from '../eventScheduler.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const watchers = new Map(); // bucketId → fsWatcher instance
const watcherStates = new Map();
const DETACHED = Object.freeze({ status: 'detached', code: null, failedAt: null, nextRetryAt: null, attempts: 0 });
const RETRY_MINUTES = [1, 5, 15, 30];
const retryJobId = (bucketId) => `sharing:watcher-retry:${bucketId}`;
const backlogQueues = new Map(); // bucketId → { running: Promise, queued: Promise|null }
const queueLifecycle = createFileWriteQueue();
let shutdownAdmitted = false;
let shutdownGeneration = 0;
// Terminal: set only on the way to process.exit (quiesceAllWatchersForExit).
let exitQuiesced = false;

// Strict JSON reads expose UNREADABLE_STORE to API callers.
function watcherErrorCode(err) {
  const code = err?.code;
  const accessCode = err?.cause?.code ?? code;
  if (process.platform === 'darwin' && (accessCode === 'EPERM' || accessCode === 'EACCES')) return 'MACOS_ACCESS_DENIED';
  if (code === 'UNREADABLE_STORE') return 'UNREADABLE_JSON_FILE';
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'Error';
}

export function getWatcherStates() {
  return new Map(watcherStates);
}

export function getBucketWatch(bucketId) {
  const { status, code, failedAt, nextRetryAt } = watcherStates.get(bucketId) ?? DETACHED;
  return { status, code, failedAt, nextRetryAt };
}

function setWatcherState(bucketId, state) {
  if (exitQuiesced && state.status !== 'detached') return;
  const previous = watcherStates.get(bucketId) ?? DETACHED;
  watcherStates.set(bucketId, Object.freeze(state));
  if (previous.status !== state.status || previous.code !== state.code || previous.nextRetryAt !== state.nextRetryAt) {
    sharingEvents.emit('watcher-changed', { bucketId, watch: getBucketWatch(bucketId) });
  }
}

function recordWatcherFailure(bucketId, err) {
  if (exitQuiesced) return;
  const previous = watcherStates.get(bucketId);
  const code = watcherErrorCode(err);
  const attempts = (previous?.attempts ?? 0) + 1;
  const state = { status: 'failed', code, failedAt: previous?.failedAt ?? new Date().toISOString(), attempts, nextRetryAt: null };
  if (!shutdownAdmitted) {
    const event = schedule({
      id: retryJobId(bucketId),
      type: 'once',
      delayMs: RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1] * 60_000,
      handler: () => queueLifecycle(async () => {
        if (shutdownAdmitted || watcherStates.get(bucketId) !== state) return;
        await retryScheduledWatcher(bucketId);
      }),
    });
    state.nextRetryAt = event.active ? new Date(event.nextRunAt).toISOString() : null;
  }
  setWatcherState(bucketId, state);
  if (previous?.status === 'failed' && previous.code === code) {
    console.log(`🔄 sharing.watcher: still failed bucket=${bucketId}: ${code}`);
  } else {
    console.error(`❌ sharing.watcher: failed to attach bucket=${bucketId}: ${code}`);
  }
}

/**
 * Coalesce backlog-scan requests per bucket. A flood of records/ or assets/
 * events from cloud sync (e.g. 32 issue JSONs landing in quick succession)
 * should collapse to at most one in-flight scan + one queued follow-up, not
 * N sequential rescans. While a scan is running, any subsequent request
 * shares the same queued follow-up so all events get exactly one observation.
 */
function queueBacklog(bucketId) {
  const slot = backlogQueues.get(bucketId);
  if (slot?.queued) return slot.queued;
  const runScan = () => processBacklog(bucketId).catch((err) => {
    console.error(`❌ sharing.watcher: backlog process failed bucket=${bucketId}: ${watcherErrorCode(err)}`);
  });
  if (!slot) {
    const running = runScan().finally(() => {
      const live = backlogQueues.get(bucketId);
      if (live?.running === running && !live.queued) backlogQueues.delete(bucketId);
    });
    backlogQueues.set(bucketId, { running, queued: null });
    return running;
  }
  const queued = slot.running.catch(() => {}).then(() => {
    // Promote the follow-up before scanning. Events arriving during it need
    // another trailing scan, since their manifest may already have been read.
    slot.running = queued;
    slot.queued = null;
    return runScan();
  }).finally(() => {
    const live = backlogQueues.get(bucketId);
    if (live?.running === queued && !live.queued) backlogQueues.delete(bucketId);
  });
  slot.queued = queued;
  return queued;
}

export async function attachWatcher(bucketId) {
  // Admission is checked before queueing: work already admitted must finish so
  // the queued teardown can see and close every handle it publishes.
  if (shutdownAdmitted) throw new Error('Share bucket watchers are shut down');
  return queueLifecycle(async () => attachWatcherNow(await getBucket(bucketId)));
}

async function closeWatcher(bucketId) {
  const watcher = watchers.get(bucketId);
  if (!watcher) return;
  await watcher.close();
  watchers.delete(bucketId);
  sharingEvents.emit('watcher-detached', { bucketId });
}

async function tryCloseFailedWatcher(bucketId) {
  await closeWatcher(bucketId).catch((err) => {
    console.error(`❌ sharing.watcher: close failed bucket=${bucketId}: ${watcherErrorCode(err)}`);
  });
}

async function attachWatcherNow(bucket, { catchUp = false } = {}) {
  const { id: bucketId } = bucket;
  cancel(retryJobId(bucketId));
  let watcher;
  try {
    await closeWatcher(bucketId);
    watcher = await openWatcher(bucket);
    if (catchUp) {
      await processBacklog(bucketId);
      const localInstanceId = await getInstanceId().catch(() => null);
      if (localInstanceId) await pruneBucketManifests(bucket, { localInstanceId });
    }
  } catch (err) {
    await tryCloseFailedWatcher(bucketId);
    recordWatcherFailure(bucketId, err);
    throw err;
  }
  const recovering = watcherStates.get(bucketId)?.status === 'failed';
  setWatcherState(bucketId, { ...DETACHED, status: 'attached' });
  console.log(`👁️  sharing.watcher: ${recovering ? 'recovered' : 'attached'} bucket=${bucketId}`);
  return watcher;
}

async function openWatcher(bucket) {
  const bucketId = bucket.id;
  await ensureBucketLayout(bucket);
  const manifestsDir = join(bucket.path, 'manifests');
  const assetsDir = join(bucket.path, 'assets');
  // Records sync at the same lag as assets — Drive may deliver the small
  // manifest before the larger record JSONs. Watch the dir so a late-arriving
  // record file re-triggers backlog and the importer can retry the manifest.
  const recordsDir = join(bucket.path, 'records');
  // Deferred: the boot import closure is capped (lib/importScoping.test.js).
  const { watchPaths } = await import('../../lib/fsWatcher.js');
  const w = watchPaths([manifestsDir, assetsDir, recordsDir], {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
  });

  // A path under assets/ or records/ is bundle-side sync we should retry on,
  // not a manifest to process. Manifests live in manifests/ (always *.json).
  const isBundleSync = (p) => p.startsWith(`${assetsDir}${sep}`) || p.startsWith(`${recordsDir}${sep}`);
  // Handles left open for process exit still deliver events; drop them.
  const live = (handler) => async (path) => { if (!exitQuiesced && watchers.get(bucketId) === w) await handler(path); };

  // try/catch around async event handlers — see AGENTS.md "PTY/child-process
  // /setTimeout/setInterval callbacks" rule (watcher events fire outside the
  // request lifecycle, no Express middleware to bubble the throw to).
  w.on('add', live(async (path) => {
    try {
      if (isBundleSync(path)) { await queueBacklog(bucketId); return; }
      const file = basename(path);
      if (!file.endsWith('.json')) return;
      await processManifest(bucketId, file);
    } catch (err) {
      console.error(`❌ sharing.watcher: processManifest threw bucket=${bucketId}: ${watcherErrorCode(err)}`);
    }
  }));
  w.on('change', live(async (path) => {
    try {
      if (isBundleSync(path)) { await queueBacklog(bucketId); return; }
      // A manifest *changing* after first write is unusual (atomicWrite
      // produces a stable file), but it can happen if a peer's sync app
      // does a delete-then-write. Re-process — cursor will dedup.
      const file = basename(path);
      if (!file.endsWith('.json')) return;
      await processManifest(bucketId, file);
    } catch (err) {
      console.error(`❌ sharing.watcher: processManifest threw on change bucket=${bucketId}: ${watcherErrorCode(err)}`);
    }
  }));
  w.on('unlink', live(async (path) => {
    // Only manifest deletions are unshare signals. Record/asset unlinks are
    // expected during cloud-sync churn and not actionable here.
    if (!path.startsWith(`${manifestsDir}${sep}`)) return;
    const file = basename(path);
    if (!file.endsWith('.json')) return;
    // Our own pruner moves stale manifests into `<bucket>/.archive/manifests/`;
    // skip the resulting unlink so we don't reset our cursor or emit a
    // misleading "peer unshared" socket event for an archive we initiated.
    if (isManifestPruning(bucketId, file)) return;
    try {
      await handleUnshare(bucketId, file);
    } catch (err) {
      console.error(`❌ sharing.watcher: handleUnshare threw bucket=${bucketId}: ${watcherErrorCode(err)}`);
    }
  }));
  let starting = true;
  let startupError;
  w.on('error', (err) => {
    if (starting) {
      startupError ??= err;
      return;
    }
    return queueLifecycle(async () => {
      if (shutdownAdmitted || watchers.get(bucketId) !== w || watcherStates.get(bucketId)?.status === 'failed') return;
      await tryCloseFailedWatcher(bucketId);
      recordWatcherFailure(bucketId, err);
    }).catch(() => {
      console.error(`❌ sharing.watcher: failed to update bucket=${bucketId} after a watcher error`);
    });
  });
  watchers.set(bucketId, w);
  await w.ready;
  starting = false;
  if (startupError) throw startupError;
  sharingEvents.emit('watcher-attached', { bucketId, manifestsDir });
  return w;
}

export async function detachWatcher(bucketId) {
  return queueLifecycle(() => detachWatcherNow(bucketId));
}

async function detachWatcherNow(bucketId) {
  if (!watcherStates.has(bucketId) && !watchers.has(bucketId)) return;
  cancel(retryJobId(bucketId));
  setWatcherState(bucketId, DETACHED);
  await closeWatcher(bucketId);
}

export function unregisterWatchedBucket(bucketId) {
  return queueLifecycle(async () => {
    await detachWatcherNow(bucketId);
    const removed = await deleteBucket(bucketId);
    await unsubscribeAllForBucket(bucketId);
    await removeBucketInbox(bucketId);
    await removeBucketCursor(bucketId);
    await removeAssetIndex(bucketId);
    watcherStates.delete(bucketId);
    return removed;
  });
}

export async function retryWatcher(bucketId) {
  if (shutdownAdmitted) throw new Error('Share bucket watchers are shut down');
  const previous = watcherStates.get(bucketId);
  return queueLifecycle(async () => {
    if (shutdownAdmitted) throw new Error('Share bucket watchers are shut down');
    const bucket = await getBucket(bucketId);
    if (watcherStates.get(bucketId) === previous && previous?.status !== 'attached') {
      await attemptCatchUp(bucket);
    }
    return getBucketWatch(bucketId);
  });
}

async function retryScheduledWatcher(bucketId) {
  let bucket;
  try {
    bucket = await getBucket(bucketId);
  } catch (err) {
    if (err?.code === ERR_NOT_FOUND) {
      await detachWatcherNow(bucketId).catch(() => {
        console.error(`❌ sharing.watcher: could not close removed bucket=${bucketId}`);
      });
      watcherStates.delete(bucketId);
    } else {
      // Retry a transient registry read, without performing any folder work.
      recordWatcherFailure(bucketId, err);
    }
    return;
  }
  await attemptCatchUp(bucket);
}

async function attemptCatchUp(bucket) {
  // The attempt records its own failure and schedules recovery.
  await attachWatcherNow(bucket, { catchUp: true }).catch(() => {});
}

export async function attachAllWatchers() {
  const generation = shutdownGeneration;
  return queueLifecycle(() => {
    // An initialization queued before a newer shutdown must not reopen admission.
    // A fresh initialization queues behind the prior teardown before reopening.
    if (exitQuiesced || generation !== shutdownGeneration) return { attached: watchers.size };
    shutdownAdmitted = false;
    return attachAllWatchersNow();
  });
}

async function attachAllWatchersNow() {
  const buckets = await listBuckets();
  for (const bucket of buckets) {
    await attemptCatchUp(bucket);
  }
  // Re-export shares whose record changed after the last export — the in-memory
  // re-export debounce does not survive a restart (#11750).
  await reconcileSubscriptionsOnBoot().catch((err) => {
    console.error(`❌ sharing.watcher: subscription reconcile failed: ${watcherErrorCode(err)}`);
  });
  return { attached: watchers.size };
}

export async function shutdownAllWatchers() {
  shutdownAdmitted = true;
  shutdownGeneration++;
  return queueLifecycle(async () => {
    // Settle every close before releasing the queue, even when one fails. Failed
    // handles remain tracked so a later teardown can retry without orphaning them.
    const ids = new Set([...watcherStates.keys(), ...watchers.keys()]);
    const results = await Promise.allSettled([...ids].map(detachWatcherNow));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to close share bucket watchers');
  });
}

/**
 * Process-exit teardown: stop admission and drop further events, but leave the
 * handles open for process.exit to release. Closing a watcher stops
 * its native macOS handles synchronously on the main thread — several seconds
 * per bucket on a live install (#12853), long enough to starve every shutdown
 * timer behind it. Use shutdownAllWatchers() when the process keeps running.
 */
export function quiesceAllWatchersForExit() {
  shutdownAdmitted = true;
  shutdownGeneration++;
  exitQuiesced = true;
  for (const bucketId of watcherStates.keys()) {
    cancel(retryJobId(bucketId));
    setWatcherState(bucketId, DETACHED);
  }
}

export function listAttachedWatchers() {
  return [...watchers.keys()];
}
