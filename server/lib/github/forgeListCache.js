/**
 * `createForgeListCache({ ttlMs, shouldCache })` — a short per-key result cache with single-flight
 * loading, for the cross-app forge list reads (`GET /api/apps/pull-requests|issues`).
 *
 * A fresh entry answers without spawning `git`/`gh`/`glab`; concurrent misses share one load; a
 * result `shouldCache` rejects (a transient forge failure) is never stored, so the next call
 * retries. `refresh: true` skips the stored entry (and joins only other refreshes, never an older
 * non-refresh load), then stores its answer. `invalidate(key)` drops one entry after a mutation.
 */
import { createSingleFlight } from '../singleFlight.js';

export const FORGE_LIST_CACHE_TTL_MS = 30_000;

export function createForgeListCache({ ttlMs = FORGE_LIST_CACHE_TTL_MS, shouldCache = () => true, now = Date.now } = {}) {
  const entries = new Map(); // key -> { value, expiresAt }
  const flights = createSingleFlight();
  const generations = new Map(); // key -> invalidation count

  async function get(key, load, { refresh = false } = {}) {
    if (!refresh) {
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now()) return hit.value;
    }
    return flights.run(refresh ? `refresh:${key}` : key, async () => {
      const generation = generations.get(key) || 0;
      const value = await load();
      // An invalidate() that landed while this load was in flight means the value may predate the mutation.
      if (shouldCache(value) && (generations.get(key) || 0) === generation) {
        entries.set(key, { value, expiresAt: now() + ttlMs });
      }
      return value;
    });
  }

  const invalidate = (key) => {
    entries.delete(key);
    generations.set(key, (generations.get(key) || 0) + 1);
  };
  const clear = () => { entries.clear(); };

  return { get, invalidate, clear };
}
