/**
 * Give a `providerGraphStore.js` test double the real store's read cache: reads
 * go through the double's `readGraph`, and each of its writes drops the cache.
 */
import { createGraphReadCache } from '../../lib/provider/graphReadCache.js';

const WRITES = [
  'writeGraph', 'applyReconciliation', 'applyServiceColumnBackfill', 'acknowledgeProjection',
  'mergeServiceInstances', 'deleteConnection', 'saveConnectionSettings',
];

export function withGraphReadCache(store) {
  const cache = createGraphReadCache(() => store.readGraph());
  const writes = WRITES.filter((name) => store[name]).map((name) => [name, async (...args) => {
    const result = await store[name](...args);
    cache.invalidateGraphCache();
    return result;
  }]);
  return { ...store, ...Object.fromEntries(writes), ...cache };
}
