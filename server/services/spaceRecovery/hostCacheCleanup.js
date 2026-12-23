/**
 * Measure and clear the allowlisted developer-tool caches in `lib/hostCaches.js`.
 *
 * A cache is cleared only when it is a real folder inside the home directory and no running process
 * may be using it. The folder itself is kept; only its contents go.
 */

import { homedir } from 'os';
import { join } from 'path';
import { lstat, readdir, realpath } from 'fs/promises';
import { dirSize, rmGuarded } from '../../lib/fileCore.js';
import { isHostCacheBusy, resolveHostCaches } from '../../lib/hostCaches.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { snapshotProcesses } from '../../lib/processSnapshot.js';

// Below this a cache is not worth a row or a rebuild.
const MIN_CACHE_BYTES = 50 * 1024 * 1024;

/** Every running command line, or `null` when the list could not be read (always on Windows). */
const listRunningCommands = () => snapshotProcesses().then((rows) => rows.map((row) => row.command)).catch(() => null);

/** 'ready', 'missing', or 'redirected' for a symlink or a folder that resolves outside the home directory. */
async function inspectCacheFolder(path, home) {
  const entry = await lstat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return 'missing';
  if (!entry.isDirectory()) return 'redirected';
  const [realHome, realCache] = await Promise.all([realpath(home), realpath(path)]);
  return realCache !== realHome && isPathInsideDir(realHome, realCache) ? 'ready' : 'redirected';
}

/** The caches worth clearing. `estimatedBytes: null` means the folder could not be measured in time. */
export async function listHostCaches({ home = homedir(), listCommands = listRunningCommands, minBytes = MIN_CACHE_BYTES } = {}) {
  const commands = await listCommands();
  const rows = await Promise.all(resolveHostCaches({ home }).map(async (cache) => {
    if (await inspectCacheFolder(cache.path, home).catch(() => 'missing') !== 'ready') return null;
    const estimatedBytes = await dirSize(cache.path, { strict: true }).catch(() => null);
    if (estimatedBytes !== null && estimatedBytes < minBytes) return null;
    return {
      id: cache.id, label: cache.label, kind: 'cache', risk: 'low', reason: cache.reason,
      estimatedBytes, busy: isHostCacheBusy(cache, commands), action: { type: 'space-recovery', id: cache.id },
    };
  }));
  return rows.filter(Boolean).sort((a, b) => (b.estimatedBytes ?? 0) - (a.estimatedBytes ?? 0));
}

/** Clear one allowlisted cache. Returns `{ id, label, status: 'cleared' | 'skipped' | 'failed', reason }`. */
export async function clearHostCache(id, { home = homedir(), listCommands = listRunningCommands } = {}) {
  const cache = resolveHostCaches({ home }).find((entry) => entry.id === id);
  if (!cache) return { id, label: id, status: 'skipped', reason: 'Not a cache PortOS can clear on this machine.' };
  const outcome = (status, reason = null) => ({ id, label: cache.label, status, reason });

  const folder = await inspectCacheFolder(cache.path, home);
  if (folder === 'missing') return outcome('skipped', 'Already empty.');
  if (folder === 'redirected') return outcome('skipped', 'The cache folder points to another location, so it was left alone.');
  // Read the process list last, right before deleting.
  if (isHostCacheBusy(cache, await listCommands())) return outcome('skipped', 'Its tool may be running. Try again when it finishes.');

  let kept = 0;
  for (const entry of await readdir(cache.path)) {
    // `rm` unlinks a symlink without following it, so nothing outside the cache is touched.
    await rmGuarded(join(cache.path, entry), { recursive: true, force: true, maxRetries: 2 }).catch(() => { kept += 1; });
  }
  console.log(`🧹 Cleared ${cache.label}${kept ? ` (${kept} item(s) could not be removed)` : ''}`);
  return kept ? outcome('failed', `${kept} item(s) could not be removed.`) : outcome('cleared');
}
