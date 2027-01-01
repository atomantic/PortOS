/**
 * Memory Service
 *
 * Core CRUD and search operations for the CoS memory system.
 * Stores facts, learnings, observations, decisions, preferences, and context.
 *
 * Orchestration only: persistence + caches + the write mutex live in
 * `memoryStore.js`; pure index projection/filter/sort/RRF helpers live in
 * `../../lib/memoryQuery.js`. This module wires those primitives into the public
 * CRUD/search API and emits cosEvents. Public exports are unchanged so all
 * import sites (and `memoryBackend.js`'s dynamic import) keep working.
 */

import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { assertMemoryWritable, hasPrivateMindMemoryTag, fadedPersistentMindMemoryImportance, existingPersistentMindReview, createPersistentMindReview, mergePersistentMindReview, createPersistentMindReviewOrigin } from '../../lib/persistent/persistentMindMemory.js';
import { DEFAULT_MEMORY_LINK_TYPE } from '../../lib/memoryLinkTypes.js';
import { cosEvents } from '../cos/cosEvents.js';
import {
  findAboveThreshold,
  dotProduct,
  resolveThresholdSimilarity,
  createNormalizedVectorIndex,
  findSymmetricTopKNeighborsChunked,
  findTopKNeighborsForIdsChunked
} from '../../lib/vectorMath.js';
import * as notifications from '../notifications.js';
import * as memoryBM25 from './memoryBM25.js';
import { DEFAULT_MEMORY_CONFIG, generateSummary } from './memoryConfig.js';
import {
  withMemoryLock,
  loadIndex,
  saveIndex,
  loadEmbeddings,
  saveEmbeddings,
  loadMemory,
  saveMemory,
  deleteMemoryFiles,
  invalidateCaches as invalidateStoreCaches
} from './memoryStore.js';
import {
  projectIndexMeta,
  filterMemoryIndex,
  compareMemoryEntries,
  passesSearchMetaFilters,
  passesHybridMetaFilters,
  fuseRankingsRRF,
  RRF_K
} from '../../lib/memoryQuery.js';

export { DEFAULT_MEMORY_CONFIG };

// Incremental similarity cache for file-backend getGraphData.
// Each stored vector array gets a stable monotonic token via WeakMap so
// single-vector adds, replacements, and deletions update only affected
// neighbor lists in O(V * D) time instead of clearing the full graph cache.
// Cold starts and bulk reloads run a coalesced, chunked symmetric rebuild.
const GRAPH_SIMILARITY_TOP_K = 3;
const GRAPH_SIMILARITY_THRESHOLD = 0.8;
const MAX_INCREMENTAL_DIFF = 16;
const MAX_INCREMENTAL_RESCANS = 32;

let nextVectorToken = 1;
const vectorTokens = new WeakMap();
let graphSimilarityCache = null;
let graphSimilarityBuildPromise = null;
let graphCacheGeneration = 0;

function getVectorToken(vec) {
  if (!vec || typeof vec !== 'object') return 0;
  let token = vectorTokens.get(vec);
  if (token === undefined) {
    token = nextVectorToken++;
    vectorTokens.set(vec, token);
  }
  return token;
}

function isArrayIndexKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 4294967295 && String(n) === key;
}

function rebuildOrderById(vectors, cache) {
  const orderById = new Map();
  const keys = Object.keys(vectors);
  for (let i = 0; i < keys.length; i++) {
    orderById.set(keys[i], i);
  }
  cache.orderById = orderById;
  cache.nextOrder = keys.length;
}

function isBetterNeighbor(simA, orderA, simB, orderB) {
  return simA > simB || (simA === simB && orderA < orderB);
}

function insertNeighborTopK(list, id, similarity, orderById) {
  const order = orderById.get(id) ?? Number.MAX_SAFE_INTEGER;
  const len = list.length;
  if (len === GRAPH_SIMILARITY_TOP_K) {
    const last = list[len - 1];
    const lastOrder = orderById.get(last.id) ?? Number.MAX_SAFE_INTEGER;
    if (!isBetterNeighbor(similarity, order, last.similarity, lastOrder)) {
      return;
    }
  }

  let pos = len < GRAPH_SIMILARITY_TOP_K ? len : GRAPH_SIMILARITY_TOP_K - 1;
  while (pos > 0) {
    const prev = list[pos - 1];
    const prevOrder = orderById.get(prev.id) ?? Number.MAX_SAFE_INTEGER;
    if (!isBetterNeighbor(similarity, order, prev.similarity, prevOrder)) {
      break;
    }
    if (pos < GRAPH_SIMILARITY_TOP_K) {
      list[pos] = prev;
    }
    pos--;
  }
  list[pos] = { id, similarity };
}

function recomputeNeighborsForId(targetId, cache) {
  const unit = cache.vectorIndex.get(targetId);
  const raw = cache.vectorIndex.getRaw(targetId);
  const top = [];
  if (unit) {
    const unitLen = unit.length;
    for (const [otherId, otherUnit] of cache.vectorIndex.entries()) {
      if (otherId === targetId || !otherUnit || otherUnit.length !== unitLen) continue;
      const sim = resolveThresholdSimilarity(
        dotProduct(unit, otherUnit),
        raw,
        cache.vectorIndex.getRaw(otherId),
        GRAPH_SIMILARITY_THRESHOLD
      );
      if (sim !== null) {
        insertNeighborTopK(top, otherId, sim, cache.orderById);
      }
    }
  }
  cache.neighborsById.set(targetId, top);
  return top;
}

function applyIncrementalUpsert(targetId, rawVector, cache) {
  const hadPrev = cache.vectorTokensById.has(targetId);
  cache.vectorTokensById.set(targetId, getVectorToken(rawVector));
  if (!cache.orderById.has(targetId)) {
    cache.orderById.set(targetId, cache.nextOrder++);
  }
  const targetUnit = cache.vectorIndex.set(targetId, rawVector);
  const targetLen = targetUnit ? targetUnit.length : 0;

  const targetTop = [];
  const rescanIds = [];

  for (const [otherId, otherUnit] of cache.vectorIndex.entries()) {
    if (otherId === targetId) continue;
    const sim = targetUnit && otherUnit && otherUnit.length === targetLen
      ? resolveThresholdSimilarity(
        dotProduct(targetUnit, otherUnit),
        rawVector,
        cache.vectorIndex.getRaw(otherId),
        GRAPH_SIMILARITY_THRESHOLD
      )
      : null;

    if (sim !== null) {
      insertNeighborTopK(targetTop, otherId, sim, cache.orderById);
    }

    const otherList = cache.neighborsById.get(otherId);
    if (!otherList) continue;

    if (hadPrev) {
      const prevIdx = otherList.findIndex(item => item.id === targetId);
      if (prevIdx !== -1) {
        const wasFull = otherList.length >= GRAPH_SIMILARITY_TOP_K;
        const oldMinSim = otherList[otherList.length - 1].similarity;
        otherList.splice(prevIdx, 1);
        if (wasFull && (sim === null || sim <= oldMinSim)) {
          rescanIds.push(otherId);
        } else if (sim !== null) {
          insertNeighborTopK(otherList, targetId, sim, cache.orderById);
        }
        continue;
      }
    }

    if (sim !== null) {
      insertNeighborTopK(otherList, targetId, sim, cache.orderById);
    }
  }

  cache.neighborsById.set(targetId, targetTop);

  if (rescanIds.length > MAX_INCREMENTAL_RESCANS) {
    return false;
  }

  for (const otherId of rescanIds) {
    recomputeNeighborsForId(otherId, cache);
  }
  return true;
}

function applyIncrementalRemove(targetId, cache) {
  cache.vectorTokensById.delete(targetId);
  cache.orderById.delete(targetId);
  cache.vectorIndex.delete(targetId);
  cache.neighborsById.delete(targetId);

  const rescanIds = [];
  for (const [otherId, otherList] of cache.neighborsById.entries()) {
    const prevIdx = otherList.findIndex(item => item.id === targetId);
    if (prevIdx === -1) continue;
    const wasFull = otherList.length >= GRAPH_SIMILARITY_TOP_K;
    otherList.splice(prevIdx, 1);
    if (wasFull) {
      rescanIds.push(otherId);
    }
  }

  if (rescanIds.length > MAX_INCREMENTAL_RESCANS) {
    return false;
  }

  for (const otherId of rescanIds) {
    recomputeNeighborsForId(otherId, cache);
  }
  return true;
}

function syncGraphCacheAfterMutation(embeddings, { upsertedId = null, removedId = null } = {}) {
  if (!graphSimilarityCache || graphSimilarityBuildPromise) return;

  const nextModel = embeddings?.model ?? null;
  const nextDim = embeddings?.dimension ?? 0;
  if (graphSimilarityCache.dimension !== 0 && nextDim !== 0 && graphSimilarityCache.dimension !== nextDim) {
    graphSimilarityCache = null;
    return;
  }

  graphSimilarityCache.model = nextModel;
  graphSimilarityCache.dimension = nextDim;

  if (removedId !== null) {
    if (!applyIncrementalRemove(removedId, graphSimilarityCache)) {
      graphSimilarityCache = null;
    }
    return;
  }

  if (upsertedId !== null) {
    if (!graphSimilarityCache.orderById.has(upsertedId) && isArrayIndexKey(upsertedId)) {
      rebuildOrderById(embeddings.vectors, graphSimilarityCache);
    }
    if (!applyIncrementalUpsert(upsertedId, embeddings.vectors[upsertedId], graphSimilarityCache)) {
      graphSimilarityCache = null;
    }
  }
}

async function buildGraphSimilarityCacheChunked(embeddings) {
  if (graphSimilarityBuildPromise) {
    return graphSimilarityBuildPromise;
  }

  const generation = graphCacheGeneration;
  const vectors = embeddings?.vectors ?? {};
  const snapshotVectors = {};
  const vectorTokensById = new Map();
  const orderById = new Map();
  let nextOrder = 0;
  for (const id in vectors) {
    if (!Object.hasOwn(vectors, id)) continue;
    const vec = vectors[id];
    snapshotVectors[id] = vec;
    vectorTokensById.set(id, getVectorToken(vec));
    orderById.set(id, nextOrder++);
  }
  const model = embeddings?.model ?? null;
  const dimension = embeddings?.dimension ?? 0;

  const buildPromise = (async () => {
    const neighborsById = await findSymmetricTopKNeighborsChunked(snapshotVectors, {
      k: GRAPH_SIMILARITY_TOP_K,
      threshold: GRAPH_SIMILARITY_THRESHOLD,
      yieldFn: yieldImmediate
    });
    const built = {
      model,
      dimension,
      vectorTokensById,
      orderById,
      nextOrder,
      vectorIndex: createNormalizedVectorIndex(snapshotVectors),
      neighborsById
    };
    if (generation === graphCacheGeneration) {
      graphSimilarityCache = built;
    }
    return built;
  })();

  graphSimilarityBuildPromise = buildPromise;
  try {
    return await buildPromise;
  } finally {
    if (graphSimilarityBuildPromise === buildPromise) {
      graphSimilarityBuildPromise = null;
    }
  }
}

async function ensureGraphSimilarityCache(embeddings) {
  if (graphSimilarityBuildPromise) {
    await graphSimilarityBuildPromise;
  }

  const vectors = embeddings?.vectors ?? {};
  const model = embeddings?.model ?? null;
  const dimension = embeddings?.dimension ?? 0;

  if (!graphSimilarityCache) {
    return buildGraphSimilarityCacheChunked(embeddings);
  }

  const removedIds = [];
  const upsertedIds = [];
  let currentCount = 0;
  let prevOrder = -1;
  let orderChanged = false;
  let hasNewArrayIndexKey = false;

  for (const id in vectors) {
    if (!Object.hasOwn(vectors, id)) continue;
    currentCount++;
    const existingOrder = graphSimilarityCache.orderById.get(id);
    if (existingOrder !== undefined) {
      if (existingOrder <= prevOrder) {
        orderChanged = true;
      }
      prevOrder = existingOrder;
    } else if (isArrayIndexKey(id)) {
      hasNewArrayIndexKey = true;
    }
    const token = getVectorToken(vectors[id]);
    if (graphSimilarityCache.vectorTokensById.get(id) !== token) {
      upsertedIds.push(id);
    }
  }

  for (const id of graphSimilarityCache.vectorTokensById.keys()) {
    if (!Object.hasOwn(vectors, id)) {
      removedIds.push(id);
    }
  }

  const totalChanges = removedIds.length + upsertedIds.length;
  if (totalChanges === 0 && !orderChanged) {
    graphSimilarityCache.model = model;
    graphSimilarityCache.dimension = dimension;
    return graphSimilarityCache;
  }

  const maxSize = Math.max(currentCount, graphSimilarityCache.vectorTokensById.size);
  const bulkLimit = Math.min(MAX_INCREMENTAL_DIFF, Math.max(1, Math.floor(maxSize * 0.25)));
  const dimensionChanged = graphSimilarityCache.dimension !== 0 && dimension !== 0 && graphSimilarityCache.dimension !== dimension;
  if (orderChanged || dimensionChanged || (totalChanges > 1 && totalChanges > bulkLimit)) {
    graphSimilarityCache = null;
    return buildGraphSimilarityCacheChunked(embeddings);
  }

  graphSimilarityCache.model = model;
  graphSimilarityCache.dimension = dimension;
  for (const id of removedIds) {
    if (!applyIncrementalRemove(id, graphSimilarityCache)) {
      graphSimilarityCache = null;
      return buildGraphSimilarityCacheChunked(embeddings);
    }
  }
  if (hasNewArrayIndexKey) {
    rebuildOrderById(vectors, graphSimilarityCache);
  }
  for (const id of upsertedIds) {
    if (!applyIncrementalUpsert(id, vectors[id], graphSimilarityCache)) {
      graphSimilarityCache = null;
      return buildGraphSimilarityCacheChunked(embeddings);
    }
  }

  return graphSimilarityCache;
}

// Re-export the cache invalidator so existing import sites keep working,
// while also clearing the derived graph similarity cache and any in-flight build.
export function invalidateCaches() {
  invalidateStoreCaches();
  graphCacheGeneration++;
  graphSimilarityCache = null;
  graphSimilarityBuildPromise = null;
}

// Lazy: the embedder (provider/settings/CoS config) loads only when a vector
// is written, so stamping `embeddingModel` doesn't drag it into every importer.
async function activeEmbeddingModelFor(embedding) {
  if (!embedding) return null;
  const { getActiveEmbeddingModel } = await import('./memoryEmbeddings.js');
  return getActiveEmbeddingModel();
}

/**
 * Create a new memory
 */
export async function createMemory(data, embedding = null) {
  // The model that produced `embedding`, resolved before the lock (#18296).
  const embeddingModel = await activeEmbeddingModelFor(embedding);
  return withMemoryLock(async () => {
    const index = await loadIndex();
    const embeddings = await loadEmbeddings();

    const now = new Date().toISOString();
    const id = uuidv4();

    const memory = {
      id,
      version: 1,
      lastReview: null,
      reviewOrigin: null,
      type: data.type,
      content: data.content,
      summary: data.summary || generateSummary(data.content),
      category: data.category || 'other',
      tags: data.tags || [],
      relatedMemories: data.relatedMemories || [],
      sourceTaskId: data.sourceTaskId || null,
      sourceAgentId: data.sourceAgentId || null,
      sourceAppId: data.sourceAppId || null,
      embedding: embedding || null,
      embeddingModel,
      confidence: data.confidence ?? 0.8,
      importance: data.importance ?? 0.5,
      accessCount: 0,
      lastAccessed: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: data.expiresAt || null,
      status: data.status || 'active'
    };

    // Save full memory
    await saveMemory(memory);

    // Add to index (lightweight metadata only)
    index.memories.push(projectIndexMeta(memory));
    index.count = index.memories.length;
    await saveIndex(index);

    // Store embedding separately
    if (embedding) {
      embeddings.vectors[id] = embedding;
      embeddings.model = embeddingModel;
      embeddings.dimension = embedding.length;
      await saveEmbeddings(embeddings);
      syncGraphCacheAfterMutation(embeddings, { upsertedId: id });
    }

    // Index in BM25 for text search (async, non-blocking)
    memoryBM25.indexMemory({
      id: memory.id,
      content: memory.content,
      type: memory.type,
      tags: memory.tags,
      source: memory.sourceAppId
    }).catch(err => console.error(`⚠️ BM25 index error: ${err.message}`));

    console.log(`🧠 Memory created: ${memory.id} (${memory.type})`);
    cosEvents.emit('memory:created', { id, type: memory.type, summary: memory.summary });

    return memory;
  });
}

/**
 * Read a memory by ID without updating access stats
 */
export async function peekMemory(id) {
  return withMemoryLock(() => loadMemory(id));
}

function memoryIdList(ids) {
  const unique = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

/** One locked pass. The stored record keeps its embedding; the default return does not. */
export async function peekMemories(ids, { includeEmbedding = false } = {}) {
  const unique = memoryIdList(ids);
  if (unique.length === 0) return [];
  return withMemoryLock(async () => {
    const memories = [];
    for (const id of unique) {
      const memory = await loadMemory(id);
      if (!memory) continue;
      const copy = { ...memory };
      if (!includeEmbedding) delete copy.embedding;
      memories.push(copy);
    }
    return memories;
  });
}

/** Increments access stats for every existing id under one lock. */
export async function recordMemoryAccess(ids) {
  const unique = memoryIdList(ids);
  if (unique.length === 0) return 0;
  return withMemoryLock(async () => {
    let updated = 0;
    const now = new Date().toISOString();
    for (const id of unique) {
      const memory = await loadMemory(id);
      if (!memory) continue;
      memory.accessCount = (memory.accessCount || 0) + 1;
      memory.lastAccessed = now;
      await saveMemory(memory);
      updated += 1;
    }
    return updated;
  });
}

/**
 * Get a memory by ID (updates access stats unless `recordAccess` is false)
 */
export async function getMemory(id, { recordAccess = true } = {}) {
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (!memory) return null;

    if (recordAccess) {
      // Update access stats
      memory.accessCount += 1;
      memory.lastAccessed = new Date().toISOString();
      await saveMemory(memory);
    }

    return memory;
  });
}

export async function countMemories(options = {}) {
  const index = await loadIndex();
  return filterMemoryIndex(index.memories, options).length;
}

/**
 * Get memories with filters
 */
export async function getMemories(options = {}) {
  const index = await loadIndex();
  let memories = filterMemoryIndex(index.memories, options);

  // Sort
  const sortBy = options.sortBy || 'createdAt';
  const sortOrder = options.sortOrder || 'desc';
  memories.sort(compareMemoryEntries(sortBy, sortOrder));

  // Paginate
  const offset = options.offset || 0;
  const limit = options.limit || 50;
  const includeCount = options.includeCount !== false;
  const total = includeCount ? memories.length : null;
  memories = memories.slice(offset, offset + limit);

  return { total, memories };
}

/**
 * Update a memory
 */
export async function updateMemory(id, updates, authority) {
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (!memory) return null;

    assertMemoryWritable(memory, authority, updates);
    if (updates.expectedVersion !== undefined && updates.expectedVersion !== (memory.version ?? 1)) {
      throw new ServerError('Memory changed since it was loaded. Reload before saving.', { status: 409, code: 'MEMORY_VERSION_CONFLICT' });
    }
    const versionFields = ['content', 'summary', 'type', 'category', 'tags'];
    const beforeContent = JSON.stringify(versionFields.map(key => memory[key]));
    // Apply updates
    const updatableFields = ['content', 'summary', 'type', 'category', 'tags', 'confidence', 'importance', 'relatedMemories', 'status', 'expiresAt', 'sourceAppId'];
    for (const field of updatableFields) {
      if (updates[field] !== undefined) {
        memory[field] = updates[field];
      }
    }

    // Update summary if content changed. Gate on "is a string", not truthiness:
    // clearing content to "" is an intentional edit that must regenerate (clear)
    // the summary, not leave the stale one behind (absent-vs-cleared, AGENTS.md).
    // The typeof check keeps null/undefined/absent out of generateSummary (which
    // would throw on .length) while still treating "" as a present-but-empty clear.
    if (typeof updates.content === 'string' && updates.summary === undefined) {
      memory.summary = generateSummary(updates.content);
    }

    memory.version = (memory.version ?? 1) + Number(beforeContent !== JSON.stringify(versionFields.map(key => memory[key])));
    memory.updatedAt = new Date().toISOString();
    await saveMemory(memory);

    // Update index
    const index = await loadIndex();
    const idx = index.memories.findIndex(m => m.id === id);
    if (idx !== -1) {
      index.memories[idx] = projectIndexMeta(memory);
      await saveIndex(index);
    }

    // Update BM25 index if content or tags changed. Gate on shape, not truthiness:
    // clearing content to "" (a string) must reindex so the now-empty document
    // stops matching its old terms, and clearing tags to [] (Array.isArray) must
    // reindex too (absent-vs-cleared, AGENTS.md). null/undefined/absent are skipped.
    if (typeof updates.content === 'string' || Array.isArray(updates.tags)) {
      memoryBM25.indexMemory({
        id: memory.id,
        content: memory.content,
        type: memory.type,
        tags: memory.tags,
        source: memory.sourceAppId
      }).catch(err => console.error(`⚠️ BM25 index error: ${err.message}`));
    }

    console.log(`🧠 Memory updated: ${id}`);
    cosEvents.emit('memory:updated', { id, updates });

    return memory;
  });
}

/**
 * Update a memory's embedding
 */
export async function updateMemoryEmbedding(id, embedding) {
  const embeddingModel = await activeEmbeddingModelFor(embedding);
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (!memory) return null;

    // Update memory with new embedding
    memory.embedding = embedding;
    memory.embeddingModel = embeddingModel;
    memory.updatedAt = new Date().toISOString();
    await saveMemory(memory);

    // Update embeddings file
    const embeddings = await loadEmbeddings();
    embeddings.vectors[id] = embedding;
    embeddings.model = embeddingModel;
    embeddings.dimension = embedding.length;
    await saveEmbeddings(embeddings);
    syncGraphCacheAfterMutation(embeddings, { upsertedId: id });

    console.log(`🧠 Memory embedding updated: ${id}`);
    return memory;
  });
}

/**
 * Archive a memory: mark it archived; the row and embedding stay, so it is restorable.
 */
export async function archiveMemory(id, { authority } = {}) {
  return withMemoryLock(async () => {
    // Note: We can't call updateMemory here as it would cause deadlock (both use withMemoryLock)
    // Instead, we handle the archive logic directly within this lock
    const memory = await loadMemory(id);
    if (memory) {
      assertMemoryWritable(memory, authority, { status: 'archived' });
      memory.status = 'archived';
      memory.updatedAt = new Date().toISOString();
      await saveMemory(memory);

      // Update index
      const index = await loadIndex();
      const idx = index.memories.findIndex(m => m.id === id);
      if (idx !== -1) {
        index.memories[idx].status = 'archived';
        await saveIndex(index);
      }
    }

    console.log(`🧠 Memory archived: ${id}`);
    cosEvents.emit('memory:deleted', { id, hard: false });

    return { success: true, id };
  });
}

/**
 * Purge a memory: destroy its files, index entry, embedding and BM25 entry. Not restorable.
 */
export async function purgeMemory(id) {
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (memory) assertMemoryWritable(memory);
    await deleteMemoryFiles(id);
    await removeMemoryFromIndexes(id);
    const { removeMemoryApprovalItems } = await import('../review.js');
    await removeMemoryApprovalItems(id);
    await notifications.removeByMetadata('memoryId', id);

    console.log(`🧠 Memory purged: ${id}`);
    cosEvents.emit('memory:deleted', { id, hard: true });

    return { success: true, id };
  });
}

/**
 * Approve a pending memory (changes status from pending_approval to active)
 */
export async function approveMemory(id) {
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (!memory) return { success: false, error: 'Memory not found' };
    if (memory.status !== 'pending_approval') {
      return { success: false, error: 'Memory is not pending approval' };
    }

    assertMemoryWritable(memory);
    memory.status = 'active';
    memory.updatedAt = new Date().toISOString();
    await saveMemory(memory);

    // Update index
    const index = await loadIndex();
    const idx = index.memories.findIndex(m => m.id === id);
    if (idx !== -1) {
      index.memories[idx].status = 'active';
      await saveIndex(index);
    }

    console.log(`🧠 Memory approved: ${id}`);
    cosEvents.emit('memory:approved', { id, memory });

    // Remove associated notification
    await notifications.removeByMetadata('memoryId', id);

    return { success: true, memory };
  });
}

/**
 * Reject a pending memory (hard deletes it)
 */
export async function rejectMemory(id) {
  return withMemoryLock(async () => {
    const memory = await loadMemory(id);
    if (!memory) return { success: false, error: 'Memory not found' };
    if (memory.status !== 'pending_approval') {
      return { success: false, error: 'Memory is not pending approval' };
    }

    assertMemoryWritable(memory);
    await deleteMemoryFiles(id);
    await removeMemoryFromIndexes(id);

    console.log(`🧠 Memory rejected: ${id}`);
    cosEvents.emit('memory:rejected', { id });

    // Remove associated notification
    await notifications.removeByMetadata('memoryId', id);

    return { success: true, id };
  });
}

// The caller holds the memory lock while updating the file-backed indexes.
async function removeMemoryFromIndexes(id) {
  const index = await loadIndex();
  index.memories = index.memories.filter(m => m.id !== id);
  index.count = index.memories.length;
  await saveIndex(index);

  const embeddings = await loadEmbeddings();
  const hadVector = Object.hasOwn(embeddings.vectors, id);
  delete embeddings.vectors[id];
  await saveEmbeddings(embeddings);
  if (hadVector) {
    syncGraphCacheAfterMutation(embeddings, { removedId: id });
  }

  await memoryBM25.removeMemoryFromIndex(id);
}

/**
 * Search memories semantically
 */
export async function searchMemories(queryEmbedding, options = {}) {
  const embeddings = await loadEmbeddings();
  const index = await loadIndex();

  if (!queryEmbedding || Object.keys(embeddings.vectors).length === 0) {
    return { total: 0, memories: [] };
  }

  // Find similar vectors
  const minRelevance = options.minRelevance || 0.7;
  const limit = options.limit || 20;

  const similar = findAboveThreshold(queryEmbedding, embeddings.vectors, minRelevance);

  const indexMap = new Map(index.memories.map(m => [m.id, m]));

  const ranked = similar.filter(({ id }) => passesSearchMetaFilters(indexMap.get(id), options));
  ranked.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));

  const offset = options.offset ?? 0;
  const memories = ranked.slice(offset, offset + limit).map(({ id, similarity }) => ({
    ...indexMap.get(id), similarity
  }));
  return { total: ranked.length, memories };
}

/**
 * Hybrid search combining BM25 text matching and vector similarity
 * Uses Reciprocal Rank Fusion (RRF) to merge rankings
 *
 * @param {string} query - Text query for BM25
 * @param {number[]} queryEmbedding - Vector embedding for semantic search
 * @param {Object} options - Search options
 * @returns {Promise<{total: number, memories: Array}>}
 */
export async function hybridSearchMemories(query, queryEmbedding, options = {}) {
  const { limit = 20, offset, minRelevance = 0.5, ftsWeight = options.bm25Weight ?? 0.4, vectorWeight = 0.6 } = options

  const index = await loadIndex()
  const indexMap = new Map(index.memories.map(m => [m.id, m]))

  const pagedLexical = query && !queryEmbedding && offset !== undefined
  const bm25Hits = query ? await memoryBM25.searchBM25(query, { limit: Infinity, threshold: 0.05 }) : []

  // The paginated lexical fallback uses the same app scope as semantic search.
  if (pagedLexical) {
    const ranked = bm25Hits.filter(({ id }) => {
      const meta = indexMap.get(id)
      return passesSearchMetaFilters(meta, options) &&
        (!options.sourceAgentId || meta.sourceAgentId === options.sourceAgentId)
    })
    ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    const memories = ranked.slice(offset, offset + limit).map(({ id }, index) => {
      const bm25Rank = offset + index + 1
      return { ...indexMap.get(id), bm25Rank, vectorRank: null, rrfScore: ftsWeight / (RRF_K + bm25Rank), searchMethod: 'bm25' }
    })
    return { total: ranked.length, memories }
  }

  // Filter before capping and ranking: scoped results must not lose their only
  // match to a global top-N of records the caller can never receive.
  const eligible = ({ id }) => passesHybridMetaFilters(indexMap.get(id), options)
  const bm25Results = bm25Hits.filter(eligible).slice(0, limit * 2)

  // Get vector results
  let vectorResults = []
  if (queryEmbedding) {
    const embeddings = await loadEmbeddings()
    const similar = findAboveThreshold(queryEmbedding, embeddings.vectors, minRelevance * 0.5)
    vectorResults = similar.filter(eligible).slice(0, limit * 2).map(r => ({
      id: r.id,
      score: r.similarity
    }))
  }

  // Apply Reciprocal Rank Fusion (RRF) to merge BM25 + vector rankings
  const rrfScores = fuseRankingsRRF(bm25Results, vectorResults, { ftsWeight, vectorWeight })

  // Filter and sort by RRF score
  let results = Array.from(rrfScores.entries())
    .map(([id, data]) => ({
      ...indexMap.get(id),
      rrfScore: data.rrfScore,
      bm25Rank: data.bm25Rank,
      vectorRank: data.vectorRank,
      searchMethod: data.bm25Rank && data.vectorRank ? 'hybrid' :
                   data.bm25Rank ? 'bm25' : 'vector'
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit)

  return { total: results.length, memories: results }
}

/**
 * Get graph data for visualization.
 *
 * `sourceIds` mirrors the PostgreSQL backend (#10953): absent (undefined/null)
 * returns the whole graph; an array — even an empty one — returns only the
 * nodes in it and the edges whose BOTH endpoints are in it. Similarity is
 * still ranked against every stored vector, so an out-of-scope nearest
 * neighbour keeps its top-three slot.
 *
 * Optional `limit`, `types`, and `categories` filter and bound the returned
 * active memories ordered by importance descending, then recency descending.
 */
export async function getGraphData({ sourceIds, limit, types, categories } = {}) {
  if (sourceIds !== undefined && sourceIds !== null && !Array.isArray(sourceIds)) {
    throw new TypeError('getGraphData: sourceIds must be an array');
  }
  const scope = Array.isArray(sourceIds) ? new Set(sourceIds) : null;
  if (scope && scope.size === 0) return { nodes: [], edges: [], totalActive: 0 };
  const inScope = (id) => !scope || scope.has(id);

  const index = await loadIndex();
  const embeddings = await loadEmbeddings();

  const typeSet = Array.isArray(types) && types.length > 0 ? new Set(types) : null;
  const categorySet = Array.isArray(categories) && categories.length > 0 ? new Set(categories) : null;
  const matchingActive = index.memories.filter(m =>
    m.status === 'active' &&
    inScope(m.id) &&
    (!typeSet || typeSet.has(m.type)) &&
    (!categorySet || categorySet.has(m.category))
  );
  const totalActive = matchingActive.length;

  const hasLimit = limit !== undefined && limit !== null;
  const selectedMemories = hasLimit
    ? [...matchingActive]
        .sort((a, b) => {
          const impDiff = (b.importance ?? 0) - (a.importance ?? 0);
          if (impDiff !== 0) return impDiff;
          const recencyA = a.updatedAt || a.createdAt || '';
          const recencyB = b.updatedAt || b.createdAt || '';
          return recencyB.localeCompare(recencyA);
        })
        .slice(0, limit)
    : matchingActive;

  const selectedIds = new Set(selectedMemories.map(m => m.id));
  const hasNarrowingFilter = hasLimit || typeSet !== null || categorySet !== null;
  const targetAllowed = (id) => (hasNarrowingFilter ? selectedIds.has(id) : inScope(id));

  // Build nodes
  const nodes = selectedMemories.map(m => ({
    id: m.id,
    type: m.type,
    category: m.category,
    summary: m.summary,
    importance: m.importance
  }));

  // Build edges from explicit links and high similarity
  const edges = [];
  const seenEdges = new Set();

  // Batch load all memories to avoid N+1 query pattern
  // Load all memories in parallel instead of sequential loadMemory calls
  const memoryLoadPromises = selectedMemories.map(m => loadMemory(m.id));
  const loadedMemories = await Promise.all(memoryLoadPromises);
  const memoriesById = new Map();
  loadedMemories.forEach((mem, idx) => {
    if (mem) memoriesById.set(selectedMemories[idx].id, mem);
  });

  // Build explicit link edges using pre-loaded memories
  for (const memory of selectedMemories) {
    const full = memoriesById.get(memory.id);
    if (!full) continue;

    // Explicit links
    for (const targetId of full.relatedMemories) {
      if (!targetAllowed(targetId)) continue;
      const edgeKey = [memory.id, targetId].sort().join('-');
      if (!seenEdges.has(edgeKey)) {
        seenEdges.add(edgeKey);
        edges.push({ source: memory.id, target: targetId, type: 'linked', linkType: DEFAULT_MEMORY_LINK_TYPE, weight: 1.0 });
      }
    }
    for (const link of full.typedLinks || []) {
      if (!memoriesById.has(link.targetId)) continue;
      edges.push({ source: memory.id, target: link.targetId, type: 'linked', linkType: link.linkType, weight: 1.0 });
    }
  }

  // Add similarity edges (top 3 per node, >= 0.8 similarity).
  // Skip similarity work completely when no selected memory has a vector, and
  // use a selected-node global scan for narrow cold scopes instead of building
  // the full O(V^2) all-pairs cache.
  const vectors = embeddings?.vectors ?? {};
  const selectedVectorIds = [];
  for (const memory of selectedMemories) {
    if (vectors[memory.id]) {
      selectedVectorIds.push(memory.id);
    }
  }

  if (selectedVectorIds.length > 0) {
    let neighborsById;
    if (!graphSimilarityCache && !graphSimilarityBuildPromise) {
      const totalVectorCount = Object.keys(vectors).length;
      if (selectedVectorIds.length * 2 < totalVectorCount) {
        neighborsById = await findTopKNeighborsForIdsChunked(vectors, selectedVectorIds, {
          k: GRAPH_SIMILARITY_TOP_K,
          threshold: GRAPH_SIMILARITY_THRESHOLD,
          yieldFn: yieldImmediate
        });
      }
    }
    if (!neighborsById) {
      const similarityCache = await ensureGraphSimilarityCache(embeddings);
      neighborsById = similarityCache.neighborsById;
    }

    for (const id of selectedVectorIds) {
      const similar = neighborsById.get(id) || [];
      for (const item of similar) {
        // Filtered only after the global top-K: an out-of-scope neighbour still
        // consumes its slot rather than letting a lower-ranked one replace it.
        if (!targetAllowed(item.id)) continue;

        const edgeKey = [id, item.id].sort().join('-');
        if (!seenEdges.has(edgeKey)) {
          seenEdges.add(edgeKey);
          edges.push({ source: id, target: item.id, type: 'similar', weight: item.similarity });
        }
      }
    }
  }

  return { nodes, edges, totalActive };
}

/**
 * Ids of active memories that have no embedding vector yet — the backfill
 * target for "embed missing" (a record whose embedding generation failed or
 * never ran). Mirrors the memoryDB.js implementation against the file store.
 */
export async function getMemoryIdsMissingEmbedding() {
  const index = await loadIndex();
  const embeddings = await loadEmbeddings();
  const missing = new Set();
  for (const m of index.memories) {
    if (m.status !== 'active') continue;
    if (!embeddings.vectors[m.id]) missing.add(m.id);
  }
  return missing;
}

/**
 * Get memory stats
 */
export async function getStats() {
  const index = await loadIndex();
  const embeddings = await loadEmbeddings();

  const byType = {};
  const byCategory = {};
  const byStatus = {};

  for (const memory of index.memories) {
    byType[memory.type] = (byType[memory.type] || 0) + 1;
    byCategory[memory.category] = (byCategory[memory.category] || 0) + 1;
    byStatus[memory.status] = (byStatus[memory.status] || 0) + 1;
  }

  return {
    total: index.count,
    active: byStatus.active || 0,
    archived: byStatus.archived || 0,
    expired: byStatus.expired || 0,
    pendingApproval: byStatus.pending_approval || 0,
    withEmbeddings: Object.keys(embeddings.vectors).length,
    byType,
    byCategory,
    lastUpdated: index.lastUpdated
  };
}

/** Dev/test adapter: serialize with every memory writer and roll back failed writes. */
export function reviewMindMemory(input, provenance) {
  return withMemoryLock(async () => {
    const source = await loadMemory(input.memoryId);
    const previous = existingPersistentMindReview(source, input, provenance.mindId);
    if (previous) return { ok: true, duplicate: true, memoryId: source.id, review: previous };
    const originalIndex = structuredClone(await loadIndex());
    const index = structuredClone(originalIndex);
    const now = new Date().toISOString();
    const lesson = input.verdict === 'learn' ? {
      id: uuidv4(), version: 1, lastReview: null, reviewOrigin: createPersistentMindReviewOrigin(input, provenance), type: 'learning', content: input.lesson,
      summary: generateSummary(input.lesson), category: source.category, tags: [], relatedMemories: [],
      sourceAgentId: provenance.mindId, sourceTaskId: provenance.turnId, sourceAppId: null,
      confidence: source.confidence, importance: source.importance,
      embedding: null, embeddingModel: null, accessCount: 0, lastAccessed: null,
      createdAt: now, updatedAt: now, expiresAt: null, status: 'active',
      typedLinks: [{ id: uuidv4(), targetId: source.id, linkType: 'derived-from',
        note: input.rationale ?? null, createdBy: provenance.mindId, createdAt: now }],
    } : null;
    const review = createPersistentMindReview(input, provenance, lesson?.id ?? null);
    const updated = { ...source, lastReview: mergePersistentMindReview(source, review),
      ...(input.verdict === 'archive' ? { status: 'archived', archiveReason: input.rationale ?? null, updatedAt: now } : {}) };
    const persist = async () => {
      if (lesson) {
        await saveMemory(lesson);
        index.memories.push(projectIndexMeta(lesson));
      }
      index.memories = index.memories.map(meta => meta.id === source.id ? projectIndexMeta(updated) : meta);
      index.count = index.memories.length;
      await saveIndex(index);
      await saveMemory(updated);
    };
    await persist().catch(async error => {
      await saveMemory(source);
      await saveIndex(originalIndex);
      if (lesson) await deleteMemoryFiles(lesson.id);
      throw error;
    });
    if (lesson) {
      await memoryBM25.indexMemory({ id: lesson.id, content: lesson.content, type: lesson.type, tags: lesson.tags, source: lesson.sourceAppId })
        .catch(error => console.error(`⚠️ BM25 index error: ${error.message}`));
      cosEvents.emit('memory:created', { id: lesson.id, type: 'learning', summary: lesson.summary });
    }
    cosEvents.emit('memory:updated', { id: source.id, updates: { lastReview: updated.lastReview, ...(input.verdict === 'archive' ? { status: 'archived' } : {}) } });
    return { ok: true, duplicate: false, memoryId: source.id, review, lastReview: updated.lastReview };
  });
}

/** Filter the index before loading source prose; no access or retention writes. */
export async function selectMindMemoryForReview(mindId) {
  const now = Date.now();
  const cutoff = now - 30 * 86400000;
  const index = await loadIndex();
  const isCandidate = memory => memory?.status === 'active'
    && memory.sourceAgentId === mindId
    && Date.parse(memory.createdAt) < cutoff
    && !hasPrivateMindMemoryTag(memory);
  // Access timestamps live in the full record and can change without an index write.
  const candidates = index.memories.filter(isCandidate)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  for (const meta of candidates) {
    const source = await loadMemory(meta.id);
    if (isCandidate(source) && fadedPersistentMindMemoryImportance(source, now) < 0.15
        && !(source.lastReview?.expectedVersion === (source.version ?? 1) && source.lastReview?.latestVerdict)) return source;
  }
  return null;
}
