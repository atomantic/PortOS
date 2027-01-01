/**
 * Vector Math Utilities
 *
 * Pure functions for vector operations used in semantic search.
 */

// Every stored embedding is this long: the `vector(768)` columns on memories and
// catalog ingredients are pinned to it, so a vector of any other length (from a
// local model or a federation peer) must be refused before it reaches them.
export const EMBEDDING_DIM = 768;

/**
 * Calculate cosine similarity between two vectors
 * Returns value between -1 and 1, where 1 means identical direction
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 0 : dotProduct / denominator;
}

/**
 * Normalize a vector to unit length
 */
export function normalize(v) {
  if (!v || v.length === 0) return [];

  let norm = 0;
  for (let i = 0; i < v.length; i++) {
    norm += v[i] * v[i];
  }
  norm = Math.sqrt(norm);

  if (norm === 0) return v.map(() => 0);
  return v.map(x => x / norm);
}

// Cache unit-length Float64Array representations keyed by source array identity.
// Uses Float64Array rather than Float32Array because V8 converts float32 loads to
// float64 per element, losing the typed-array speedup.
// Stores `null` for empty or zero-norm vectors so repeat lookups avoid re-scanning.
const normalizedVectorCache = new WeakMap();

/**
 * Return a cached unit-length Float64Array for `vector`, or `null` if invalid,
 * empty, or zero-norm. Keyed by array reference identity via WeakMap.
 */
export function getNormalizedVector(vector) {
  if (!vector || typeof vector !== 'object') return null;
  const cached = normalizedVectorCache.get(vector);
  if (cached !== undefined) return cached;

  const len = vector.length;
  if (!len) {
    normalizedVectorCache.set(vector, null);
    return null;
  }

  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const x = vector[i];
    normSq += x * x;
  }

  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    normalizedVectorCache.set(vector, null);
    return null;
  }

  const invNorm = 1 / norm;
  const unit = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    unit[i] = vector[i] * invNorm;
  }

  normalizedVectorCache.set(vector, unit);
  return unit;
}

/**
 * Compute dot product of two equal-length non-empty vectors using a 4x unrolled
 * multi-accumulator loop to break floating-point dependency chains.
 */
export function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    return 0;
  }

  const len = a.length;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let i = 0;
  const limit = len - 3;

  for (; i < limit; i += 4) {
    s0 += a[i] * b[i];
    s1 += a[i + 1] * b[i + 1];
    s2 += a[i + 2] * b[i + 2];
    s3 += a[i + 3] * b[i + 3];
  }

  let sum = s0 + s1 + s2 + s3;
  for (; i < len; i++) {
    sum += a[i] * b[i];
  }

  return sum;
}

// Recompute exact cosineSimilarity only when the pre-normalized dot product
// falls within floating-point rounding distance of `threshold`, preserving
// exact inclusive `>= threshold` boundary semantics without extra hot-path work.
const THRESHOLD_BOUNDARY_EPSILON = 1e-9;

/**
 * Resolve whether an approximate pre-normalized dot product meets `threshold`,
 * recomputing exact `cosineSimilarity(rawA, rawB)` near the decision boundary.
 * Returns the accepted similarity score, or `null` if below `threshold`.
 */
export function resolveThresholdSimilarity(approxSim, rawA, rawB, threshold) {
  if (!(approxSim >= threshold - THRESHOLD_BOUNDARY_EPSILON)) {
    return null;
  }
  if (approxSim <= threshold + THRESHOLD_BOUNDARY_EPSILON) {
    const exact = cosineSimilarity(rawA, rawB);
    return exact >= threshold ? exact : null;
  }
  return approxSim;
}

/**
 * Insert `{ id, similarity }` into a bounded descending top-K array in place.
 * Preserves stable insertion-order tie-breaking (strict `>` eviction).
 */
function insertBoundedTopK(top, id, similarity, k) {
  const len = top.length;
  if (len === k && !(similarity > top[len - 1].similarity)) {
    return;
  }

  let pos = len < k ? len : k - 1;
  while (pos > 0 && similarity > top[pos - 1].similarity) {
    if (pos < k) {
      top[pos] = top[pos - 1];
    }
    pos--;
  }
  top[pos] = { id, similarity };
}

// Cache dense `{ ids, rawRefs, units }` snapshots keyed by `vectors` object identity
// so repeated findTopK / findAboveThreshold scans avoid per-entry WeakMap lookups
// and dictionary-mode `for...in` + `Object.hasOwn` overhead while still reflecting
// in-place property additions, replacements, or deletions.
const collectionIndexCache = new WeakMap();

function getIndexedCollection(vectors) {
  const keys = Object.keys(vectors);
  const n = keys.length;
  let entry = collectionIndexCache.get(vectors);

  if (entry && entry.ids.length === n) {
    const { ids, rawRefs, units } = entry;
    let keysMatch = true;
    for (let i = 0; i < n; i++) {
      if (ids[i] !== keys[i]) {
        keysMatch = false;
        break;
      }
      const raw = vectors[ids[i]];
      if (rawRefs[i] !== raw) {
        rawRefs[i] = raw;
        units[i] = getNormalizedVector(raw);
      }
    }
    if (keysMatch) return entry;
  }

  const rawRefs = new Array(n);
  const units = new Array(n);
  for (let i = 0; i < n; i++) {
    const raw = vectors[keys[i]];
    rawRefs[i] = raw;
    units[i] = getNormalizedVector(raw);
  }
  entry = { ids: keys, rawRefs, units };
  collectionIndexCache.set(vectors, entry);
  return entry;
}

/**
 * Find top K most similar vectors from a collection
 * Returns array of { id, similarity } sorted by similarity descending
 */
export function findTopK(queryVector, vectors, k = 10) {
  if (!queryVector || !vectors || k <= 0) {
    return [];
  }

  const { ids, units } = getIndexedCollection(vectors);
  const n = ids.length;
  if (n === 0) return [];

  const qUnit = getNormalizedVector(queryVector);
  const qLen = qUnit ? qUnit.length : 0;

  // Bounded single-pass insertion for small k; fall back to collect+sort for large k
  // to avoid O(V * k) shifting when k approaches V.
  if (k <= 64) {
    const top = [];
    if (!qUnit) {
      const count = n < k ? n : k;
      for (let i = 0; i < count; i++) {
        top.push({ id: ids[i], similarity: 0 });
      }
      return top;
    }

    for (let i = 0; i < n; i++) {
      const vUnit = units[i];
      const similarity = vUnit && vUnit.length === qLen ? dotProduct(qUnit, vUnit) : 0;
      insertBoundedTopK(top, ids[i], similarity, k);
    }
    return top;
  }

  const similarities = new Array(n);
  for (let i = 0; i < n; i++) {
    const vUnit = units[i];
    const similarity = qUnit && vUnit && vUnit.length === qLen ? dotProduct(qUnit, vUnit) : 0;
    similarities[i] = { id: ids[i], similarity };
  }

  similarities.sort((a, b) => b.similarity - a.similarity);
  return similarities.slice(0, k);
}

/**
 * Find vectors above a similarity threshold
 * Returns array of { id, similarity } sorted by similarity descending
 */
export function findAboveThreshold(queryVector, vectors, threshold = 0.7) {
  if (!queryVector || !vectors) {
    return [];
  }

  const { ids, rawRefs, units } = getIndexedCollection(vectors);
  const n = ids.length;
  if (n === 0) return [];

  const qUnit = getNormalizedVector(queryVector);
  if (!qUnit) {
    if (threshold > 0) return [];
    const results = new Array(n);
    for (let i = 0; i < n; i++) {
      results[i] = { id: ids[i], similarity: 0 };
    }
    return results;
  }

  const qLen = qUnit.length;
  const results = [];
  for (let i = 0; i < n; i++) {
    const vUnit = units[i];
    const similarity = vUnit && vUnit.length === qLen
      ? resolveThresholdSimilarity(dotProduct(qUnit, vUnit), queryVector, rawRefs[i], threshold)
      : (0 >= threshold ? 0 : null);
    if (similarity !== null) {
      results.push({ id: ids[i], similarity });
    }
  }

  results.sort((a, b) => b.similarity - a.similarity);
  return results;
}

/**
 * Create a reusable pre-normalized Float64Array vector index.
 * Caches unit-length vectors by array identity and supports incremental updates
 * as well as top-K and threshold queries without rebuilding intermediate arrays.
 */
export function createNormalizedVectorIndex(initialVectors = {}) {
  const unitById = new Map();
  const rawById = new Map();

  if (initialVectors) {
    for (const id in initialVectors) {
      if (!Object.hasOwn(initialVectors, id)) continue;
      const raw = initialVectors[id];
      rawById.set(id, raw);
      unitById.set(id, getNormalizedVector(raw));
    }
  }

  return {
    get: (id) => unitById.get(id) ?? null,
    getRaw: (id) => rawById.get(id) ?? null,
    has: (id) => unitById.has(id),
    set: (id, vector) => {
      const unit = getNormalizedVector(vector);
      rawById.set(id, vector);
      unitById.set(id, unit);
      return unit;
    },
    delete: (id) => {
      rawById.delete(id);
      return unitById.delete(id);
    },
    size: () => unitById.size,
    entries: () => unitById.entries(),
    findTopK: (queryVector, k = 10, excludeId = null) => {
      if (!queryVector || k <= 0 || unitById.size === 0) return [];
      const qUnit = getNormalizedVector(queryVector);
      const qLen = qUnit ? qUnit.length : 0;
      const top = [];
      for (const [id, vUnit] of unitById) {
        if (excludeId !== null && id === excludeId) continue;
        const similarity = qUnit && vUnit && vUnit.length === qLen ? dotProduct(qUnit, vUnit) : 0;
        insertBoundedTopK(top, id, similarity, k);
      }
      return top;
    },
    findAboveThreshold: (queryVector, threshold = 0.7, excludeId = null) => {
      if (!queryVector || unitById.size === 0) return [];
      const qUnit = getNormalizedVector(queryVector);
      if (!qUnit) {
        if (threshold > 0) return [];
        const results = [];
        for (const id of unitById.keys()) {
          if (excludeId !== null && id === excludeId) continue;
          results.push({ id, similarity: 0 });
        }
        return results;
      }
      const qLen = qUnit.length;
      const results = [];
      for (const [id, vUnit] of unitById) {
        if (excludeId !== null && id === excludeId) continue;
        const similarity = vUnit && vUnit.length === qLen
          ? resolveThresholdSimilarity(dotProduct(qUnit, vUnit), queryVector, rawById.get(id), threshold)
          : (0 >= threshold ? 0 : null);
        if (similarity !== null) {
          results.push({ id, similarity });
        }
      }
      results.sort((a, b) => b.similarity - a.similarity);
      return results;
    }
  };
}

function insertSlotPair(topSim, topIdx, base, k, neighborIdx, sim) {
  const last = base + k - 1;
  const lastSim = topSim[last];
  if (!(sim > lastSim || (sim === lastSim && neighborIdx < topIdx[last]))) return;
  let pos = last;
  while (pos > base) {
    const prevSim = topSim[pos - 1];
    if (!(sim > prevSim || (sim === prevSim && neighborIdx < topIdx[pos - 1]))) break;
    topSim[pos] = prevSim;
    topIdx[pos] = topIdx[pos - 1];
    pos--;
  }
  topSim[pos] = sim;
  topIdx[pos] = neighborIdx;
}

/**
 * Evaluate each unordered vector pair once over pre-normalized Float64Array vectors,
 * tracking each node's global top-K non-self neighbors at similarity >= threshold.
 * Yields via `yieldFn` (or a microtask if omitted) every `chunkPairBudget` pair
 * evaluations when `chunkPairBudget > 0`.
 */
export async function findSymmetricTopKNeighborsChunked(
  vectors,
  { k = 3, threshold = 0.8, chunkPairBudget = 16384, yieldFn = null } = {}
) {
  const neighborsById = new Map();
  if (!vectors || k <= 0) return neighborsById;

  const ids = Object.keys(vectors);
  const n = ids.length;
  if (n === 0) return neighborsById;

  const raws = new Array(n);
  const units = new Array(n);
  for (let i = 0; i < n; i++) {
    const raw = vectors[ids[i]];
    raws[i] = raw;
    units[i] = getNormalizedVector(raw);
  }

  const topSim = new Float64Array(n * k);
  const topIdx = new Int32Array(n * k);
  topSim.fill(-Infinity);
  topIdx.fill(-1);

  let pairsSinceYield = 0;

  for (let i = 0; i < n; i++) {
    const unitI = units[i];
    if (!unitI) continue;
    const rawI = raws[i];
    const lenI = unitI.length;
    const baseI = i * k;

    for (let j = i + 1; j < n; j++) {
      const unitJ = units[j];
      if (!unitJ || unitJ.length !== lenI) continue;

      const sim = resolveThresholdSimilarity(dotProduct(unitI, unitJ), rawI, raws[j], threshold);
      if (sim !== null) {
        insertSlotPair(topSim, topIdx, baseI, k, j, sim);
        insertSlotPair(topSim, topIdx, j * k, k, i, sim);
      }

      if (chunkPairBudget > 0 && ++pairsSinceYield >= chunkPairBudget) {
        pairsSinceYield = 0;
        await (yieldFn ? yieldFn() : Promise.resolve());
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const base = i * k;
    const list = [];
    for (let slot = 0; slot < k; slot++) {
      const neighborIdx = topIdx[base + slot];
      if (neighborIdx === -1) break;
      list.push({ id: ids[neighborIdx], similarity: topSim[base + slot] });
    }
    neighborsById.set(ids[i], list);
  }

  return neighborsById;
}

/**
 * Evaluate global top-K non-self neighbors at similarity >= threshold for only the
 * requested `targetIds` against all vectors in `vectors`. Preserves canonical
 * collection order tie-breaking and exact boundary parity with `cosineSimilarity`.
 */
export async function findTopKNeighborsForIdsChunked(
  vectors,
  targetIds,
  { k = 3, threshold = 0.8, chunkPairBudget = 16384, yieldFn = null } = {}
) {
  const neighborsById = new Map();
  if (!vectors || !targetIds || targetIds.length === 0 || k <= 0) return neighborsById;

  const { ids, rawRefs, units } = getIndexedCollection(vectors);
  const n = ids.length;
  if (n === 0) return neighborsById;

  let pairsSinceYield = 0;

  for (let t = 0; t < targetIds.length; t++) {
    const targetId = targetIds[t];
    const rawTarget = Object.hasOwn(vectors, targetId) ? vectors[targetId] : null;
    const unitTarget = getNormalizedVector(rawTarget);
    if (!unitTarget) {
      neighborsById.set(targetId, []);
      continue;
    }

    const targetLen = unitTarget.length;
    const top = [];

    for (let j = 0; j < n; j++) {
      const otherId = ids[j];
      if (otherId === targetId) continue;
      const unitOther = units[j];
      if (!unitOther || unitOther.length !== targetLen) continue;

      const sim = resolveThresholdSimilarity(
        dotProduct(unitTarget, unitOther),
        rawTarget,
        rawRefs[j],
        threshold
      );
      if (sim !== null) {
        insertBoundedTopK(top, otherId, sim, k);
      }

      if (chunkPairBudget > 0 && ++pairsSinceYield >= chunkPairBudget) {
        pairsSinceYield = 0;
        await (yieldFn ? yieldFn() : Promise.resolve());
      }
    }

    neighborsById.set(targetId, top);
  }

  return neighborsById;
}

/**
 * Clamp `value` into `[min, max]`. Propagates NaN (returns NaN) so callers' finite checks still see it.
 */
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
