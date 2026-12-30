/**
 * Short-TTL, single-flight read cache for the provider connection graph, dropped by every graph write.
 *
 * The hot path is an N-way failure storm — each failing run re-resolves its
 * provider and opens a pool session — and a lookup would otherwise be three
 * SELECTs each time. The TTL only covers changes made outside the store (a DB
 * restore); a store write is visible to the next caller at once.
 *
 * Owned by `services/provider/providerGraphStore.js`, which holds the only
 * instance. Separate from it so the test doubles of that store cache the same way.
 */

import { createSingleFlight } from '../singleFlight.js';

/** @param {() => Promise<object>} read - the uncached whole-graph read */
export function createGraphReadCache(read) {
  let snapshot = null;
  let readAt = -Infinity;
  // Moves on every invalidation: a read begun under an older epoch may predate the write.
  let epoch = 0;
  let version = 0;
  const reads = createSingleFlight();

  /**
   * The graph and the `version` of that read: a new number for every fresh
   * read, so it keys anything derived from the graph. The graph is shared
   * between callers; treat it as read-only.
   *
   * @returns {Promise<{graph: object, version: number}>}
   */
  async function readGraphCached({ ttlMs = 1000 } = {}) {
    if (snapshot && Date.now() - readAt < ttlMs) return snapshot;
    const startedAt = epoch;
    // Keyed by epoch: a caller arriving after a write never joins an older read.
    return reads.run(startedAt, async () => {
      const graph = await read();
      const result = { graph, version: ++version };
      if (epoch === startedAt) {
        snapshot = result;
        readAt = Date.now();
      }
      return result;
    });
  }

  /** Call after a graph write has committed. */
  function invalidateGraphCache() {
    epoch += 1;
    snapshot = null;
  }

  return { readGraphCached, invalidateGraphCache };
}
