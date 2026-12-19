import { describe, it, expect } from 'vitest';
import {
  cosineSimilarity,
  normalize,
  findTopK,
  findAboveThreshold
} from './vectorMath.js';

describe('vectorMath.js', () => {
  describe('cosineSimilarity', () => {
    it('should return 1 for identical vectors', () => {
      const a = [1, 2, 3];
      const b = [1, 2, 3];
      expect(cosineSimilarity(a, b)).toBeCloseTo(1.0);
    });

    it('should return -1 for opposite vectors', () => {
      const a = [1, 0, 0];
      const b = [-1, 0, 0];
      expect(cosineSimilarity(a, b)).toBeCloseTo(-1.0);
    });

    it('should return 0 for orthogonal vectors', () => {
      const a = [1, 0, 0];
      const b = [0, 1, 0];
      expect(cosineSimilarity(a, b)).toBeCloseTo(0.0);
    });

    it('should return 0 for null inputs', () => {
      expect(cosineSimilarity(null, [1, 2])).toBe(0);
      expect(cosineSimilarity([1, 2], null)).toBe(0);
      expect(cosineSimilarity(null, null)).toBe(0);
    });

    it('should return 0 for undefined inputs', () => {
      expect(cosineSimilarity(undefined, [1, 2])).toBe(0);
      expect(cosineSimilarity([1, 2], undefined)).toBe(0);
    });

    it('should return 0 for vectors of different lengths', () => {
      expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
    });

    it('should return 0 for empty vectors', () => {
      expect(cosineSimilarity([], [])).toBe(0);
    });

    it('should return 0 for zero vectors', () => {
      expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
    });

    it('should handle high-dimensional vectors', () => {
      const a = Array(768).fill(0.5);
      const b = Array(768).fill(0.5);
      expect(cosineSimilarity(a, b)).toBeCloseTo(1.0);
    });
  });

  describe('normalize', () => {
    it('should normalize a vector to unit length', () => {
      const v = [3, 4];
      const normalized = normalize(v);
      const length = Math.sqrt(normalized[0] ** 2 + normalized[1] ** 2);
      expect(length).toBeCloseTo(1.0);
    });

    it('should preserve direction', () => {
      const v = [3, 4];
      const normalized = normalize(v);
      expect(normalized[0] / normalized[1]).toBeCloseTo(3 / 4);
    });

    it('should return empty array for null/undefined', () => {
      expect(normalize(null)).toEqual([]);
      expect(normalize(undefined)).toEqual([]);
    });

    it('should return empty array for empty vector', () => {
      expect(normalize([])).toEqual([]);
    });

    it('should return zero vector for zero input', () => {
      const result = normalize([0, 0, 0]);
      expect(result).toEqual([0, 0, 0]);
    });

    it('should handle single-element vectors', () => {
      const result = normalize([5]);
      expect(result).toEqual([1]);
    });
  });

  describe('findTopK', () => {
    it('should find the top K most similar vectors', () => {
      const query = [1, 0, 0];
      const vectors = {
        'a': [1, 0, 0],       // similarity: 1.0
        'b': [0.9, 0.1, 0],   // similarity: ~0.99
        'c': [0, 1, 0],       // similarity: 0
        'd': [-1, 0, 0]       // similarity: -1.0
      };

      const results = findTopK(query, vectors, 2);

      expect(results).toHaveLength(2);
      expect(results[0].id).toBe('a');
      expect(results[0].similarity).toBeCloseTo(1.0);
      expect(results[1].id).toBe('b');
    });

    it('should return empty array for null query', () => {
      expect(findTopK(null, { a: [1, 2] }, 5)).toEqual([]);
    });

    it('should return empty array for null vectors', () => {
      expect(findTopK([1, 2], null, 5)).toEqual([]);
    });

    it('should return empty array for empty vectors', () => {
      expect(findTopK([1, 2], {}, 5)).toEqual([]);
    });

    it('should return all vectors if k > vector count', () => {
      const query = [1, 0];
      const vectors = { 'a': [1, 0], 'b': [0, 1] };
      const results = findTopK(query, vectors, 10);
      expect(results).toHaveLength(2);
    });

    it('should default k to 10', () => {
      const query = [1, 0];
      const vectors = {};
      for (let i = 0; i < 15; i++) {
        vectors[`v${i}`] = [1, 0];
      }
      const results = findTopK(query, vectors);
      expect(results).toHaveLength(10);
    });
  });

  describe('findAboveThreshold', () => {
    it('should find vectors above similarity threshold', () => {
      const query = [1, 0, 0];
      const vectors = {
        'a': [1, 0, 0],       // similarity: 1.0
        'b': [0.9, 0.1, 0],   // similarity: ~0.99
        'c': [0.5, 0.5, 0],   // similarity: ~0.71
        'd': [0, 1, 0]        // similarity: 0
      };

      const results = findAboveThreshold(query, vectors, 0.8);

      expect(results.length).toBe(2);
      expect(results.every(r => r.similarity >= 0.8)).toBe(true);
    });

    it('should return sorted by similarity descending', () => {
      const query = [1, 0];
      const vectors = {
        'a': [0.8, 0.2],
        'b': [1, 0],
        'c': [0.9, 0.1]
      };

      const results = findAboveThreshold(query, vectors, 0.5);

      for (let i = 0; i < results.length - 1; i++) {
        expect(results[i].similarity).toBeGreaterThanOrEqual(results[i + 1].similarity);
      }
    });

    it('should return empty for null inputs', () => {
      expect(findAboveThreshold(null, { a: [1] }, 0.5)).toEqual([]);
      expect(findAboveThreshold([1], null, 0.5)).toEqual([]);
    });

    it('should return empty for empty vectors', () => {
      expect(findAboveThreshold([1, 2], {}, 0.5)).toEqual([]);
    });

    it('should default threshold to 0.7', () => {
      const query = [1, 0];
      const vectors = {
        'a': [1, 0],        // 1.0
        'b': [0.6, 0.4]     // ~0.83
      };
      const results = findAboveThreshold(query, vectors);
      expect(results.length).toBe(2);
    });
  });
});
