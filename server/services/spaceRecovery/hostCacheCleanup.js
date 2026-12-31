/**
 * Measure and clear the allowlisted developer-tool caches in `lib/hostCaches.js`.
 *
 * A cache is cleared only at its exact allowlisted location, with no link anywhere on the way from the
 * home directory, and while no running process may be using it. The folder itself is kept.
 */

import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { lstat, readdir } from 'node:fs/promises';
import { dirSize, rmGuarded } from '../../lib/fileCore.js';
import { isHostCacheBusy, resolveHostCaches } from '../../lib/hostCaches.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { snapshotProcesses } from '../../lib/processSnapshot.js';

// Below this a cache is not worth a row or a rebuild.
const MIN_CACHE_BYTES = 50 * 1024 * 1024;
// Each measurement walks a whole cache folder in its own process.
const MEASURE_CONCURRENCY = 3;

/** Every running command line, or `null` when the list could not be read (always on Windows). */
const listRunningCommands = () => snapshotProcesses().then((rows) => rows.map((row) => row.command)).catch(() => null);

/** 'ready', 'missing', or 'redirected' when any folder below home on the way to the cache is a link. */
async function inspectCacheFolder(path, home) {
  let current = home;
  for (const part of relative(home, path).split(sep)) {
    current = join(current, part);
    const entry = await lstat(current).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return 'missing';
    if (!entry.isDirectory()) return 'redirected';
  }
  return 'ready';
}

/** The caches worth clearing, or only `id`. `estimatedBytes: null` means the folder could not be measured in time. */
export async function listHostCaches({ home = homedir(), listCommands = listRunningCommands, minBytes = MIN_CACHE_BYTES, id } = {}) {
  const commands = await listCommands();
  const caches = resolveHostCaches({ home }).filter((cache) => id === undefined || cache.id === id);
  const rows = await mapWithConcurrency(caches, MEASURE_CONCURRENCY, async (cache) => {
    if (await inspectCacheFolder(cache.path, home).catch(() => 'missing') !== 'ready') return null;
    const estimatedBytes = await dirSize(cache.path, { strict: true }).catch(() => null);
    if (estimatedBytes !== null && estimatedBytes < minBytes) return null;
    return {
      id: cache.id, label: cache.label, kind: 'cache', risk: 'low', reason: cache.reason,
      estimatedBytes, busy: isHostCacheBusy(cache, commands), action: { type: 'space-recovery', id: cache.id },
    };
  });
  return rows.filter(Boolean).sort((a, b) => (b.estimatedBytes ?? 0) - (a.estimatedBytes ?? 0));
}

/** Clear one allowlisted cache. Returns `{ id, label, status: 'cleared' | 'skipped' | 'failed', reason }`. */
export async function clearHostCache(id, { home = homedir(), listCommands = listRunningCommands } = {}) {
  const cache = resolveHostCaches({ home }).find((entry) => entry.id === id);
  if (!cache) return { id, label: id, status: 'skipped', reason: 'Not a cache PortOS can clear on this machine.' };
  const outcome = (status, reason = null) => ({ id, label: cache.label, status, reason });

  if (isHostCacheBusy(cache, await listCommands())) return outcome('skipped', 'Its tool may be running. Try again when it finishes.');
  // Inspect the folder last, right before deleting from it.
  const folder = await inspectCacheFolder(cache.path, home);
  if (folder === 'missing') return outcome('skipped', 'Already empty.');
  if (folder === 'redirected') return outcome('skipped', 'The cache folder is reached through a link, so it was left alone.');

  let kept = 0;
  for (const entry of await readdir(cache.path)) {
    // `rm` unlinks a symlink without following it, so nothing outside the cache is touched.
    await rmGuarded(join(cache.path, entry), { recursive: true, force: true, maxRetries: 2 }).catch(() => { kept += 1; });
  }
  console.log(`🧹 Cleared ${cache.label}${kept ? ` (${kept} item(s) could not be removed)` : ''}`);
  return kept ? outcome('failed', `${kept} item(s) could not be removed.`) : outcome('cleared');
}
