import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('node:fs', () => ({
  promises: {
    access: vi.fn().mockRejectedValue(new Error('ENOENT')),
    readFile: vi.fn(),
    writeFile: vi.fn().mockResolvedValue()
  }
}))

vi.mock('../../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn().mockResolvedValue(),
  // atomicWrite replaced the raw fs.writeFile(JSON.stringify) index-save site (#1837);
  // route it through the mocked fs.promises.writeFile (this file mocks 'fs', not
  // 'fs/promises') so saveIndex resolves cleanly without touching real disk.
  atomicWrite: vi.fn(async (filePath, data) => {
    const payload = (typeof data === 'string' || Buffer.isBuffer(data)) ? data : JSON.stringify(data, null, 2)
    const { promises } = await import('node:fs')
    return promises.writeFile(filePath, payload)
  }),
  PATHS: { memory: '/mock/data/memory' }
}))

vi.mock('../../lib/bm25.js', () => ({
  addDocument: vi.fn((index, id) => {
    index.docIds.add(id)
    index.totalDocs++
  }),
  removeDocument: vi.fn((index, id) => {
    index.docIds.delete(id)
    index.totalDocs--
  }),
  search: vi.fn(() => []),
  createEmptyIndex: vi.fn(() => ({
    terms: {},
    docIds: new Set(),
    totalDocs: 0,
    docLengths: {},
    avgDocLength: 0
  })),
  serializeIndex: vi.fn((idx) => ({
    terms: {},
    docIds: [...idx.docIds],
    totalDocs: idx.totalDocs,
    docLengths: {},
    avgDocLength: 0
  })),
  deserializeIndex: vi.fn((parsed) => ({
    ...parsed,
    docIds: new Set(parsed.docIds || [])
  }))
}))

describe('memoryBM25', () => {
  let loadIndex
  let indexMemory
  let removeMemoryFromIndex
  let searchBM25
  let buildIndexableText
  let search

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    ;({
      loadIndex,
      indexMemory,
      removeMemoryFromIndex,
      searchBM25,
      buildIndexableText
    } = await import('./memoryBM25.js'))
    ;({ search } = await import('../../lib/bm25.js'))
  })

  describe('buildIndexableText', () => {
    it('should combine content, type, tags, and source', () => {
      const memory = {
        content: 'Hello world',
        type: 'fact',
        tags: ['greeting', 'test'],
        source: 'manual'
      }
      const text = buildIndexableText(memory)
      expect(text).toBe('Hello world fact greeting test manual')
    })

    it('should handle missing fields', () => {
      const text = buildIndexableText({})
      expect(text).toBe('')
    })

    it('should handle content only', () => {
      const text = buildIndexableText({ content: 'just content' })
      expect(text).toBe('just content')
    })

    it('should handle non-array tags gracefully', () => {
      const text = buildIndexableText({ content: 'test', tags: 'not-array' })
      expect(text).toBe('test')
    })

    it('should handle empty tags array', () => {
      const text = buildIndexableText({ content: 'test', tags: [] })
      // empty array still pushes empty string to parts, resulting in trailing space
      expect(text).toBe('test ')
    })
  })

  describe('loadIndex', () => {
    it('should return an index with expected shape', async () => {
      const index = await loadIndex()
      expect(index).toHaveProperty('totalDocs')
      expect(index).toHaveProperty('terms')
      expect(index).toHaveProperty('docIds')
    })

    it('should return cached index on subsequent calls', async () => {
      const index1 = await loadIndex()
      const index2 = await loadIndex()
      expect(index1).toBe(index2)
    })
  })

  describe('indexMemory', () => {
    it('should add a memory to the index', async () => {
      const memory = { id: 'new-1', content: 'New memory', type: 'fact', tags: ['new'] }
      await indexMemory(memory)

      expect((await loadIndex()).docIds.has('new-1')).toBe(true)
    })
  })

  describe('removeMemoryFromIndex', () => {
    it('should remove a memory from the index', async () => {
      const memory = { id: 'rm-1', content: 'To remove', type: 'fact', tags: [] }
      await indexMemory(memory)
      await removeMemoryFromIndex('rm-1')

      expect((await loadIndex()).docIds.has('rm-1')).toBe(false)
    })
  })

  describe('searchBM25', () => {
    it('should search with default options', async () => {
      search.mockReturnValueOnce([
        { docId: 'doc1', score: 1.5 },
        { docId: 'doc2', score: 0.8 }
      ])

      const results = await searchBM25('test query')
      expect(results).toEqual([
        { id: 'doc1', score: 1.5 },
        { id: 'doc2', score: 0.8 }
      ])
      expect(search).toHaveBeenCalledWith('test query', expect.any(Object), { limit: 20, threshold: 0.1 })
    })

    it('should pass custom options', async () => {
      search.mockReturnValueOnce([])

      await searchBM25('query', { limit: 5, threshold: 0.5 })
      expect(search).toHaveBeenCalledWith('query', expect.any(Object), { limit: 5, threshold: 0.5 })
    })

    it('should return empty array when no matches', async () => {
      search.mockReturnValueOnce([])
      const results = await searchBM25('no match')
      expect(results).toEqual([])
    })
  })
})
