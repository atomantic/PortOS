/**
 * Disk-cached, single-flight state machine for a remote model catalog: TTL freshness, retry backoff after a failed refresh, and last-good fallback.
 *
 * Storage: `cache` — a disposable, machine-local JSON file written with `atomicWrite`; a corrupt or stale-version file is ignored and refetched.
 */
import { readFile } from 'node:fs/promises';
import { atomicWrite } from '../fileUtils.js';

/**
 * @param {object} options
 * @param {string} options.label        Human name used in the refresh error message.
 * @param {string} options.source       Public source URL echoed in every snapshot.
 * @param {string} options.cachePath    Disk cache file.
 * @param {string} options.version      Cache version; a mismatched file is discarded.
 * @param {number} options.ttl          Freshness window in ms.
 * @param {number} options.retry        Backoff in ms after a failed refresh.
 * @param {(disk: object) => object|null} options.readDisk  Validates a version-matched file and returns `{ fetchedAt, ...payload }` or null.
 * @param {() => Promise<object>} options.fetchLive         Fetches live data; resolves to the payload (without `fetchedAt`) or throws.
 * @param {(entry: object|null) => object} options.project  Maps the cached entry to the caller-facing fields.
 * @param {() => number} [options.now]
 */
export function createCachedRemoteCatalog({
  label,
  source,
  cachePath,
  version,
  ttl,
  retry,
  readDisk,
  fetchLive,
  project,
  now = Date.now,
}) {
  let cached = null;
  let loading = null;
  let pending = null;
  let pendingForced = false;
  let retryAt = 0;
  let error = null;
  const present = () => ({
    ...project(cached),
    source,
    fetchedAt: cached?.fetchedAt ?? null,
    stale: !cached || now() - cached.fetchedAt >= ttl || !!error,
    bundled: !cached,
    error,
  });
  // One shared promise: an overlapping caller waits for the disk load instead of seeing the bundled list.
  const read = () => (loading ||= load());
  async function load() {
    const disk = await readFile(cachePath, 'utf8').then(JSON.parse).catch(() => null);
    const entry = disk?.version === version ? readDisk(disk) : null;
    if (entry && Number.isFinite(entry.fetchedAt) && entry.fetchedAt <= now()) cached = entry;
  }
  async function refresh() {
    try {
      const payload = await fetchLive();
      cached = { fetchedAt: now(), ...payload };
      error = null;
      retryAt = 0;
      // A disk failure must not throw away a valid in-memory catalog; it only surfaces as a refresh error.
      await atomicWrite(cachePath, { version, ...cached });
    } catch (err) {
      error = `${label} refresh unavailable: ${err.message}`;
      retryAt = now() + retry;
    }
    return present();
  }
  const api = {
    current: present,
    /** Loads the persisted cache only; never fetches the remote source. */
    ready: read,
    async get({ refresh: force = false } = {}) {
      if (pending) {
        if (force && !pendingForced) return pending.then(() => api.get({ refresh: true }));
        return pending;
      }
      pendingForced = force;
      pending = (async () => {
        await read();
        if (!force && (now() < retryAt || (cached && now() - cached.fetchedAt < ttl))) return present();
        return refresh();
      })().finally(() => { pending = null; });
      return pending;
    },
  };
  return api;
}
