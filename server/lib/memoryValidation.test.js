import { describe, it, expect } from 'vitest';
import {
  memoryTypeEnum,
  memoryStatusEnum,
  memoryCreateSchema,
  memorySchema,
  memoryUpdateSchema,
  memorySearchSchema,
  memoryListSchema,
  memoryGraphQuerySchema,
} from './memoryValidation.js';

describe('memoryValidation.js', () => {
  describe('memoryGraphQuerySchema', () => {
    it('defaults limit to 300 when omitted or empty', () => {
      expect(memoryGraphQuerySchema.parse({})).toEqual({
        limit: 300,
        types: undefined,
        categories: undefined
      });
      expect(memoryGraphQuerySchema.parse({ limit: '', types: '', categories: '' })).toEqual({
        limit: 300,
        types: undefined,
        categories: undefined
      });
    });

    it('accepts valid limit up to 1000 and CSV types/categories', () => {
      expect(memoryGraphQuerySchema.parse({
        limit: '1000',
        types: 'fact, learning',
        categories: 'science, eng'
      })).toEqual({
        limit: 1000,
        types: ['fact', 'learning'],
        categories: ['science', 'eng']
      });
    });

    it('rejects invalid limit values and unknown types', () => {
      expect(memoryGraphQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
      expect(memoryGraphQuerySchema.safeParse({ limit: '-5' }).success).toBe(false);
      expect(memoryGraphQuerySchema.safeParse({ limit: '1001' }).success).toBe(false);
      expect(memoryGraphQuerySchema.safeParse({ limit: 'abc' }).success).toBe(false);
      expect(memoryGraphQuerySchema.safeParse({ limit: '12.5' }).success).toBe(false);
      expect(memoryGraphQuerySchema.safeParse({ types: 'fact,unknown' }).success).toBe(false);
    });
  });

  describe('memoryTypeEnum', () => {
    it('should accept valid memory types', () => {
      expect(memoryTypeEnum.safeParse('fact').success).toBe(true);
      expect(memoryTypeEnum.safeParse('learning').success).toBe(true);
      expect(memoryTypeEnum.safeParse('observation').success).toBe(true);
      expect(memoryTypeEnum.safeParse('decision').success).toBe(true);
      expect(memoryTypeEnum.safeParse('preference').success).toBe(true);
      expect(memoryTypeEnum.safeParse('context').success).toBe(true);
    });

    it('should reject invalid types', () => {
      expect(memoryTypeEnum.safeParse('invalid').success).toBe(false);
      expect(memoryTypeEnum.safeParse('').success).toBe(false);
    });
  });

  describe('memoryStatusEnum', () => {
    it('should accept valid statuses', () => {
      expect(memoryStatusEnum.safeParse('active').success).toBe(true);
      expect(memoryStatusEnum.safeParse('archived').success).toBe(true);
      expect(memoryStatusEnum.safeParse('expired').success).toBe(true);
      expect(memoryStatusEnum.safeParse('pending_approval').success).toBe(true);
    });

    it('should reject invalid statuses', () => {
      expect(memoryStatusEnum.safeParse('deleted').success).toBe(false);
    });
  });

  describe('memoryCreateSchema', () => {
    it('should validate minimal memory creation', () => {
      const memory = {
        type: 'fact',
        content: 'The sky is blue'
      };
      const result = memoryCreateSchema.safeParse(memory);
      expect(result.success).toBe(true);
      expect(result.data.category).toBe('other');
      expect(result.data.confidence).toBe(0.8);
      expect(result.data.importance).toBe(0.5);
    });

    it('should validate complete memory creation', () => {
      const memory = {
        type: 'learning',
        content: 'React hooks are easier than class components',
        summary: 'React hooks preferred',
        category: 'patterns',
        tags: ['react', 'frontend'],
        confidence: 0.95,
        importance: 0.8,
        relatedMemories: ['550e8400-e29b-41d4-a716-446655440000'],
        sourceTaskId: 'task-123',
        sourceAgentId: 'agent-456',
        sourceAppId: 'app-789'
      };
      const result = memoryCreateSchema.safeParse(memory);
      expect(result.success).toBe(true);
    });

    it('should reject empty content', () => {
      const memory = { type: 'fact', content: '' };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should reject content over 10240 characters', () => {
      const memory = { type: 'fact', content: 'a'.repeat(10241) };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should reject summary over 500 characters', () => {
      const memory = {
        type: 'fact',
        content: 'test',
        summary: 'a'.repeat(501)
      };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should reject more than 20 tags', () => {
      const memory = {
        type: 'fact',
        content: 'test',
        tags: Array(21).fill('tag')
      };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should reject tag over 50 characters', () => {
      const memory = {
        type: 'fact',
        content: 'test',
        tags: ['a'.repeat(51)]
      };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should reject confidence outside 0-1', () => {
      expect(memoryCreateSchema.safeParse({
        type: 'fact', content: 'test', confidence: -0.1
      }).success).toBe(false);
      expect(memoryCreateSchema.safeParse({
        type: 'fact', content: 'test', confidence: 1.1
      }).success).toBe(false);
    });

    it('should reject importance outside 0-1', () => {
      expect(memoryCreateSchema.safeParse({
        type: 'fact', content: 'test', importance: -0.1
      }).success).toBe(false);
      expect(memoryCreateSchema.safeParse({
        type: 'fact', content: 'test', importance: 1.1
      }).success).toBe(false);
    });

    it('should reject invalid UUIDs in relatedMemories', () => {
      const memory = {
        type: 'fact',
        content: 'test',
        relatedMemories: ['not-a-uuid']
      };
      expect(memoryCreateSchema.safeParse(memory).success).toBe(false);
    });

    it('should allow null sourceAppId', () => {
      const memory = {
        type: 'fact',
        content: 'test',
        sourceAppId: null
      };
      const result = memoryCreateSchema.safeParse(memory);
      expect(result.success).toBe(true);
    });
  });

  describe('memorySchema', () => {
    it('should validate a complete memory with system fields', () => {
      const memory = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        type: 'fact',
        content: 'Test content',
        embedding: [0.1, 0.2, 0.3],
        embeddingModel: 'text-embedding-3-small',
        accessCount: 5,
        lastAccessed: '2026-01-15T10:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-15T10:00:00.000Z',
        expiresAt: null,
        status: 'active'
      };
      const result = memorySchema.safeParse(memory);
      expect(result.success).toBe(true);
    });

    it('should apply default status', () => {
      const memory = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        type: 'fact',
        content: 'Test',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      };
      const result = memorySchema.safeParse(memory);
      expect(result.success).toBe(true);
      expect(result.data.status).toBe('active');
    });

    it('should reject negative accessCount', () => {
      const memory = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        type: 'fact',
        content: 'Test',
        accessCount: -1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      };
      expect(memorySchema.safeParse(memory).success).toBe(false);
    });
  });

  describe('memoryUpdateSchema', () => {
    it('should allow partial updates', () => {
      const update = { content: 'Updated content' };
      const result = memoryUpdateSchema.safeParse(update);
      expect(result.success).toBe(true);
    });

    it('should allow empty object', () => {
      const result = memoryUpdateSchema.safeParse({});
      expect(result.success).toBe(true);
    });

    it('should allow status update', () => {
      const update = { status: 'archived' };
      const result = memoryUpdateSchema.safeParse(update);
      expect(result.success).toBe(true);
    });

    it('should validate provided fields', () => {
      const update = { content: '' };
      expect(memoryUpdateSchema.safeParse(update).success).toBe(false);
    });
  });

  describe('memorySearchSchema', () => {
    it('should validate search query', () => {
      const search = { query: 'react hooks' };
      const result = memorySearchSchema.safeParse(search);
      expect(result.success).toBe(true);
      expect(result.data.status).toBeUndefined();
      expect(result.data.minRelevance).toBe(0.7);
      expect(result.data.limit).toBe(20);
    });

    it('should accept an explicit active status and reject non-active ones', () => {
      expect(memorySearchSchema.safeParse({ query: 'test', status: 'active' }).success).toBe(true);
      expect(memorySearchSchema.safeParse({ query: 'test', status: 'archived' }).success).toBe(false);
      expect(memorySearchSchema.safeParse({ query: 'test', status: 'pending_approval' }).success).toBe(false);
    });

    it('should validate full search options', () => {
      const search = {
        query: 'react patterns',
        types: ['learning', 'fact'],
        categories: ['patterns', 'codebase'],
        tags: ['react'],
        status: 'active',
        minRelevance: 0.8,
        limit: 50,
        offset: 10
      };
      const result = memorySearchSchema.safeParse(search);
      expect(result.success).toBe(true);
    });

    it('should reject empty query', () => {
      expect(memorySearchSchema.safeParse({ query: '' }).success).toBe(false);
    });

    it('should reject query over 1000 characters', () => {
      expect(memorySearchSchema.safeParse({ query: 'a'.repeat(1001) }).success).toBe(false);
    });

    it('should reject minRelevance outside 0-1', () => {
      expect(memorySearchSchema.safeParse({
        query: 'test', minRelevance: 1.5
      }).success).toBe(false);
    });

    it('should reject limit over 100', () => {
      expect(memorySearchSchema.safeParse({
        query: 'test', limit: 101
      }).success).toBe(false);
    });

    it('should reject offsets over 1000', () => {
      expect(memorySearchSchema.safeParse({ query: 'test', offset: 1001 }).success).toBe(false);
    });
  });

  describe('memoryListSchema', () => {
    it('should apply defaults', () => {
      const result = memoryListSchema.safeParse({});
      expect(result.success).toBe(true);
      expect(result.data.status).toBe('active');
      expect(result.data.limit).toBe(50);
      expect(result.data.offset).toBe(0);
      expect(result.data.sortBy).toBe('createdAt');
      expect(result.data.sortOrder).toBe('desc');
    });

    it('should validate custom sorting', () => {
      const list = {
        sortBy: 'importance',
        sortOrder: 'asc'
      };
      const result = memoryListSchema.safeParse(list);
      expect(result.success).toBe(true);
    });

    it('should reject invalid sortBy', () => {
      expect(memoryListSchema.safeParse({ sortBy: 'invalid' }).success).toBe(false);
    });

    it('should reject invalid sortOrder', () => {
      expect(memoryListSchema.safeParse({ sortOrder: 'random' }).success).toBe(false);
    });

    it('should coerce query-string values', () => {
      const result = memoryListSchema.safeParse({
        types: 'fact,learning',
        categories: 'codebase, workflow',
        tags: 'a,b',
        limit: '25',
        offset: '10'
      });
      expect(result.success).toBe(true);
      expect(result.data.types).toEqual(['fact', 'learning']);
      expect(result.data.categories).toEqual(['codebase', 'workflow']);
      expect(result.data.tags).toEqual(['a', 'b']);
      expect(result.data.limit).toBe(25);
      expect(result.data.offset).toBe(10);
    });

    it('should treat empty query params as unset', () => {
      const result = memoryListSchema.safeParse({
        types: '', categories: '', tags: '', status: '', appId: '', limit: '', offset: '', sortBy: '', sortOrder: ''
      });
      expect(result.success).toBe(true);
      expect(result.data.types).toBeUndefined();
      expect(result.data.appId).toBeUndefined();
      expect(result.data.status).toBe('active');
      expect(result.data.limit).toBe(50);
      expect(result.data.sortBy).toBe('createdAt');
    });

    it('should reject a non-numeric limit', () => {
      expect(memoryListSchema.safeParse({ limit: 'abc' }).success).toBe(false);
    });

    it('should reject limit over 500', () => {
      expect(memoryListSchema.safeParse({ limit: 501 }).success).toBe(false);
      expect(memoryListSchema.safeParse({ limit: '501' }).success).toBe(false);
    });

    it('should accept limit at the 500 ceiling', () => {
      expect(memoryListSchema.safeParse({ limit: '500' }).data.limit).toBe(500);
    });

    it('should reject an unknown memory type in the csv list', () => {
      expect(memoryListSchema.safeParse({ types: 'fact,nonsense' }).success).toBe(false);
    });
  });

});
