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

import { join, basename, sep } from 'path';
import { processManifest, processBacklog, handleUnshare, sharingEvents } from './importer.js';
import { getBucket, listBuckets, ensureBucketLayout } from './buckets.js';
import { isManifestPruning, pruneBucketManifests } from './manifest.js';
import { reconcileSubscriptionsOnBoot } from './subscriptions.js';
import { getInstanceId } from '../instanceIdentity.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';

const watchers = new Map(); // bucketId → fsWatcher instance
const backlogQueues = new Map(); // bucketId → { running: Promise, queued: Promise|null }
const queueLifecycle = createFileWriteQueue();
let shutdownAdmitted = false;
let shutdownGeneration = 0;
// Terminal: set only on the way to process.exit (quiesceAllWatchersForExit).
let exitQuiesced = false;

// Strict JSON reads expose UNREADABLE_STORE to API callers.
function watcherErrorCode(err) {
  if (err?.code === 'UNREADABLE_STORE') return 'UNREADABLE_JSON_FILE';
  return err?.code ?? err?.name ?? 'Error';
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
  return queueLifecycle(() => attachWatcherNow(bucketId));
}

async function attachWatcherNow(bucketId) {
  const existing = watchers.get(bucketId);
  if (existing) {
    await existing.close();
    watchers.delete(bucketId);
  }
  const bucket = await getBucket(bucketId);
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
  const live = (handler) => async (path) => { if (!exitQuiesced) await handler(path); };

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
  w.on('error', (err) => {
    console.error(`❌ sharing.watcher: bucket=${bucketId} ${watcherErrorCode(err)}`);
  });
  watchers.set(bucketId, w);
  sharingEvents.emit('watcher-attached', { bucketId, manifestsDir });
  console.log(`👁️  sharing.watcher: attached bucket=${bucketId}`);
  return w;
}

export async function detachWatcher(bucketId) {
  return queueLifecycle(() => detachWatcherNow(bucketId));
}

async function detachWatcherNow(bucketId) {
  const w = watchers.get(bucketId);
  if (!w) return;
  await w.close();
  watchers.delete(bucketId);
  sharingEvents.emit('watcher-detached', { bucketId });
}

export async function attachAllWatchers() {
  const generation = shutdownGeneration;
  return queueLifecycle(() => {
    // An initialization queued before a newer shutdown must not reopen admission.
    // A fresh initialization queues behind the prior teardown before reopening.
    if (generation !== shutdownGeneration) return { attached: watchers.size };
    shutdownAdmitted = false;
    return attachAllWatchersNow();
  });
}

async function attachAllWatchersNow() {
  const buckets = await listBuckets();
  const localInstanceId = await getInstanceId().catch(() => null);
  for (const b of buckets) {
    await attachWatcherNow(b.id).catch((err) => {
      console.error(`❌ sharing.watcher: failed to attach bucket=${b.id}: ${watcherErrorCode(err)}`);
    });
    // Catch up on any manifests that arrived while we were offline.
    await processBacklog(b.id).catch((err) => {
      console.error(`❌ sharing.watcher: backlog process failed bucket=${b.id}: ${watcherErrorCode(err)}`);
    });
    // One-shot prune on boot: handles long-lived buckets where this instance
    // rarely exports (post-export prune wouldn't fire often enough).
    if (localInstanceId) {
      await pruneBucketManifests(b, { localInstanceId }).catch((err) => {
        console.error(`❌ sharing.watcher: prune failed bucket=${b.id}: ${watcherErrorCode(err)}`);
      });
    }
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
    const results = await Promise.allSettled([...watchers.keys()].map(detachWatcherNow));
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
}

export function listAttachedWatchers() {
  return [...watchers.keys()];
}
