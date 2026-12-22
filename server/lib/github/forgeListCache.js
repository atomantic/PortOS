/**
 * `createForgeListCache({ ttlMs, shouldCache })` — a short per-key result cache with single-flight
 * loading, for forge list reads (`GET /api/apps/pull-requests|issues`) and host probe reads.
 *
 * Open GET routes that probe the host pass `refresh: !reuseProbe`, so a caller without host control
 * cannot start one probe per request while the operator still reads fresh (#25250).
 *
 * A fresh entry answers without spawning `git`/`gh`/`glab`; concurrent misses share one load; a
 * result `shouldCache` rejects (a transient forge failure) is never stored, so the next call
 * retries. `refresh: true` skips the stored entry (and joins only other refreshes, never an older
 * non-refresh load), then stores its answer. `invalidate(key)` drops one entry after a mutation.
 *
 * `staleWhileRevalidateMs` (default 0 = off) adds a window after expiry in which the stale value
 * is served at once while one background load refreshes it (a failed or `shouldCache`-rejected
 * background load leaves the stale entry to age out). `refresh: true` and `invalidate(key)` never
 * serve stale data: the former loads synchronously, the latter drops the entry outright.
 */
import { createSingleFlight } from '../singleFlight.js';

export const FORGE_LIST_CACHE_TTL_MS = 30_000;

// How long an open GET answers a caller without host control from the last host probe (#25250).
export const PROBE_REUSE_MS = 60_000;

// A forge page reopened within this long after its TTL lapses paints the stale list immediately.
export const FORGE_LIST_CACHE_SWR_MS = 5 * 60_000;

export function createForgeListCache({
  ttlMs = FORGE_LIST_CACHE_TTL_MS,
  staleWhileRevalidateMs = 0,
  shouldCache = () => true,
  now = () => Date.now(),
} = {}) {
  const entries = new Map(); // key -> { value, expiresAt }
  const flights = createSingleFlight();
  const generations = new Map(); // key -> invalidation count

  const runLoad = (flightKey, key, load) => flights.run(flightKey, async () => {
    const generation = generations.get(key) || 0;
    const value = await load();
    // An invalidate() that landed while this load was in flight means the value may predate the mutation.
    if (shouldCache(value) && (generations.get(key) || 0) === generation) {
      entries.set(key, { value, expiresAt: now() + ttlMs });
    }
    return value;
  });

  async function get(key, load, { refresh = false } = {}) {
    if (refresh) return runLoad(`refresh:${key}`, key, load);
    const hit = entries.get(key);
    if (hit && hit.expiresAt > now()) return hit.value;
    if (hit && hit.expiresAt + staleWhileRevalidateMs > now()) {
      // Detached on purpose: this caller already has its answer, so a failed refresh is logged, not thrown.
      runLoad(key, key, load).catch(err => console.log(`⏳ forge list cache: background refresh of ${key} failed: ${err?.message || err}`));
      return hit.value;
    }
    return runLoad(key, key, load);
  }

  const invalidate = (key) => {
    entries.delete(key);
    generations.set(key, (generations.get(key) || 0) + 1);
  };
  const clear = () => { entries.clear(); };

  return { get, invalidate, clear };
}
