/**
 * Share Bucket — find the files this install shared that still name the place they were taken, and replace them.
 *
 * Exports leave the place out, but a bucket filled by an earlier version keeps its old blobs, and everyone who can
 * open the folder can read them. A clean copy comes from the blob itself, not from a new export: the library file may
 * be gone, and the bucket must not receive newer records as a side effect. An old blob goes only when no manifest in
 * the bucket names it any more. The library never changes.
 */

import { join } from 'path';
import { existsSync } from 'fs';
import { lstat } from 'fs/promises';
import { copyFileGuarded, rmGuarded, sha256File } from '../../lib/fileUtils.js';
import { codedError } from '../../lib/codedError.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { createSharedCopyDir, removeSharedCopyDir } from '../../lib/sharing/sharedCopies.js';
import { namesLocation } from '../../lib/sharing/withoutLocation.js';
import { getInstanceId } from '../instanceIdentity.js';
import {
  ERR_PATH_UNUSABLE, assertPathUsable, bucketBlobPath, bucketBlobSidecarPath, getBucket, isHexHash, sanitizeAssetFilename,
} from './buckets.js';
import { SIDECAR_MAX_BYTES } from './assetLimits.js';
import { readBucketFile } from './bucketRead.js';
import { listIndexedAssets, withAssetIndex } from './bucketAssetIndex.js';
import { copyBlobWithoutLocation, writeSharedSidecar } from './exporter.js';
import { manifestRefs, readAllManifests, swapManifestHashes } from './manifest.js';

const blobKind = (kind) => (kind === 'video' ? 'video' : 'image');
const namedHashes = (manifests) => new Set(manifests.flatMap(({ manifest }) => manifestRefs(manifest, { named: true })).map((ref) => ref?.hash));

/** Whether the blob names a place; null when it is missing, altered or not readable. */
async function inspect(bucketPath, { hash, kind }) {
  const path = bucketBlobPath(bucketPath, hash);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || await sha256File(path).catch(() => null) !== hash) return null;
  return namesLocation(path, blobKind(kind));
}

/**
 * The files this install put into the bucket. `inUse`: one of its manifests names the file. `shared`: a manifest of
 * another install names it. Each file is `located`, clean or `unchecked`.
 */
async function scan(bucket, senderInstanceId) {
  const manifests = await readAllManifests(bucket.path);
  const isOwn = ({ manifest }) => manifest.senderInstanceId === senderInstanceId;
  const others = namedHashes(manifests.filter((entry) => !isOwn(entry)));
  const files = new Map();
  const unhashed = new Set();
  const add = ({ hash, kind, ref }, inUse) => {
    const file = files.get(hash) || { hash, kind, inUse, shared: others.has(hash), refs: new Set() };
    files.set(hash, file);
    file.refs.add(ref);
  };
  for (const ref of manifests.filter(isOwn).flatMap(({ manifest }) => manifestRefs(manifest))) {
    if (!sanitizeAssetFilename(ref?.ref)) continue;
    if (isHexHash(ref.hash)) add(ref, true);
    // The first share format stored files by name, so nothing proves that the bytes are still the ones shared.
    else if (existsSync(join(bucket.path, 'assets', ref.kind === 'video' ? 'videos' : 'images', ref.ref))) unhashed.add(ref.ref);
  }
  // A record that was shared again rewrote its manifest, and nothing names its old files any more.
  for (const asset of await listIndexedAssets(bucket)) {
    if (files.has(asset.hash) || existsSync(bucketBlobPath(bucket.path, asset.hash))) add(asset, false);
  }
  const checked = await mapWithConcurrency([...files.values()], 4, async (file) => {
    const located = await inspect(bucket.path, file);
    return { ...file, name: [...file.refs].join(', '), located: located === true, unchecked: located === null };
  });
  return { files: checked, unchecked: [...unhashed, ...checked.filter((file) => file.unchecked).map((file) => file.name)] };
}

const countChecked = (files) => files.filter((file) => !file.unchecked).length;
const names = (files) => files.map((file) => file.name);
const onlyOthers = (file) => file.shared && !file.inUse;

/**
 * `located`: can be replaced. `kept`: only another install's share still names it, so only that install can replace it.
 * `unchecked`: PortOS could not tell. `checked`: how many files it could.
 */
export async function checkBucketLocations(bucketId) {
  const bucket = await getBucket(bucketId);
  await assertPathUsable(bucket.path, { write: false });
  const { files, unchecked } = await scan(bucket, await getInstanceId());
  const located = files.filter((file) => file.located);
  return {
    checked: countChecked(files),
    located: names(located.filter((file) => !onlyOthers(file))),
    kept: names(located.filter(onlyOthers)),
    unchecked,
  };
}

/** The hash of a clean copy of one blob, written next to it with the same sidecar; null when it cannot be made. */
async function addCleanCopy(bucketPath, { hash, kind, refs }) {
  const dir = await createSharedCopyDir();
  try {
    const source = join(dir, [...refs][0]);
    await copyFileGuarded(bucketBlobPath(bucketPath, hash), source);
    if (await sha256File(source) !== hash) return null;
    const clean = await copyBlobWithoutLocation(source, blobKind(kind), bucketPath);
    if (!clean) return null;
    // The old file is deleted next, so the bytes in the folder must be whole. An earlier copy can have been cut short
    // by a full disk or a restart; without it the next run writes a new one.
    if (await sha256File(bucketBlobPath(bucketPath, clean)) !== clean) {
      await rmGuarded(bucketBlobPath(bucketPath, clean));
      return null;
    }
    const sidecar = await readBucketFile(bucketPath, bucketBlobSidecarPath(bucketPath, hash), SIDECAR_MAX_BYTES).catch(() => null);
    if (sidecar) await writeSharedSidecar(bucketPath, clean, sidecar);
    return clean;
  } finally { await removeSharedCopyDir(dir); }
}

/** Another install can have deleted the same file at the same time, so a file that is gone counts as deleted. */
async function deleteBlob(bucketPath, hash) {
  try {
    for (const path of [bucketBlobPath(bucketPath, hash), bucketBlobSidecarPath(bucketPath, hash)]) await rmGuarded(path, { force: true });
    return true;
  } catch (err) {
    console.warn(`⚠️ sharing.locations: old file not deleted: ${err.code || 'unknown'}`);
    return false;
  }
}

const queueReplace = createKeyCachedQueue();

/** Replace the located files. `located` lists the ones that are still there, `kept` the ones another install's share names. */
export const replaceBucketLocations = (bucketId) => queueReplace(bucketId, async () => {
  const bucket = await getBucket(bucketId);
  await assertPathUsable(bucket.path);
  await withAssetIndex(bucket, () => {}); // takes an old index out of the bucket
  const senderInstanceId = await getInstanceId();
  const { files, unchecked } = await scan(bucket, senderInstanceId);
  const located = files.filter((file) => file.located);
  const clean = new Map();
  try {
    for (const file of located.filter(({ inUse }) => inUse)) {
      const hash = await addCleanCopy(bucket.path, file);
      if (hash) clean.set(file.hash, hash);
    }
    await swapManifestHashes(bucket.path, senderInstanceId, clean);
  } catch (err) {
    if (!err?.syscall) throw err;
    throw codedError(`PortOS could not write to this bucket's folder (${err.code}). No old file was deleted.`, ERR_PATH_UNUSABLE);
  }
  const named = namedHashes(await readAllManifests(bucket.path));
  const result = { checked: countChecked(files), replaced: [], located: [], kept: [], unchecked };
  for (const file of located) {
    const uncleaned = file.inUse && !clean.has(file.hash);
    const outcome = uncleaned ? 'located'
      : named.has(file.hash) ? 'kept'
        : await deleteBlob(bucket.path, file.hash) ? 'replaced' : 'located';
    result[outcome].push(file.name);
  }
  console.log(`🧭 sharing: bucket=${bucket.id} locations replaced=${result.replaced.length} left=${result.located.length} kept=${result.kept.length} unchecked=${unchecked.length}`);
  return result;
});
