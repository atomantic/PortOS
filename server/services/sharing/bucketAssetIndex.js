/**
 * What this computer's exports put into a share bucket: `<sourcePath>:<mtimeMs>:<size>[:<check>] → <hash>`.
 *
 * A re-export of an unchanged file finds its blob here and skips the check, the hash and the copy. The filming location
 * check (`bucketLocations.js`) finds blobs here that no manifest names any more. The keys are local paths, so the index
 * stays in this install's data folder. Earlier versions kept it in the bucket; the next write moves it out.
 */

import { basename, dirname, join } from 'node:path';
import { PATHS, atomicWrite, readJSONFile, rmGuarded } from '../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { isPlainObject } from '../../lib/objects.js';
import { withoutLocalPaths } from '../../lib/sharing/withoutLocalPaths.js';
import { bucketBlobIndexPath, isHexHash } from './buckets.js';
import { readBucketJson } from './bucketRead.js';

const KIND_BY_FOLDER = Object.freeze({ videos: 'video', images: 'image', 'image-refs': 'image-ref' });

const assetIndexPath = (bucketId) => join(PATHS.data, 'sharing', 'asset-index', `${bucketId}.json`);

/** `entries` of this computer. `moving`: some are still in the bucket. `others`: what other computers left there. */
async function loadAssetIndex(bucket) {
  const shared = await readBucketJson(bucket.path, bucketBlobIndexPath(bucket.path));
  const { own = [], others = [] } = Object.groupBy(Object.entries(isPlainObject(shared) ? shared : {}),
    ([key]) => (withoutLocalPaths(key) === key ? 'others' : 'own'));
  // Rebuildable: a miss checks, hashes and copies the library file again.
  const local = await readJSONFile(assetIndexPath(bucket.id), {}, { logError: false });
  return { entries: { ...Object.fromEntries(own), ...local }, moving: own.length > 0, others };
}

// Two exports of one bucket can run at the same time; each adds its entries to what the other one saved.
const queueIndexWrite = createKeyCachedQueue();

/** Run `fn` with the bucket's entries, and save the ones it adds. */
export async function withAssetIndex(bucket, fn) {
  const { entries, moving } = await loadAssetIndex(bucket);
  const known = Object.keys(entries).length;
  const result = await fn(entries);
  if (moving || Object.keys(entries).length !== known) {
    await queueIndexWrite(bucket.id, async () => {
      const saved = await loadAssetIndex(bucket);
      await atomicWrite(assetIndexPath(bucket.id), { ...saved.entries, ...entries });
      if (saved.moving) await leaveBucketIndex(bucket, saved.others);
    });
  }
  return result;
}

/** Take this computer's paths out of the bucket. Another computer needs its own entries to find what it shared. */
async function leaveBucketIndex(bucket, others) {
  const path = bucketBlobIndexPath(bucket.path);
  await (others.length ? atomicWrite(path, Object.fromEntries(others)) : rmGuarded(path, { force: true })).catch((err) => {
    console.warn(`⚠️ sharing: bucket=${bucket.id} still holds the old asset index: ${err.code || 'unknown'}`);
  });
}

/** What this install's exports put into the bucket, as `{ hash, kind, ref }`, also when no manifest names it any more. */
export async function listIndexedAssets(bucket) {
  const { entries } = await loadAssetIndex(bucket);
  return Object.entries(entries).flatMap(([key, hash]) => {
    const sourcePath = key.replace(/:[\d.]+:\d+(?::no-location[^:]*)?$/, '');
    const kind = KIND_BY_FOLDER[basename(dirname(sourcePath))];
    return kind && isHexHash(hash) ? [{ hash, kind, ref: basename(sourcePath) }] : [];
  });
}

/** Drop the index of a bucket that is no longer registered. */
export const removeAssetIndex = (bucketId) => queueIndexWrite(bucketId, () => rmGuarded(assetIndexPath(bucketId), { force: true }));
