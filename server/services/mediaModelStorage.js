/**
 * Read-only storage inventory for downloaded media models.
 *
 * The Media Models route and System Resources report both need the same view of
 * Hugging Face cache directories. Keep that knowledge here so cache overrides,
 * friendly labels, and byte totals cannot drift between the two surfaces.
 */

import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS, dirSize, formatBytes } from '../lib/fileUtils.js';
import {
  getHfCacheRoot, listLinkedSharedBlobs, scanSharedBlobStore,
} from '../lib/hfCache.js';
import { loadMediaModels } from '../lib/mediaModels.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { assertDriveConnected, isOnMissingDrive } from '../lib/mediaModels/driveConnection.js';

const buildAppModels = () => {
  const registry = loadMediaModels();
  const labels = {
    'black-forest-labs--FLUX.1-schnell': 'Flux 1 Schnell (Image)',
    'black-forest-labs--FLUX.1-dev': 'Flux 1 Dev (Image)',
  };
  const addEntry = (entry, suffix) => {
    if (!entry.repo) return;
    labels[entry.repo.replace(/\//g, '--')] = `${entry.name} ${suffix}`;
  };
  for (const model of [...(registry.video?.macos || []), ...(registry.video?.windows || [])]) {
    addEntry(model, '(Video)');
  }
  for (const encoder of registry.textEncoders || []) {
    addEntry({ name: encoder.label, repo: encoder.repo }, '(Text Encoder)');
  }
  return labels;
};

const APP_MODELS = buildAppModels();

/** Whether a store's folder exists. A strict read rejects when it cannot tell. */
async function storeFolderExists(path, strict) {
  if (!strict) return existsSync(path);
  await assertDriveConnected(path);
  return stat(path).then(
    (entry) => entry.isDirectory(),
    (err) => {
      if (err?.code === 'ENOENT') return false;
      throw err;
    },
  );
}

/** The bytes under `path`, or null when they cannot be measured. */
async function measuredBytes(path) {
  try {
    await assertDriveConnected(path);
    return await dirSize(path, { strict: true });
  } catch (err) {
    console.log(`⚠️ Could not measure ${path}: ${err.message}`);
    return null;
  }
}

/** A strict read rejects when any part is unreadable. A lenient one gives that repo a null size. */
export async function listHfModelStorage({ strict = false } = {}) {
  const hubDir = getHfCacheRoot();
  const hubPresent = await storeFolderExists(hubDir, strict);
  const entries = hubPresent
    ? (await readdir(hubDir)).filter((name) => name.startsWith('models--'))
    : [];

  // Scanned first: without a shared store no model can link into one, and the
  // per-model symlink walk is skipped.
  const store = hubPresent ? await scanSharedBlobStore(hubDir) : { bytes: 0, files: new Map() };
  const mayLink = store.files.size > 0 || store.unreadable;
  const linkedBlobs = new Set();
  const models = await mapWithConcurrency(entries, 4, async (dirName) => {
    const modelKey = dirName.replace('models--', '');
    const [org, ...nameParts] = modelKey.split('--');
    const name = nameParts.join('--');
    // A model dir can be mostly links into the shared blob store; count those
    // bytes so the row reflects what deleting it frees (or at least what it uses).
    const [ownSize, linked] = await Promise.all([
      strict ? dirSize(join(hubDir, dirName), { strict }) : measuredBytes(join(hubDir, dirName)),
      mayLink
        ? listLinkedSharedBlobs(hubDir, dirName, { sharedRoot: store.sharedRoot, sharedFiles: store.files })
        : new Map(),
    ]);
    let sharedSize = 0;
    for (const bytes of linked.values()) sharedSize += bytes;
    const size = ownSize == null ? null : ownSize + sharedSize;
    for (const target of linked.keys()) linkedBlobs.add(target);
    return {
      id: dirName,
      org,
      name,
      repo: `${org}/${name}`,
      label: APP_MODELS[modelKey] || null,
      size,
      sizeHuman: size == null ? 'Size unknown' : formatBytes(size),
      sharedBytes: sharedSize,
    };
  });

  // Shared blobs can back several models, so the total counts each blob once:
  // the per-model own bytes plus the whole shared store (referenced or leaked).
  let unreferencedBytes = 0;
  for (const [target, bytes] of store.files) if (!linkedBlobs.has(target)) unreferencedBytes += bytes;

  models.sort((a, b) => b.size - a.size);
  return {
    hubDir,
    models,
    sharedStore: { bytes: store.bytes, unreferencedBytes },
    totalBytes: models.reduce((sum, model) => sum + (model.size == null ? 0 : model.size - model.sharedBytes), 0) + store.bytes,
  };
}

export async function listLoraStorage({ strict = false } = {}) {
  if (!await storeFolderExists(PATHS.loras, strict)) return { loras: [], totalBytes: 0 };
  const loras = [];
  for (const filename of await readdir(PATHS.loras)) {
    if (!filename.endsWith('.safetensors')) continue;
    const info = await stat(join(PATHS.loras, filename));
    loras.push({
      filename,
      name: filename.replace(/^lora-/, '').replace(/\.safetensors$/, ''),
      size: info.size,
      sizeHuman: formatBytes(info.size),
    });
  }
  loras.sort((a, b) => b.size - a.size);
  return {
    loras,
    totalBytes: loras.reduce((sum, lora) => sum + lora.size, 0),
  };
}

/** What the Media page lists. A `diskUsage` figure is null when its folder could not be read. */
export async function getMediaModelStorage() {
  const [hf, loraStorage, images, videos, hubAway, lorasAway] = await Promise.all([
    listHfModelStorage(),
    listLoraStorage(),
    measuredBytes(PATHS.images),
    measuredBytes(PATHS.videos),
    isOnMissingDrive(getHfCacheRoot()),
    isOnMissingDrive(PATHS.loras),
  ]);

  return {
    models: hf.models,
    loras: loraStorage.loras,
    hubDir: hf.hubDir,
    diskUsage: {
      models: hubAway ? null : hf.totalBytes,
      loras: lorasAway ? null : loraStorage.totalBytes,
      images,
      videos,
    },
  };
}
