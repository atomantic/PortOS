import { describe, it, expect, vi, beforeEach } from 'vitest';
import EventEmitter from 'node:events';

// Mock fs/promises
vi.mock('node:fs/promises', () => ({
  readdir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined)
}));

// Mock fs (sync)
vi.mock('node:fs', () => ({
  existsSync: vi.fn().mockReturnValue(true)
}));

// Mock uuid
vi.mock('../../lib/uuid.js', () => ({
  v4: vi.fn().mockReturnValue('test-uuid-1234')
}));

// Mock cosEvents (memory.js imports from cosEvents.js directly)
vi.mock('../cos/cosEvents.js', () => ({
  cosEvents: new EventEmitter()
}));

// Mock vectorMath (delegate normalized index & symmetric helpers to real implementations wrapped in spies)
vi.mock('../../lib/vectorMath.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    EMBEDDING_DIM: 768,
    findTopK: vi.fn().mockReturnValue([]),
    findAboveThreshold: vi.fn().mockReturnValue([]),
    dotProduct: vi.fn((...args) => actual.dotProduct(...args)),
    resolveThresholdSimilarity: vi.fn((...args) => actual.resolveThresholdSimilarity(...args)),
    createNormalizedVectorIndex: vi.fn((...args) => actual.createNormalizedVectorIndex(...args)),
    findSymmetricTopKNeighborsChunked: vi.fn((...args) => actual.findSymmetricTopKNeighborsChunked(...args)),
    findTopKNeighborsForIdsChunked: vi.fn((...args) => actual.findTopKNeighborsForIdsChunked(...args))
  };
});

vi.mock('../review.js', () => ({ removeMemoryApprovalItems: vi.fn() }));

// Mock notifications
vi.mock('../notifications.js', () => ({
  removeByMetadata: vi.fn().mockResolvedValue(undefined)
}));

// Mock fileUtils
vi.mock('../../lib/fileUtils.js', () => ({
  tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn(),
  ensureDirs: vi.fn(),
  readJSONFile: vi.fn(),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  rmGuarded: vi.fn().mockResolvedValue(undefined),
  PATHS: { memory: '/tmp/test/memory' }
}));

// Mock memoryBM25
vi.mock('./memoryBM25.js', () => ({
  indexMemory: vi.fn().mockResolvedValue(undefined),
  removeMemoryFromIndex: vi.fn().mockResolvedValue(undefined),
  searchBM25: vi.fn().mockResolvedValue([])
}));

// Mock asyncMutex - pass-through (no actual locking)
vi.mock('../../lib/asyncMutex.js', () => ({
  createMutex: () => (fn) => fn()
}));

vi.mock('../cos/cosAgentLifecycle.js', () => ({ getAgent: vi.fn(), updateAgent: vi.fn() }));

// Mock memoryConfig
vi.mock('./memoryConfig.js', () => ({
  DEFAULT_MEMORY_CONFIG: {
    enabled: true,
    embeddingModel: 'test-embedding-model',
    embeddingDimension: 768
  },
  generateSummary: vi.fn((content) => {
    if (content.length <= 150) return content;
    return content.substring(0, 147) + '...';
  })
}));

// The ACTIVE embedding model (from settings.embeddings) differs from the
// DEFAULT above, so a writer that stamped the default would fail these (#18296).
vi.mock('./memoryEmbeddings.js', () => ({
  getActiveEmbeddingModel: vi.fn().mockResolvedValue('active-settings-model')
}));

import { existsSync } from 'node:fs';
import { ensureDirs, readJSONFile, atomicWrite, rmGuarded } from '../../lib/fileUtils.js';
import * as memoryBM25 from './memoryBM25.js';
import * as notifications from '../notifications.js';
import {
  findTopK,
  findAboveThreshold,
  dotProduct,
  findSymmetricTopKNeighborsChunked,
  findTopKNeighborsForIdsChunked
} from '../../lib/vectorMath.js';
import { generateSummary } from './memoryConfig.js';
import { cosEvents } from '../cos/cosEvents.js';
import {
  createMemory,
  getMemory,
  peekMemories,
  recordMemoryAccess,
  countMemories,
  getMemories,
  updateMemory,
  updateMemoryEmbedding,
  archiveMemory,
  purgeMemory,
  approveMemory,
  rejectMemory,
  searchMemories,
  hybridSearchMemories,
  getGraphData,
  getStats,
  invalidateCaches
} from './memory.js';

describe('batch memory reads', () => {
  it('peeks without copying embeddings and increments access once per id', async () => {
    const stored = { id: 'm1', content: 'kept', embedding: [1, 2, 3], accessCount: 0, status: 'active' };
    readJSONFile.mockImplementation((path, def) => {
      if (String(path).includes(`${'m1'}/memory.json`) || String(path).endsWith('m1/memory.json')) return Promise.resolve(stored);
      return Promise.resolve(def);
    });
    const peeked = await peekMemories(['m1', 'missing', 'm1']);
    expect(peeked).toEqual([{ id: 'm1', content: 'kept', accessCount: 0, status: 'active' }]);
    expect(stored.embedding).toEqual([1, 2, 3]);
    const withEmbedding = await peekMemories(['m1'], { includeEmbedding: true });
    expect(withEmbedding[0].embedding).toEqual([1, 2, 3]);
    expect(await recordMemoryAccess(['m1', 'missing', 'm1'])).toBe(1);
    const saved = atomicWrite.mock.calls.find((call) => String(call[0]).includes('memory.json'));
    expect(saved[1].accessCount).toBe(1);
    expect(saved[1].embedding).toEqual([1, 2, 3]);
  });
});

describe('memory service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset caches between tests
    invalidateCaches();
    // Default readJSONFile behavior: return default index or embeddings based on call order
    readJSONFile.mockImplementation((filePath, defaultVal) => Promise.resolve(defaultVal));
    existsSync.mockReturnValue(true);
  });

  // Shared readJSONFile mock builder: routes memory.json / index.json / embeddings.json
  // reads to the supplied fixtures, falling back to the default for everything else.
  const makeReadMock = (memory, index, embeddings) => (path, def) => {
    if (path.includes('memory.json')) return Promise.resolve(memory ? { ...memory } : def);
    if (path.includes('index.json')) return Promise.resolve(index || def);
    if (path.includes('embeddings.json')) return Promise.resolve(embeddings || def);
    return Promise.resolve(def);
  };

  // ===========================================================================
  // createMemory
  // ===========================================================================

  describe('createMemory', () => {
    it('should create a memory with defaults', async () => {
      const data = { type: 'fact', content: 'The sky is blue' };
      const result = await createMemory(data);

      expect(result.id).toBe('test-uuid-1234');
      expect(result.type).toBe('fact');
      expect(result.content).toBe('The sky is blue');
      expect(result.category).toBe('other');
      expect(result.tags).toEqual([]);
      expect(result.relatedMemories).toEqual([]);
      expect(result.confidence).toBe(0.8);
      expect(result.importance).toBe(0.5);
      expect(result.accessCount).toBe(0);
      expect(result.status).toBe('active');
      expect(result.embedding).toBeNull();
      expect(result.embeddingModel).toBeNull();
      expect(result.createdAt).toBeDefined();
      expect(result.updatedAt).toBeDefined();
    });

    it('logs creation metadata without memory prose', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const memory = await createMemory({ type: 'fact', summary: 'Example private summary', content: 'Example private content' });

        expect(log.mock.calls.filter(([message]) => message.startsWith('🧠 Memory created:'))).toEqual([
          [`🧠 Memory created: ${memory.id} (fact)`]
        ]);
        expect(log.mock.calls.flat().join(' ')).not.toMatch(/example private/i);
      } finally {
        log.mockRestore();
      }
    });

    it('should create directories when they do not exist', async () => {
      existsSync.mockReturnValue(false);
      const data = { type: 'fact', content: 'new dir test' };
      await createMemory(data);

      expect(ensureDirs).toHaveBeenCalled();
    });

    it('should use provided fields when given', async () => {
      const data = {
        type: 'decision',
        content: 'Use React',
        summary: 'Custom summary',
        category: 'engineering',
        tags: ['frontend', 'react'],
        confidence: 0.95,
        importance: 0.9,
        sourceTaskId: 'task-1',
        sourceAgentId: 'agent-1',
        sourceAppId: 'app-1',
        status: 'pending_approval',
        expiresAt: '2026-01-01T00:00:00.000Z',
        relatedMemories: ['mem-1']
      };

      const result = await createMemory(data);

      expect(result.summary).toBe('Custom summary');
      expect(result.category).toBe('engineering');
      expect(result.tags).toEqual(['frontend', 'react']);
      expect(result.confidence).toBe(0.95);
      expect(result.importance).toBe(0.9);
      expect(result.sourceTaskId).toBe('task-1');
      expect(result.sourceAgentId).toBe('agent-1');
      expect(result.sourceAppId).toBe('app-1');
      expect(result.status).toBe('pending_approval');
      expect(result.relatedMemories).toEqual(['mem-1']);
    });

    it('should generate summary when not provided', async () => {
      const data = { type: 'fact', content: 'Short content' };
      await createMemory(data);

      expect(generateSummary).toHaveBeenCalledWith('Short content');
    });

    it('should store embedding when provided', async () => {
      const embedding = [0.1, 0.2, 0.3];
      const data = { type: 'fact', content: 'test' };

      const result = await createMemory(data, embedding);

      expect(result.embedding).toEqual([0.1, 0.2, 0.3]);
      expect(result.embeddingModel).toBe('active-settings-model');
      // Should save embeddings file, stamped with the model that made the vectors
      const embeddingsCall = atomicWrite.mock.calls.find(c => c[0].includes('embeddings.json'));
      expect(embeddingsCall).toBeDefined();
      expect(JSON.parse(embeddingsCall[1]).model).toBe('active-settings-model');
    });

    it('should not save embeddings file when no embedding provided', async () => {
      const data = { type: 'fact', content: 'no embedding' };
      await createMemory(data);

      const embeddingsCall = atomicWrite.mock.calls.find(c => c[0].includes('embeddings.json'));
      expect(embeddingsCall).toBeUndefined();
    });

    it('should add entry to index and update count', async () => {
      const data = { type: 'learning', content: 'Learned something' };
      await createMemory(data);

      // atomicWrite is called for saving memory and saving index
      const indexCall = atomicWrite.mock.calls.find(call =>
        call[0].includes('index.json')
      );
      expect(indexCall).toBeDefined();
      const savedIndex = indexCall[1];
      expect(savedIndex.count).toBe(1);
      expect(savedIndex.memories).toHaveLength(1);
      expect(savedIndex.memories[0].id).toBe('test-uuid-1234');
    });

    it('should index in BM25', async () => {
      const data = { type: 'fact', content: 'Indexed content', tags: ['tag1'] };
      await createMemory(data);

      expect(memoryBM25.indexMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'test-uuid-1234',
          content: 'Indexed content',
          type: 'fact',
          tags: ['tag1']
        })
      );
    });

    it('should emit memory:created event', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const data = { type: 'fact', content: 'test' };

      await createMemory(data);

      expect(emitSpy).toHaveBeenCalledWith('memory:created', expect.objectContaining({
        id: 'test-uuid-1234',
        type: 'fact'
      }));
    });

    it('should handle confidence of 0 via nullish coalescing', async () => {
      const data = { type: 'fact', content: 'test', confidence: 0 };
      const result = await createMemory(data);

      expect(result.confidence).toBe(0);
    });
  });

  // ===========================================================================
  // getMemory
  // ===========================================================================

  describe('getMemory', () => {
    it('should return memory and update access stats', async () => {
      const mockMemory = {
        id: 'mem-1',
        type: 'fact',
        content: 'test',
        accessCount: 5,
        lastAccessed: null
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        return Promise.resolve(def);
      });

      const result = await getMemory('mem-1');

      expect(result.accessCount).toBe(6);
      expect(result.lastAccessed).toBeDefined();
    });

    it('should skip access stat updates and disk writes when recordAccess is false', async () => {
      const mockMemory = {
        id: 'mem-1',
        type: 'fact',
        content: 'test',
        accessCount: 5,
        lastAccessed: null,
        relatedMemories: ['mem-2'],
        supersededBy: ['mem-3']
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        return Promise.resolve(def);
      });

      const result = await getMemory('mem-1', { recordAccess: false });

      expect(result.accessCount).toBe(5);
      expect(result.lastAccessed).toBeNull();
      expect(result.relatedMemories).toEqual(['mem-2']);
      expect(result.supersededBy).toEqual(['mem-3']);
      expect(atomicWrite).not.toHaveBeenCalled();
    });

    it('should return null for non-existent memory', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await getMemory('non-existent');

      expect(result).toBeNull();
    });
  });

  // ===========================================================================
  // getMemories
  // ===========================================================================

  describe('getMemories', () => {
    const makeIndex = (memories) => ({
      version: 1,
      lastUpdated: '2025-01-01T00:00:00.000Z',
      count: memories.length,
      memories
    });

    const mem1 = { id: 'm1', type: 'fact', category: 'science', tags: ['physics'], summary: 'Gravity', importance: 0.8, createdAt: '2025-01-01T00:00:00.000Z', status: 'active', sourceAppId: 'app1' };
    const mem2 = { id: 'm2', type: 'decision', category: 'engineering', tags: ['react'], summary: 'Use React', importance: 0.6, createdAt: '2025-01-02T00:00:00.000Z', status: 'active', sourceAppId: 'brain' };
    const mem3 = { id: 'm3', type: 'fact', category: 'science', tags: ['math'], summary: 'Pi', importance: 0.9, createdAt: '2025-01-03T00:00:00.000Z', status: 'archived', sourceAppId: 'app1' };

    beforeEach(() => {
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(makeIndex([mem1, mem2, mem3]));
        return Promise.resolve(def);
      });
    });

    it('should return active memories by default', async () => {
      const result = await getMemories();

      expect(result.total).toBe(2);
      expect(result.memories.every(m => m.status === 'active')).toBe(true);
    });

    it('should filter by status', async () => {
      const result = await getMemories({ status: 'archived' });

      expect(result.total).toBe(1);
      expect(result.memories[0].id).toBe('m3');
    });

    it('should filter by types', async () => {
      const result = await getMemories({ types: ['fact'] });

      expect(result.total).toBe(1);
      expect(result.memories[0].type).toBe('fact');
    });

    it('should filter by categories', async () => {
      const result = await getMemories({ categories: ['engineering'] });

      expect(result.total).toBe(1);
      expect(result.memories[0].category).toBe('engineering');
    });

    it('should filter by tags (any match)', async () => {
      const result = await getMemories({ tags: ['physics', 'react'] });

      expect(result.total).toBe(2);
    });

    it('should filter by appId', async () => {
      const result = await getMemories({ appId: 'app1' });

      expect(result.total).toBe(1);
      expect(result.memories[0].sourceAppId).toBe('app1');
    });

    it('should filter by __not_brain appId', async () => {
      const result = await getMemories({ appId: '__not_brain' });

      expect(result.total).toBe(1);
      expect(result.memories[0].sourceAppId).not.toBe('brain');
    });

    it('should sort by createdAt desc by default', async () => {
      const result = await getMemories();

      expect(result.memories[0].id).toBe('m2');
      expect(result.memories[1].id).toBe('m1');
    });

    it('should sort ascending when specified', async () => {
      const result = await getMemories({ sortOrder: 'asc' });

      expect(result.memories[0].id).toBe('m1');
    });

    it('should sort by importance', async () => {
      const result = await getMemories({ sortBy: 'importance', sortOrder: 'desc' });

      expect(result.memories[0].importance).toBeGreaterThanOrEqual(result.memories[1].importance);
    });

    it('should paginate results', async () => {
      const result = await getMemories({ offset: 0, limit: 1 });

      expect(result.total).toBe(2);
      expect(result.memories).toHaveLength(1);
    });

    it('should handle offset pagination', async () => {
      const result = await getMemories({ offset: 1, limit: 1 });

      expect(result.memories).toHaveLength(1);
    });

    it('filters by source task and can skip the in-memory total', async () => {
      const withTask = { ...mem1, sourceTaskId: 'turn-1' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(makeIndex([withTask, mem2]));
        return Promise.resolve(def);
      });
      const matched = await getMemories({ sourceTaskId: 'turn-1', includeCount: false });
      expect(matched.total).toBeNull();
      expect(matched.memories.map((memory) => memory.id)).toEqual(['m1']);
    });

    it('should return empty when no memories match filters', async () => {
      const result = await getMemories({ types: ['preference'] });

      expect(result.total).toBe(0);
      expect(result.memories).toEqual([]);
    });
  });

  // ===========================================================================
  // countMemories
  // ===========================================================================

  describe('countMemories', () => {
    const makeIndex = (memories) => ({
      version: 1,
      lastUpdated: '2025-01-01T00:00:00.000Z',
      count: memories.length,
      memories
    });

    const mem1 = { id: 'm1', type: 'fact', category: 'science', tags: ['physics'], summary: 'Gravity', importance: 0.8, createdAt: '2025-01-01T00:00:00.000Z', status: 'active', sourceAppId: 'app1' };
    const mem2 = { id: 'm2', type: 'decision', category: 'engineering', tags: ['react'], summary: 'Use React', importance: 0.6, createdAt: '2025-01-02T00:00:00.000Z', status: 'active', sourceAppId: 'brain' };
    const mem3 = { id: 'm3', type: 'fact', category: 'science', tags: ['math'], summary: 'Pi', importance: 0.9, createdAt: '2025-01-03T00:00:00.000Z', status: 'archived', sourceAppId: 'app1' };

    beforeEach(() => {
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(makeIndex([mem1, mem2, mem3]));
        return Promise.resolve(def);
      });
    });

    it('counts active memories by default', async () => {
      await expect(countMemories()).resolves.toBe(2);
    });

    it('applies the same filters as getMemories without sorting or paginating', async () => {
      const sortSpy = vi.spyOn(Array.prototype, 'sort');

      try {
        const result = await countMemories({
          status: 'active',
          tags: ['physics', 'react'],
          limit: 1,
          offset: 1,
          sortBy: 'importance'
        });

        expect(result).toBe(2);
        expect(sortSpy).not.toHaveBeenCalled();
      } finally {
        sortSpy.mockRestore();
      }
    });
  });

  // ===========================================================================
  // updateMemory
  // ===========================================================================

  describe('updateMemory', () => {
    it('should update allowed fields', async () => {
      const mockMemory = {
        id: 'mem-1',
        type: 'fact',
        content: 'old content',
        summary: 'old summary',
        category: 'other',
        tags: [],
        importance: 0.5,
        relatedMemories: [],
        status: 'active',
        sourceAppId: null
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({
          version: 1, lastUpdated: '', count: 1,
          memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'old', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }]
        });
        return Promise.resolve(def);
      });

      const result = await updateMemory('mem-1', {
        content: 'new content',
        category: 'engineering',
        tags: ['updated'],
        importance: 0.9
      });

      expect(result.content).toBe('new content');
      expect(result.category).toBe('engineering');
      expect(result.tags).toEqual(['updated']);
      expect(result.importance).toBe(0.9);
      expect(result.updatedAt).toBeDefined();
    });

    it('should auto-generate summary when content changes without explicit summary', async () => {
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'old', summary: 'old', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'old', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }] });
        return Promise.resolve(def);
      });

      await updateMemory('mem-1', { content: 'brand new content' });

      expect(generateSummary).toHaveBeenCalledWith('brand new content');
    });

    it('should not regenerate summary when both content and summary provided', async () => {
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'old', summary: 'old', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'old', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }] });
        return Promise.resolve(def);
      });

      const result = await updateMemory('mem-1', { content: 'new', summary: 'explicit summary' });

      expect(result.summary).toBe('explicit summary');
    });

    it('should regenerate summary when content is cleared to empty string', async () => {
      // Absent-vs-cleared: clearing content to "" is an intentional edit and must
      // refresh the (now-empty) summary, not leave the stale one behind (#1826).
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'old', summary: 'old summary', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, { version: 1, memories: [{ id: 'mem-1', status: 'active' }] }));

      const result = await updateMemory('mem-1', { content: '' });

      expect(generateSummary).toHaveBeenCalledWith('');
      expect(result.summary).toBe('');
    });

    it('should not regenerate summary (or throw) when content is absent', async () => {
      // The string-typed gate must keep a content-less update out of generateSummary,
      // which would throw on `undefined.length` (#1826).
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'old', summary: 'old summary', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, { version: 1, memories: [{ id: 'mem-1', status: 'active' }] }));

      const result = await updateMemory('mem-1', { status: 'archived' });

      expect(generateSummary).not.toHaveBeenCalled();
      expect(result.summary).toBe('old summary');
    });

    it('should return null for non-existent memory', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await updateMemory('non-existent', { content: 'test' });

      expect(result).toBeNull();
    });

    it('should update BM25 index when content changes', async () => {
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'old', summary: 'old', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'old', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }] });
        return Promise.resolve(def);
      });

      await updateMemory('mem-1', { content: 'new content' });

      expect(memoryBM25.indexMemory).toHaveBeenCalled();
    });

    it('should update BM25 index when tags change', async () => {
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'test', summary: 'test', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'test', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }] });
        return Promise.resolve(def);
      });

      await updateMemory('mem-1', { tags: ['new-tag'] });

      expect(memoryBM25.indexMemory).toHaveBeenCalled();
    });

    it('should reindex BM25 when content is cleared to empty string', async () => {
      // Absent-vs-cleared: clearing content to "" must reindex so the now-empty
      // document stops matching its old terms — the falsy-gated version skipped
      // the reindex and left the old text searchable (#1826).
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'searchable old text', summary: 'old', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, { version: 1, memories: [{ id: 'mem-1', status: 'active' }] }));

      await updateMemory('mem-1', { content: '' });

      expect(memoryBM25.indexMemory).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'mem-1', content: '' })
      );
    });

    it('should not reindex BM25 when neither content nor tags are in the update', async () => {
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'test', summary: 'test', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, { version: 1, memories: [{ id: 'mem-1', status: 'active' }] }));

      await updateMemory('mem-1', { category: 'engineering' });

      expect(memoryBM25.indexMemory).not.toHaveBeenCalled();
    });

    it('should emit memory:updated event', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const mockMemory = { id: 'mem-1', type: 'fact', content: 'test', summary: 'test', category: 'other', tags: [], importance: 0.5, relatedMemories: [], status: 'active', sourceAppId: null };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', type: 'fact', category: 'other', tags: [], summary: 'test', importance: 0.5, createdAt: '', status: 'active', sourceAppId: null }] });
        return Promise.resolve(def);
      });

      await updateMemory('mem-1', { category: 'updated' });

      expect(emitSpy).toHaveBeenCalledWith('memory:updated', { id: 'mem-1', updates: { category: 'updated' } });
    });
  });

  // ===========================================================================
  // updateMemoryEmbedding
  // ===========================================================================

  describe('updateMemoryEmbedding', () => {
    it('should update embedding on memory and embeddings file', async () => {
      const mockMemory = { id: 'mem-1', embedding: null, embeddingModel: null, updatedAt: '' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        return Promise.resolve(def);
      });

      const embedding = [0.5, 0.6, 0.7];
      const result = await updateMemoryEmbedding('mem-1', embedding);

      expect(result.embedding).toEqual([0.5, 0.6, 0.7]);
      expect(result.embeddingModel).toBe('active-settings-model');
    });

    it('should return null for non-existent memory', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await updateMemoryEmbedding('non-existent', [0.1]);

      expect(result).toBeNull();
    });
  });

  // ===========================================================================
  // archiveMemory / purgeMemory
  // ===========================================================================

  describe('archiveMemory / purgeMemory', () => {
    it('should archive', async () => {
      const mockMemory = { id: 'mem-1', status: 'active', updatedAt: '' };
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'active' }] };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, mockIndex));

      const result = await archiveMemory('mem-1');

      expect(result).toEqual({ success: true, id: 'mem-1' });
      expect(rmGuarded).not.toHaveBeenCalled();
      // The memory should have been saved with archived status
      const memorySaveCall = atomicWrite.mock.calls.find(c => c[0].includes('memory.json'));
      expect(memorySaveCall).toBeDefined();
      const savedMemory = memorySaveCall[1];
      expect(savedMemory.status).toBe('archived');
    });

    it.each(['pending_approval', 'active', null])('purges a memory with status %s', async (status) => {
      const memory = status ? { id: 'mem-1', status, sourceAgentId: 'agent-1' } : null;
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'active' }] };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { 'mem-1': [0.1, 0.2, 0.3] } };
      readJSONFile.mockImplementation(makeReadMock(memory, mockIndex, mockEmbeddings));

      const result = await purgeMemory('mem-1');

      expect(result).toEqual({ success: true, id: 'mem-1' });
      expect(rmGuarded).toHaveBeenCalled();
      expect(memoryBM25.removeMemoryFromIndex).toHaveBeenCalledWith('mem-1');
      expect(notifications.removeByMetadata).toHaveBeenCalledWith('memoryId', 'mem-1');
    });

    it('should emit memory:deleted event', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const mockMemory = { id: 'mem-1', status: 'active', updatedAt: '' };
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'active' }] };
      readJSONFile.mockImplementation(makeReadMock(mockMemory, mockIndex));

      await archiveMemory('mem-1');

      expect(emitSpy).toHaveBeenCalledWith('memory:deleted', { id: 'mem-1', hard: false });
    });

    it('should emit memory:deleted with hard=true on purge', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'active' }] };
      readJSONFile.mockImplementation(makeReadMock(null, mockIndex));

      await purgeMemory('mem-1');

      expect(emitSpy).toHaveBeenCalledWith('memory:deleted', { id: 'mem-1', hard: true });
    });
  });

  // ===========================================================================
  // approveMemory
  // ===========================================================================

  describe('approveMemory', () => {
    it('should approve a pending_approval memory', async () => {
      const mockMemory = { id: 'mem-1', status: 'pending_approval', sourceAgentId: 'agent-1', updatedAt: '' };
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'pending_approval' }] };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ ...mockIndex, memories: [...mockIndex.memories] });
        return Promise.resolve(def);
      });

      const result = await approveMemory('mem-1');

      expect(result.success).toBe(true);
      expect(result.memory.status).toBe('active');
      expect(notifications.removeByMetadata).toHaveBeenCalledWith('memoryId', 'mem-1');
    });

    it('should return error for non-existent memory', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await approveMemory('non-existent');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Memory not found');
    });

    it('should return error if not pending_approval', async () => {
      const mockMemory = { id: 'mem-1', status: 'active' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        return Promise.resolve(def);
      });

      const result = await approveMemory('mem-1');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Memory is not pending approval');
    });

    it('should emit memory:approved event', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const mockMemory = { id: 'mem-1', status: 'pending_approval', sourceAgentId: 'agent-1', updatedAt: '' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'pending_approval' }] });
        return Promise.resolve(def);
      });

      await approveMemory('mem-1');

      expect(emitSpy).toHaveBeenCalledWith('memory:approved', expect.objectContaining({ id: 'mem-1' }));
    });
  });

  // ===========================================================================
  // rejectMemory
  // ===========================================================================

  describe('rejectMemory', () => {
    it('should hard delete a pending_approval memory', async () => {
      const mockMemory = { id: 'mem-1', status: 'pending_approval', sourceAgentId: 'agent-1' };
      const mockIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'pending_approval' }] };
      const mockEmbeddings = { model: 'test', dimension: 0, vectors: {} };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ ...mockIndex, memories: [...mockIndex.memories] });
        if (path.includes('embeddings.json')) return Promise.resolve({ ...mockEmbeddings });
        return Promise.resolve(def);
      });

      const result = await rejectMemory('mem-1');

      expect(result.success).toBe(true);
      expect(rmGuarded).toHaveBeenCalled();
      expect(notifications.removeByMetadata).toHaveBeenCalledWith('memoryId', 'mem-1');
    });

    it('should return error for non-existent memory', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await rejectMemory('non-existent');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Memory not found');
    });

    it('should return error if not pending_approval', async () => {
      const mockMemory = { id: 'mem-1', status: 'active' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        return Promise.resolve(def);
      });

      const result = await rejectMemory('mem-1');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Memory is not pending approval');
    });

    it('should emit memory:rejected event', async () => {
      const emitSpy = vi.spyOn(cosEvents, 'emit');
      const mockMemory = { id: 'mem-1', status: 'pending_approval', sourceAgentId: 'agent-1' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('memory.json')) return Promise.resolve({ ...mockMemory });
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 1, memories: [{ id: 'mem-1', status: 'pending_approval' }] });
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        return Promise.resolve(def);
      });

      await rejectMemory('mem-1');

      expect(emitSpy).toHaveBeenCalledWith('memory:rejected', { id: 'mem-1' });
    });
  });

  // ===========================================================================
  // searchMemories
  // ===========================================================================

  describe('searchMemories', () => {
    it('applies the prompt audience filter before limiting file-backed lists and searches', async () => {
      const records = [
        { id: 'owned', sourceAgentId: 'cos-persistent-mind' },
        { id: 'name', tags: ['mind:chosen-name'] },
        { id: 'identity', tags: ['mind:core-identity'] },
        { id: 'important', tags: ['mind:important'] },
        { id: 'continuation', tags: ['mind:continuation-note'] },
        { id: 'shared', tags: null },
      ].map((record, i) => ({ ...record, status: 'active', importance: 1 - i / 10 }));
      const index = { version: 1, lastUpdated: '', count: records.length, memories: records };
      const vectors = Object.fromEntries(records.map(({ id }) => [id, [0.1]]));
      readJSONFile.mockImplementation(async (path, fallback) => {
        if (path.includes('index.json')) return index;
        if (path.includes('embeddings.json')) return { model: 'test', dimension: 1, vectors };
        return fallback;
      });
      memoryBM25.searchBM25.mockResolvedValue(records.map(({ id }) => ({ id, score: 0.9 })));
      findAboveThreshold.mockReturnValue(records.map(({ id }) => ({ id, similarity: 0.9 })));

      const options = { excludePersistentMind: true, limit: 1 };
      expect((await getMemories({ ...options, sortBy: 'importance' })).memories.map(m => m.id)).toEqual(['shared']);
      expect(await countMemories(options)).toBe(1);
      expect((await searchMemories([0.1], options)).memories.map(m => m.id)).toEqual(['shared']);
      expect((await hybridSearchMemories('query', [0.1], options)).memories.map(m => m.id)).toEqual(['shared']);
      expect((await hybridSearchMemories('query', null, { sourceAgentId: 'cos-persistent-mind' })).memories.map(m => m.id)).toEqual(['owned']);
    });

    it('should return empty when no query embedding provided', async () => {
      const result = await searchMemories(null);

      expect(result).toEqual({ total: 0, memories: [] });
    });

    it('should return empty when no embeddings exist', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const result = await searchMemories([0.1, 0.2]);

      expect(result).toEqual({ total: 0, memories: [] });
    });

    it('should filter out non-active results', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', status: 'active', tags: [] },
          { id: 'm2', type: 'fact', status: 'archived', tags: [] }
        ]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1], m2: [0.2] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      findAboveThreshold.mockReturnValue([
        { id: 'm1', similarity: 0.9 },
        { id: 'm2', similarity: 0.85 }
      ]);

      const result = await searchMemories([0.1, 0.2]);

      expect(result.total).toBe(1);
      expect(result.memories[0].id).toBe('m1');
    });

    it('should apply type filter', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', category: 'other', status: 'active', tags: [] },
          { id: 'm2', type: 'decision', category: 'other', status: 'active', tags: [] }
        ]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1], m2: [0.2] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      findAboveThreshold.mockReturnValue([
        { id: 'm1', similarity: 0.9 },
        { id: 'm2', similarity: 0.85 }
      ]);

      const result = await searchMemories([0.1], { types: ['fact'] });

      expect(result.total).toBe(1);
      expect(result.memories[0].id).toBe('m1');
    });

    it('should apply __not_brain filter', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', status: 'active', tags: [], sourceAppId: 'brain' },
          { id: 'm2', type: 'fact', status: 'active', tags: [], sourceAppId: 'other' }
        ]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1], m2: [0.2] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      findAboveThreshold.mockReturnValue([
        { id: 'm1', similarity: 0.9 },
        { id: 'm2', similarity: 0.85 }
      ]);

      const result = await searchMemories([0.1], { appId: '__not_brain' });

      expect(result.total).toBe(1);
      expect(result.memories[0].id).toBe('m2');
    });

    it('should include similarity score in results', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 1,
        memories: [{ id: 'm1', type: 'fact', status: 'active', tags: [] }]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      findAboveThreshold.mockReturnValue([{ id: 'm1', similarity: 0.95 }]);

      const result = await searchMemories([0.1]);

      expect(result.memories[0].similarity).toBe(0.95);
    });
  });

  // ===========================================================================
  // hybridSearchMemories
  // ===========================================================================

  describe('hybridSearchMemories', () => {
    it('should combine BM25 and vector results via RRF', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null },
          { id: 'm2', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null }
        ]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1], m2: [0.2] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      memoryBM25.searchBM25.mockResolvedValue([{ id: 'm1', score: 0.8 }]);
      findAboveThreshold.mockReturnValue([{ id: 'm2', similarity: 0.9 }]);

      const result = await hybridSearchMemories('test query', [0.1, 0.2]);

      expect(result.total).toBe(2);
      // Both should appear with RRF scores
      const ids = result.memories.map(m => m.id);
      expect(ids).toContain('m1');
      expect(ids).toContain('m2');
    });

    it('should scope to the owner before capping, so foreign top hits cannot crowd out the only owned match', async () => {
      const foreign = Array.from({ length: 50 }, (_, i) => ({
        id: `foreign-${i}`, type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: 'brain', sourceAgentId: 'other-agent'
      }));
      const owned = { id: 'owned', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null, sourceAgentId: 'example-mind' };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve({ version: 1, lastUpdated: '', count: 51, memories: [...foreign, owned] });
        return Promise.resolve(def);
      });
      memoryBM25.searchBM25.mockImplementation(async (_query, { limit }) =>
        [...foreign, owned].map((m, i) => ({ id: m.id, score: 100 - i })).slice(0, limit));

      const result = await hybridSearchMemories('zebra', null, { limit: 3, sourceAgentId: 'example-mind' });

      expect(result.memories.map(m => m.id)).toEqual(['owned']);
    });

    it('should mark searchMethod correctly', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 1,
        memories: [{ id: 'm1', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null }]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      memoryBM25.searchBM25.mockResolvedValue([{ id: 'm1', score: 0.8 }]);
      findAboveThreshold.mockReturnValue([{ id: 'm1', similarity: 0.9 }]);

      const result = await hybridSearchMemories('query', [0.1]);

      expect(result.memories[0].searchMethod).toBe('hybrid');
    });

    it('should handle empty query (no BM25)', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 1,
        memories: [{ id: 'm1', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null }]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });
      findAboveThreshold.mockReturnValue([{ id: 'm1', similarity: 0.9 }]);

      const result = await hybridSearchMemories('', [0.1]);

      expect(result.memories[0].searchMethod).toBe('vector');
      expect(memoryBM25.searchBM25).not.toHaveBeenCalled();
    });

    it('should handle no embedding (BM25 only)', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 1,
        memories: [{ id: 'm1', type: 'fact', status: 'active', tags: [], category: 'other', sourceAppId: null }]
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        return Promise.resolve(def);
      });
      memoryBM25.searchBM25.mockResolvedValue([{ id: 'm1', score: 0.8 }]);

      const result = await hybridSearchMemories('query', null);

      expect(result.memories[0].searchMethod).toBe('bm25');
    });

    it('should filter out non-active in hybrid results', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 1,
        memories: [{ id: 'm1', type: 'fact', status: 'archived', tags: [], category: 'other', sourceAppId: null }]
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        return Promise.resolve(def);
      });
      memoryBM25.searchBM25.mockResolvedValue([{ id: 'm1', score: 0.8 }]);

      const result = await hybridSearchMemories('query', null);

      expect(result.total).toBe(0);
    });
  });

  // ===========================================================================
  // getGraphData
  // ===========================================================================

  describe('getGraphData', () => {
    it('should return nodes and edges', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', category: 'science', summary: 'test1', importance: 0.8, status: 'active' },
          { id: 'm2', type: 'decision', category: 'eng', summary: 'test2', importance: 0.6, status: 'active' }
        ]
      };
      const mockMem1 = { id: 'm1', relatedMemories: ['m2'] };
      const mockMem2 = { id: 'm2', relatedMemories: [] };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        if (/[\\/]m1[\\/]memory\.json$/.test(path)) return Promise.resolve(mockMem1);
        if (/[\\/]m2[\\/]memory\.json$/.test(path)) return Promise.resolve(mockMem2);
        return Promise.resolve(def);
      });

      const result = await getGraphData();

      expect(result.nodes).toHaveLength(2);
      expect(result.edges).toHaveLength(1);
      expect(result.edges[0].type).toBe('linked');
    });

    it('should exclude archived memories from nodes', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '', count: 2,
        memories: [
          { id: 'm1', type: 'fact', category: 'other', summary: 'test', importance: 0.5, status: 'active' },
          { id: 'm2', type: 'fact', category: 'other', summary: 'archived', importance: 0.5, status: 'archived' }
        ]
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        if (/[\\/]m1[\\/]memory\.json$/.test(path)) return Promise.resolve({ id: 'm1', relatedMemories: [] });
        return Promise.resolve(def);
      });

      const result = await getGraphData();

      expect(result.nodes).toHaveLength(1);
    });

    // #10953: a scoped read equals the full graph filtered to scoped endpoints,
    // ranking similarity against every vector. m1's global top three are
    // m2, m3, m5 (m3/m5 out of scope); the in-scope m4 is fourth. A scope applied
    // BEFORE the top-K would promote m4 and invent an m1–m4 edge.
    it('scopes to sourceIds without promoting a lower-ranked in-scope neighbour', async () => {
      const { findTopK: realFindTopK } = await vi.importActual('../../lib/vectorMath.js');
      findTopK.mockImplementation(realFindTopK);
      try {
      const meta = (id, status = 'active') => ({ id, type: 'fact', category: 'other', summary: id, importance: 0.5, status });
      const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'];
      const mockIndex = { version: 1, lastUpdated: '', count: 9, memories: [...ids.map(id => meta(id)), meta('m9', 'archived')] };
      const vectors = {
        m1: [1, 0, 0, 0], m2: [1, 0.1, 0, 0], m3: [1, 0.15, 0, 0], m5: [1, 0, 0.2, 0],
        m4: [1, 0, 0, 0.45], m6: [1, 0, 0, 0.5], m7: [1, 0, 0, 0.55], m8: [1, 0, 0, 0.6]
      };
      const files = {
        m2: { id: 'm2', relatedMemories: ['m4'], typedLinks: [{ id: 'l1', targetId: 'm4', linkType: 'supersedes' }] },
        m4: { id: 'm4', relatedMemories: ['m2', 'm6', 'm9'] }
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: 'test', dimension: 4, vectors });
        const id = path.match(/[\\/](m\d)[\\/]memory\.json$/)?.[1];
        if (id) return Promise.resolve(files[id] ?? { id, relatedMemories: [] });
        return Promise.resolve(def);
      });

      const scope = new Set(['m1', 'm2', 'm4', 'm9', 'not-a-memory']);
      const full = await getGraphData();
      const scoped = await getGraphData({ sourceIds: [...scope] });

      expect(full.edges.length).toBeGreaterThan(scoped.edges.length);
      expect(scoped).toEqual({
        nodes: full.nodes.filter(n => scope.has(n.id)),
        edges: full.edges.filter(e => scope.has(e.source) && scope.has(e.target)),
        totalActive: 3
      });
      const pairs = scoped.edges.map(e => `${[e.source, e.target].sort().join('-')}:${e.type}`);
      expect(pairs).toContain('m1-m2:similar');
      expect(pairs).not.toContain('m1-m4:similar');
      // The archived m9 is linked from m4 in BOTH modes (the full graph does not
      // gate relatedMemories targets on status); scoping must not change that.
      expect(pairs).toContain('m4-m9:linked');

      // Empty scope stays empty (no file reads); absent scope stays the full graph.
      readJSONFile.mockClear();
      expect(await getGraphData({ sourceIds: [] })).toEqual({ nodes: [], edges: [], totalActive: 0 });
      expect(readJSONFile).not.toHaveBeenCalled();
      expect(await getGraphData({})).toEqual(full);
      } finally {
        findTopK.mockReturnValue([]);
      }
    });

    it('orders by importance descending then recency descending when limit is provided and reports totalActive', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '2026-01-05T00:00:00.000Z', count: 5,
        memories: [
          { id: 'low', type: 'fact', category: 'eng', summary: 'low', importance: 0.2, updatedAt: '2026-01-05T00:00:00.000Z', status: 'active' },
          { id: 'mid-old', type: 'fact', category: 'eng', summary: 'mid-old', importance: 0.7, updatedAt: '2026-01-01T00:00:00.000Z', status: 'active' },
          { id: 'mid-new', type: 'learning', category: 'eng', summary: 'mid-new', importance: 0.7, updatedAt: '2026-01-04T00:00:00.000Z', status: 'active' },
          { id: 'top', type: 'decision', category: 'ops', summary: 'top', importance: 0.95, updatedAt: '2026-01-02T00:00:00.000Z', status: 'active' },
          { id: 'arch', type: 'fact', category: 'eng', summary: 'arch', importance: 1.0, updatedAt: '2026-01-06T00:00:00.000Z', status: 'archived' }
        ]
      };
      const files = {
        top: { id: 'top', relatedMemories: ['mid-new', 'low'] },
        'mid-new': { id: 'mid-new', relatedMemories: [] },
        'mid-old': { id: 'mid-old', relatedMemories: [] },
        low: { id: 'low', relatedMemories: [] }
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve({ model: null, dimension: 0, vectors: {} });
        const match = path.match(/[\\/]([^\\/]+)[\\/]memory\.json$/);
        if (match && files[match[1]]) return Promise.resolve(files[match[1]]);
        return Promise.resolve(def);
      });

      const capped = await getGraphData({ limit: 2 });
      expect(capped.totalActive).toBe(4);
      expect(capped.nodes.map(n => n.id)).toEqual(['top', 'mid-new']);
      // Edge to 'low' is excluded because 'low' was capped out.
      expect(capped.edges).toEqual([
        expect.objectContaining({ source: 'top', target: 'mid-new', type: 'linked' })
      ]);

      const filtered = await getGraphData({ types: ['fact', 'learning'], categories: ['eng'], limit: 2 });
      expect(filtered.totalActive).toBe(3);
      expect(filtered.nodes.map(n => n.id)).toEqual(['mid-new', 'mid-old']);
    });

    it('caches file-backend similarity edges across repeated reads and updates incrementally on single vector changes', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '2026-01-01T00:00:00.000Z', count: 2,
        memories: [
          { id: 'm1', type: 'fact', category: 'eng', summary: 'm1', importance: 0.9, status: 'active' },
          { id: 'm2', type: 'fact', category: 'eng', summary: 'm2', importance: 0.8, status: 'active' }
        ]
      };
      const vectors = { m1: [1, 0, 0], m2: [0.99, 0.1, 0] };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        const match = path.match(/[\\/](m\d)[\\/]memory\.json$/);
        if (match) return Promise.resolve({ id: match[1], relatedMemories: [] });
        return Promise.resolve(def);
      });

      const first = await getGraphData({ limit: 300 });
      expect(first.edges).toHaveLength(1);
      expect(first.edges[0].type).toBe('similar');
      expect(findSymmetricTopKNeighborsChunked).toHaveBeenCalledTimes(1);

      findSymmetricTopKNeighborsChunked.mockClear();
      dotProduct.mockClear();
      const second = await getGraphData({ limit: 300 });
      expect(second).toEqual(first);
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      expect(dotProduct).not.toHaveBeenCalled();

      // Replacing a single embedding vector updates incrementally without a full symmetric rebuild.
      mockEmbeddings.vectors.m2 = [0, 1, 0];
      const third = await getGraphData({ limit: 300 });
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      expect(dotProduct).toHaveBeenCalled();
      expect(third.edges).toEqual([]);
    });

    it('maintains exact graph parity across incremental createMemory, updateMemoryEmbedding, and purgeMemory mutations', async () => {
      const memoriesById = new Map([
        ['m1', { id: 'm1', type: 'fact', category: 'eng', summary: 'm1', importance: 0.9, status: 'active', relatedMemories: [] }],
        ['m2', { id: 'm2', type: 'fact', category: 'eng', summary: 'm2', importance: 0.8, status: 'active', relatedMemories: [] }],
        ['m3', { id: 'm3', type: 'learning', category: 'eng', summary: 'm3', importance: 0.7, status: 'active', relatedMemories: [] }],
        ['m4', { id: 'm4', type: 'decision', category: 'ops', summary: 'm4', importance: 0.6, status: 'active', relatedMemories: [] }],
        ['m5', { id: 'm5', type: 'fact', category: 'ops', summary: 'm5', importance: 0.5, status: 'active', relatedMemories: [] }]
      ]);
      const mockIndex = {
        version: 1,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        count: memoriesById.size,
        memories: Array.from(memoriesById.values()).map(({ relatedMemories: _r, ...meta }) => meta)
      };
      // m1's top-3 are m2 (~0.999), m3 (~0.995), m4 (~0.98); m5 (~0.94) is 4th.
      const mockEmbeddings = {
        model: 'active-settings-model',
        dimension: 4,
        vectors: {
          m1: [1, 0, 0, 0],
          m2: [1, 0.05, 0, 0],
          m3: [1, 0.1, 0, 0],
          m4: [1, 0.2, 0, 0],
          m5: [1, 0.35, 0, 0]
        }
      };

      const setupReads = () => {
        readJSONFile.mockImplementation((path, def) => {
          if (path.includes('index.json')) return Promise.resolve(mockIndex);
          if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
          const match = path.match(/[\\/]([^\\/]+)[\\/]memory\.json$/);
          if (match && memoriesById.has(match[1])) {
            return Promise.resolve({ ...memoriesById.get(match[1]) });
          }
          return Promise.resolve(def);
        });
      };
      setupReads();

      const normalizeGraph = (graph) => ({
        totalActive: graph.totalActive,
        nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)),
        edges: graph.edges
          .map(e => ({
            pair: [e.source, e.target].sort().join('-'),
            type: e.type,
            weight: Number(e.weight.toFixed(12))
          }))
          .sort((a, b) => a.pair.localeCompare(b.pair) || a.type.localeCompare(b.type))
      });

      const assertParityWithColdBuild = async (optionsList) => {
        const incrementalResults = [];
        for (const opts of optionsList) {
          incrementalResults.push(normalizeGraph(await getGraphData(opts)));
        }
        invalidateCaches();
        setupReads();
        for (let i = 0; i < optionsList.length; i++) {
          const cold = normalizeGraph(await getGraphData(optionsList[i]));
          expect(incrementalResults[i]).toEqual(cold);
        }
      };

      const queryVariants = [
        {},
        { sourceIds: ['m1', 'm4', 'm5'] },
        { limit: 3 },
        { types: ['fact'], categories: ['eng'] }
      ];

      // 1. Warm the cache
      await getGraphData();
      expect(findSymmetricTopKNeighborsChunked).toHaveBeenCalledTimes(1);

      // 2. Incremental ADD via createMemory (becomes m1's new #1 neighbor, displacing m4 from m1's top-3)
      findSymmetricTopKNeighborsChunked.mockClear();
      const created = await createMemory(
        { type: 'fact', category: 'eng', content: 'added memory', importance: 0.85 },
        [1, 0.01, 0, 0]
      );
      memoriesById.set(created.id, { ...created, relatedMemories: [] });
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      await assertParityWithColdBuild(queryVariants);

      // 3. Incremental UPDATE via updateMemoryEmbedding (moves m2 orthogonal, promoting m4 back into m1's top-3)
      findSymmetricTopKNeighborsChunked.mockClear();
      await updateMemoryEmbedding('m2', [0, 0, 1, 0]);
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      await assertParityWithColdBuild(queryVariants);

      // 4. Incremental DELETE via purgeMemory (removes m3, promoting m5 into m1's top-3)
      findSymmetricTopKNeighborsChunked.mockClear();
      await purgeMemory('m3');
      memoriesById.delete('m3');
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      await assertParityWithColdBuild(queryVariants);
    });

    it('coalesces concurrent cold-cache getGraphData calls into a single similarity build and yields to the event loop', async () => {
      // 200 vectors => 19,900 pairs > default 16,384 chunkPairBudget, guaranteeing at least one setImmediate yield.
      const count = 200;
      const memories = [];
      const vectors = {};
      for (let i = 0; i < count; i++) {
        const id = `m${i}`;
        memories.push({ id, type: 'fact', category: 'eng', summary: id, importance: 0.5, status: 'active' });
        const angle = (i / count) * Math.PI * 2;
        vectors[id] = [Math.cos(angle), Math.sin(angle), 0, 0];
      }
      const mockIndex = { version: 1, lastUpdated: '2026-01-01T00:00:00.000Z', count, memories };
      const mockEmbeddings = { model: 'test', dimension: 4, vectors };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        const match = path.match(/[\\/](m\d+)[\\/]memory\.json$/);
        if (match) return Promise.resolve({ id: match[1], relatedMemories: [] });
        return Promise.resolve(def);
      });

      let timerRanDuringBuild = false;
      const timerPromise = new Promise((resolve) => {
        setImmediate(() => {
          timerRanDuringBuild = true;
          resolve();
        });
      });

      const [fullA, fullB, scoped] = await Promise.all([
        getGraphData(),
        getGraphData(),
        getGraphData({ sourceIds: ['m0', 'm1', 'm2'] })
      ]);
      await timerPromise;

      expect(findSymmetricTopKNeighborsChunked).toHaveBeenCalledTimes(1);
      expect(timerRanDuringBuild).toBe(true);
      expect(fullA).toEqual(fullB);
      expect(scoped.nodes).toHaveLength(3);
      expect(fullA.edges.length).toBeGreaterThan(0);
    });

    it('preserves canonical collection-order tie-breaking across incremental replace, delete+reinsert, and cold reads', async () => {
      const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
      const memoriesById = new Map(
        ids.map(id => [id, { id, type: 'fact', category: 'eng', summary: id, importance: 0.5, status: 'active', relatedMemories: [] }])
      );
      const mockIndex = {
        version: 1,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        count: ids.length,
        memories: ids.map(id => ({ id, type: 'fact', category: 'eng', summary: id, importance: 0.5, status: 'active' }))
      };
      const mockEmbeddings = {
        model: 'active-settings-model',
        dimension: 2,
        vectors: {
          m1: [1, 0],
          m2: [0, 1],
          m3: [4, 3],
          m4: [4, -3],
          m5: [4, 3],
          m6: [4, 3],
          m7: [4, 3]
        }
      };

      const setupReads = () => {
        readJSONFile.mockImplementation((path, def) => {
          if (path.includes('index.json')) return Promise.resolve(mockIndex);
          if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
          const match = path.match(/[\\/]([^\\/]+)[\\/]memory\.json$/);
          if (match && memoriesById.has(match[1])) {
            return Promise.resolve({ ...memoriesById.get(match[1]) });
          }
          return Promise.resolve(def);
        });
      };
      setupReads();

      // Warm full cache so subsequent updates exercise the incremental path.
      await getGraphData();
      const before = await getGraphData({ sourceIds: ['m1', 'm5'] });
      expect(before.edges).toEqual([
        { source: 'm1', target: 'm5', type: 'similar', weight: 0.8 }
      ]);

      // Replace m2 (earlier in canonical order than m5) with [4, -3] (also 0.8 with m1).
      // m1's top-3 must become [m2, m3, m4], displacing m5 identically to a cold build.
      findSymmetricTopKNeighborsChunked.mockClear();
      await updateMemoryEmbedding('m2', [4, -3]);
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();

      const afterIncremental = await getGraphData({ sourceIds: ['m1', 'm5'] });
      expect(afterIncremental.edges).toEqual([]);

      invalidateCaches();
      setupReads();
      const afterCold = await getGraphData({ sourceIds: ['m1', 'm5'] });
      expect(afterIncremental).toEqual(afterCold);

      // Re-warm full cache, then delete and reinsert m2 at the end of canonical order.
      // Because m2 now follows m5, m1's top-3 must revert to [m3, m4, m5].
      await getGraphData();
      delete mockEmbeddings.vectors.m2;
      await getGraphData({ sourceIds: ['m1', 'm5'] });
      mockEmbeddings.vectors.m2 = [4, -3];
      const afterReinsertIncremental = await getGraphData({ sourceIds: ['m1', 'm5'] });
      expect(afterReinsertIncremental.edges).toEqual([
        { source: 'm1', target: 'm5', type: 'similar', weight: 0.8 }
      ]);

      invalidateCaches();
      setupReads();
      const afterReinsertCold = await getGraphData({ sourceIds: ['m1', 'm5'] });
      expect(afterReinsertIncremental).toEqual(afterReinsertCold);
    });

    it('preserves exact 0.8 inclusive threshold boundary in graph similarity edges', async () => {
      const pad768 = (head) => [...head, ...Array(768 - head.length).fill(0)];
      const mockIndex = {
        version: 1,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        count: 3,
        memories: [
          { id: 'm1', type: 'fact', category: 'eng', summary: 'm1', importance: 0.9, status: 'active' },
          { id: 'm2', type: 'fact', category: 'eng', summary: 'm2', importance: 0.8, status: 'active' },
          { id: 'm3', type: 'fact', category: 'eng', summary: 'm3', importance: 0.7, status: 'active' }
        ]
      };
      const mockEmbeddings = {
        model: 'test',
        dimension: 768,
        vectors: {
          m1: pad768([49, 0]),
          m2: pad768([4, 3]),
          m3: pad768([4, 3.000001])
        }
      };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        const match = path.match(/[\\/](m\d)[\\/]memory\.json$/);
        if (match) return Promise.resolve({ id: match[1], relatedMemories: [] });
        return Promise.resolve(def);
      });

      // Cold narrow scope
      const scoped = await getGraphData({ sourceIds: ['m1', 'm2', 'm3'] });
      const scopedPairs = scoped.edges.map(e => `${[e.source, e.target].sort().join('-')}:${e.weight}`);
      expect(scopedPairs).toContain('m1-m2:0.8');
      expect(scoped.edges.some(e => [e.source, e.target].sort().join('-') === 'm1-m3')).toBe(false);

      // Cold full build
      invalidateCaches();
      const full = await getGraphData();
      expect(full.edges).toEqual(scoped.edges);
    });

    it('skips full cache build on cold empty/missing scope and uses O(V*D) selected-node scan for narrow cold scopes', async () => {
      const count = 200;
      const memories = [];
      const vectors = {};
      for (let i = 0; i < count; i++) {
        const id = `m${i}`;
        memories.push({ id, type: 'fact', category: 'eng', summary: id, importance: 0.5, status: 'active' });
        const angle = (i / count) * Math.PI * 2;
        vectors[id] = [Math.cos(angle), Math.sin(angle), 0, 0];
      }
      const mockIndex = { version: 1, lastUpdated: '2026-01-01T00:00:00.000Z', count, memories };
      const mockEmbeddings = { model: 'test', dimension: 4, vectors };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        const match = path.match(/[\\/](m\d+)[\\/]memory\.json$/);
        if (match) return Promise.resolve({ id: match[1], relatedMemories: [] });
        return Promise.resolve(def);
      });

      // 1. Missing sourceId -> 0 selected vectors -> zero similarity work
      const missing = await getGraphData({ sourceIds: ['not-found'] });
      expect(missing).toEqual({ nodes: [], edges: [], totalActive: 0 });
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      expect(findTopKNeighborsForIdsChunked).not.toHaveBeenCalled();
      expect(dotProduct).not.toHaveBeenCalled();

      // 2. Narrow 1-node cold scope -> uses selected-node scan, not all-pairs rebuild
      const single = await getGraphData({ sourceIds: ['m0'] });
      expect(single.nodes.map(n => n.id)).toEqual(['m0']);
      expect(single.edges).toEqual([]);
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      expect(findTopKNeighborsForIdsChunked).toHaveBeenCalledTimes(1);
      expect(findTopKNeighborsForIdsChunked).toHaveBeenCalledWith(
        vectors,
        ['m0'],
        expect.objectContaining({ k: 3, threshold: 0.8 })
      );

      // 3. Narrow 4-node cold scope matches full-graph filtered parity (preserving global top-3 slots)
      findTopKNeighborsForIdsChunked.mockClear();
      const narrowScope = new Set(['m0', 'm1', 'm5', 'm10']);
      const narrowCold = await getGraphData({ sourceIds: [...narrowScope] });
      expect(findSymmetricTopKNeighborsChunked).not.toHaveBeenCalled();
      expect(findTopKNeighborsForIdsChunked).toHaveBeenCalledTimes(1);

      const full = await getGraphData();
      expect(findSymmetricTopKNeighborsChunked).toHaveBeenCalledTimes(1);
      expect(narrowCold).toEqual({
        nodes: full.nodes.filter(n => narrowScope.has(n.id)),
        edges: full.edges.filter(e => narrowScope.has(e.source) && narrowScope.has(e.target)),
        totalActive: narrowScope.size
      });
    });
  });

  // ===========================================================================
  // getStats
  // ===========================================================================

  describe('getStats', () => {
    it('should return correct stats breakdown', async () => {
      const mockIndex = {
        version: 1, lastUpdated: '2025-01-01T00:00:00.000Z', count: 4,
        memories: [
          { id: 'm1', type: 'fact', category: 'science', status: 'active' },
          { id: 'm2', type: 'decision', category: 'engineering', status: 'active' },
          { id: 'm3', type: 'fact', category: 'science', status: 'archived' },
          { id: 'm4', type: 'fact', category: 'other', status: 'pending_approval' }
        ]
      };
      const mockEmbeddings = { model: 'test', dimension: 3, vectors: { m1: [0.1], m2: [0.2] } };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(mockIndex);
        if (path.includes('embeddings.json')) return Promise.resolve(mockEmbeddings);
        return Promise.resolve(def);
      });

      const stats = await getStats();

      expect(stats.total).toBe(4);
      expect(stats.active).toBe(2);
      expect(stats.archived).toBe(1);
      expect(stats.pendingApproval).toBe(1);
      expect(stats.expired).toBe(0);
      expect(stats.withEmbeddings).toBe(2);
      expect(stats.byType.fact).toBe(3);
      expect(stats.byType.decision).toBe(1);
      expect(stats.byCategory.science).toBe(2);
      expect(stats.lastUpdated).toBe('2025-01-01T00:00:00.000Z');
    });

    it('should handle empty index', async () => {
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));

      const stats = await getStats();

      expect(stats.total).toBe(0);
      expect(stats.active).toBe(0);
      expect(stats.withEmbeddings).toBe(0);
    });
  });

  // ===========================================================================
  // invalidateCaches
  // ===========================================================================

  describe('invalidateCaches', () => {
    it('should force reload on next access', async () => {
      // First call loads and caches
      readJSONFile.mockImplementation((path, def) => Promise.resolve(def));
      await getStats();

      // Reset readJSONFile to return different data
      const newIndex = { version: 1, lastUpdated: '', count: 1, memories: [{ id: 'm1', type: 'fact', category: 'x', status: 'active' }] };
      readJSONFile.mockImplementation((path, def) => {
        if (path.includes('index.json')) return Promise.resolve(newIndex);
        return Promise.resolve(def);
      });

      invalidateCaches();
      const stats = await getStats();

      expect(stats.total).toBe(1);
    });
  });

});
