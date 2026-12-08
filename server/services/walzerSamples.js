/**
 * Local permissive sample cache for the Music Designer's Walzer engine (#22108).
 *
 * Walzer's bundled permissive samples (CC0-1.0, Unlicense, MIT) are NOT
 * committed to git and are NOT fetched from GitHub at preview time. Instead,
 * an explicit user setup action downloads the pinned package's catalog into
 * `data/cache/walzer-samples/<version>/` (gitignored and backup-excluded),
 * verifying every file's SHA-256 prefix against the package manifest.
 */

import { createHash } from 'crypto';
import { mkdir, rename, stat, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { PATHS } from '../lib/paths.js';
import {
  WALZER_AUDIO_URL,
  WALZER_BUNDLED_BY_FILE,
  WALZER_BUNDLED_SAMPLES,
  WALZER_VERSION,
} from '../lib/walzerSampleCatalog.js';

const DOWNLOAD_CONCURRENCY = 6;
const MAX_SAMPLE_BYTES = 16 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export const getWalzerCacheDir = () => join(PATHS.data, 'cache', 'walzer-samples', WALZER_VERSION);

const isCachedFile = async (filePath) => {
  const info = await stat(filePath).catch(() => null);
  return !!info && info.isFile() && info.size > 0;
};

/**
 * Read-only readiness check for the local Walzer permissive sample cache.
 * Never downloads anything.
 */
export async function getWalzerStatus({ cacheDir = getWalzerCacheDir() } = {}) {
  const totalCount = WALZER_BUNDLED_SAMPLES.length;
  const present = await Promise.all(
    WALZER_BUNDLED_SAMPLES.map((entry) => isCachedFile(join(cacheDir, entry.file))),
  );
  const installedCount = present.filter(Boolean).length;
  const missingCount = totalCount - installedCount;
  const ready = missingCount === 0 && totalCount > 0;
  let message;
  if (ready) {
    message = `Walzer sound samples are installed (${installedCount}/${totalCount}).`;
  } else if (installedCount === 0) {
    message = `Walzer sounds are not installed yet (0/${totalCount}). Run setup to download the permissive sample set.`;
  } else {
    message = `Walzer sound cache is incomplete (${installedCount}/${totalCount}). Run setup to finish downloading.`;
  }
  return { ready, version: WALZER_VERSION, installedCount, totalCount, missingCount, message };
}

/**
 * Resolve a manifest-validated sample filename inside the local cache.
 * Returns null if the filename is not in the pinned permissive catalog or not cached.
 */
export async function resolveWalzerSamplePath(filename, { cacheDir = getWalzerCacheDir() } = {}) {
  if (typeof filename !== 'string' || !Object.hasOwn(WALZER_BUNDLED_BY_FILE, filename)) {
    return null;
  }
  const filePath = join(cacheDir, filename);
  return (await isCachedFile(filePath)) ? filePath : null;
}

const downloadSample = async (entry, cacheDir, fetchImpl) => {
  const url = `${WALZER_AUDIO_URL}${entry.file}`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to download ${entry.file}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SAMPLE_BYTES) {
    throw new Error(`Unexpected size for ${entry.file} (${bytes.byteLength} bytes)`);
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (!digest.startsWith(entry.hash)) {
    throw new Error(`Integrity check failed for ${entry.file} (expected ${entry.hash}, got ${digest.slice(0, entry.hash.length)})`);
  }
  const destPath = join(cacheDir, entry.file);
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmpPath, bytes);
    await rename(tmpPath, destPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
};

let activeDefaultSetup = null;
const activeListeners = new Set();

const notifyListeners = (line) => {
  for (const listener of activeListeners) {
    try {
      listener(line);
    } catch {
      // Ignore closed SSE listener errors.
    }
  }
};

const runSetup = async ({ cacheDir, fetchImpl, emit }) => {
  await mkdir(cacheDir, { recursive: true });
  const missing = [];
  for (const entry of WALZER_BUNDLED_SAMPLES) {
    if (!(await isCachedFile(join(cacheDir, entry.file)))) {
      missing.push(entry);
    }
  }
  const total = WALZER_BUNDLED_SAMPLES.length;
  let done = total - missing.length;
  if (missing.length === 0) {
    emit(`All ${total} Walzer samples are already cached.`);
    const status = await getWalzerStatus({ cacheDir });
    return { outcome: 'ready', status, downloaded: 0 };
  }

  emit(`Downloading ${missing.length} permissive Walzer samples (${WALZER_VERSION})…`);
  let cursor = 0;
  let downloaded = 0;
  let firstError = null;

  const worker = async () => {
    while (cursor < missing.length && !firstError) {
      const entry = missing[cursor++];
      try {
        await downloadSample(entry, cacheDir, fetchImpl);
        downloaded += 1;
        done += 1;
        if (downloaded === 1 || downloaded === missing.length || downloaded % 20 === 0) {
          emit(`Cached ${done}/${total} samples (${entry.file})`);
        }
      } catch (err) {
        firstError = err;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, missing.length) }, worker));
  const status = await getWalzerStatus({ cacheDir });
  if (firstError) {
    console.log(`⚠️ Walzer sample setup stopped at ${done}/${total}: ${firstError.message}`);
    return { outcome: 'error', error: firstError.message, status, downloaded };
  }
  console.log(`🎹 Cached ${downloaded} Walzer ${WALZER_VERSION} permissive samples (${status.installedCount}/${total})`);
  return { outcome: 'ready', status, downloaded };
};

/**
 * Download missing permissive samples from the pinned walzerjs catalog into the
 * local cache. Concurrent requests against the default cache share one run.
 */
export async function setupWalzerSamples({ cacheDir, fetchImpl = fetch, onLine } = {}) {
  const isDefault = !cacheDir;
  const targetDir = cacheDir || getWalzerCacheDir();

  if (!isDefault) {
    return runSetup({ cacheDir: targetDir, fetchImpl, emit: (line) => onLine?.(line) });
  }

  if (onLine) activeListeners.add(onLine);
  try {
    if (!activeDefaultSetup) {
      activeDefaultSetup = runSetup({
        cacheDir: targetDir,
        fetchImpl,
        emit: notifyListeners,
      }).finally(() => {
        activeDefaultSetup = null;
      });
    }
    return await activeDefaultSetup;
  } finally {
    if (onLine) activeListeners.delete(onLine);
  }
}
