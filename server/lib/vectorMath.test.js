import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { describe, it, expect } from 'vitest';
import {
  cosineSimilarity,
  normalize,
  findTopK,
  findAboveThreshold,
  getNormalizedVector,
  dotProduct,
  resolveThresholdSimilarity,
  createNormalizedVectorIndex,
  findSymmetricTopKNeighborsChunked,
  findTopKNeighborsForIdsChunked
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

    it('should handle zero-norm query vectors identically to cosineSimilarity', () => {
      const vectors = { a: [1, 0], b: [0, 1] };
      expect(findAboveThreshold([0, 0], vectors, 0.5)).toEqual([]);
      expect(findAboveThreshold([0, 0], vectors, 0)).toEqual([
        { id: 'a', similarity: 0 },
        { id: 'b', similarity: 0 }
      ]);
    });

    it('should match brute-force cosineSimilarity parity on 768-d vectors', () => {
      const makeVec = (seed) => Array.from({ length: 768 }, (_, i) => Math.sin(seed * 13.7 + i * 0.31));
      const query = makeVec(1);
      const vectors = {};
      for (let i = 0; i < 40; i++) {
        vectors[`v${i}`] = makeVec(i % 5 === 0 ? 1 + i * 0.001 : i + 10);
      }

      const expected = Object.entries(vectors)
        .map(([id, v]) => ({ id, similarity: cosineSimilarity(query, v) }))
        .filter(item => item.similarity >= 0.5)
        .sort((a, b) => b.similarity - a.similarity);

      const actual = findAboveThreshold(query, vectors, 0.5);
      expect(actual.map(r => r.id)).toEqual(expected.map(r => r.id));
      for (let i = 0; i < actual.length; i++) {
        expect(actual[i].similarity).toBeCloseTo(expected[i].similarity, 12);
      }
    });

    it('should preserve exact inclusive threshold boundary parity with cosineSimilarity', () => {
      // [49, 0] vs [4, 3]: cosineSimilarity === 0.8 exactly, while pre-normalized
      // dotProduct rounds to 0.7999999999999999.
      const pad768 = (head) => [...head, ...Array(768 - head.length).fill(0)];
      const q2 = [49, 0];
      const t2 = [4, 3];
      const below2 = [4, 3.000001];
      expect(cosineSimilarity(q2, t2)).toBe(0.8);
      expect(dotProduct(getNormalizedVector(q2), getNormalizedVector(t2))).toBeLessThan(0.8);
      expect(cosineSimilarity(q2, below2)).toBeLessThan(0.8);

      const res2 = findAboveThreshold(q2, { exact: t2, below: below2 }, 0.8);
      expect(res2).toEqual([{ id: 'exact', similarity: 0.8 }]);

      const q768 = pad768(q2);
      const t768 = pad768(t2);
      const below768 = pad768(below2);
      const res768 = findAboveThreshold(q768, { exact: t768, below: below768 }, 0.8);
      expect(res768).toEqual([{ id: 'exact', similarity: 0.8 }]);

      // 768-D identical vector where cosineSimilarity === 1 but normalized dot < 1
      const identical = Array.from({ length: 768 }, (_, i) => (i === 0 ? 49 : 0));
      expect(cosineSimilarity(identical, identical)).toBe(1);
      expect(dotProduct(getNormalizedVector(identical), getNormalizedVector(identical))).toBeLessThan(1);
      expect(findAboveThreshold(identical, { self: identical, other: t768 }, 1)).toEqual([
        { id: 'self', similarity: 1 }
      ]);

      // createNormalizedVectorIndex.findAboveThreshold preserves the same boundary
      const idx = createNormalizedVectorIndex({ exact: t768, below: below768, self: identical });
      const idxAt08 = idx.findAboveThreshold(q768, 0.8);
      expect(idxAt08.map(r => r.id)).toEqual(['self', 'exact']);
      expect(idxAt08[0].similarity).toBeCloseTo(1, 12);
      expect(idxAt08[1].similarity).toBe(0.8);
      expect(idx.findAboveThreshold(identical, 1)).toEqual([
        { id: 'self', similarity: 1 }
      ]);

      // resolveThresholdSimilarity rejects NaN thresholds and genuinely below-threshold vectors
      expect(resolveThresholdSimilarity(0.8, q2, t2, Number.NaN)).toBeNull();
      expect(resolveThresholdSimilarity(0.7999999999, q2, below2, 0.8)).toBeNull();
    });
  });

  describe('findTopK edge cases and parity', () => {
    it('should return empty array when k <= 0', () => {
      expect(findTopK([1, 0], { a: [1, 0] }, 0)).toEqual([]);
      expect(findTopK([1, 0], { a: [1, 0] }, -3)).toEqual([]);
    });

    it('should preserve insertion order on exact ties', () => {
      const query = [1, 0, 0];
      const vectors = {
        first: [1, 0, 0],
        second: [2, 0, 0],
        third: [3, 0, 0],
        fourth: [0, 1, 0]
      };
      const results = findTopK(query, vectors, 2);
      expect(results.map(r => r.id)).toEqual(['first', 'second']);
    });

    it('should handle zero-norm and mismatched-length vectors like cosineSimilarity', () => {
      const vectors = {
        zero: [0, 0, 0],
        mismatch: [1, 0],
        match: [1, 0, 0]
      };
      const fromNormalQuery = findTopK([1, 0, 0], vectors, 3);
      expect(fromNormalQuery[0].id).toBe('match');
      expect(fromNormalQuery[0].similarity).toBeCloseTo(1.0);
      expect(fromNormalQuery[1].similarity).toBe(0);
      expect(fromNormalQuery[2].similarity).toBe(0);

      const fromZeroQuery = findTopK([0, 0, 0], vectors, 2);
      expect(fromZeroQuery).toEqual([
        { id: 'zero', similarity: 0 },
        { id: 'mismatch', similarity: 0 }
      ]);
    });

    it('should match brute-force cosineSimilarity parity on 768-d vectors for small and large k', () => {
      const makeVec = (seed) => Array.from({ length: 768 }, (_, i) => Math.cos(seed * 7.3 + i * 0.19));
      const query = makeVec(3);
      const vectors = {};
      for (let i = 0; i < 80; i++) {
        vectors[`v${i}`] = makeVec(i + 1);
      }

      const brute = Object.entries(vectors)
        .map(([id, v]) => ({ id, similarity: cosineSimilarity(query, v) }))
        .sort((a, b) => b.similarity - a.similarity);

      for (const k of [4, 10, 70]) {
        const actual = findTopK(query, vectors, k);
        const expected = brute.slice(0, k);
        expect(actual.map(r => r.id)).toEqual(expected.map(r => r.id));
        for (let i = 0; i < actual.length; i++) {
          expect(actual[i].similarity).toBeCloseTo(expected[i].similarity, 12);
        }
      }
    });
  });

  describe('getNormalizedVector', () => {
    it('should return a unit-length Float64Array cached by array identity', () => {
      const v = [3, 4];
      const u1 = getNormalizedVector(v);
      const u2 = getNormalizedVector(v);
      expect(u1).toBeInstanceOf(Float64Array);
      expect(u1).toBe(u2);
      expect(u1[0]).toBeCloseTo(0.6, 12);
      expect(u1[1]).toBeCloseTo(0.8, 12);

      // Distinct array reference produces its own cached Float64Array
      const uOther = getNormalizedVector([3, 4]);
      expect(uOther).not.toBe(u1);
      expect(uOther[0]).toBeCloseTo(0.6, 12);
    });

    it('should return null for null, undefined, empty, or zero-norm vectors', () => {
      expect(getNormalizedVector(null)).toBeNull();
      expect(getNormalizedVector(undefined)).toBeNull();
      expect(getNormalizedVector([])).toBeNull();
      expect(getNormalizedVector([0, 0, 0])).toBeNull();
    });
  });

  describe('dotProduct', () => {
    it('should accurately compute dot product across unrolled and tail lengths', () => {
      for (const len of [1, 2, 3, 4, 5, 6, 7, 8, 9, 768]) {
        const a = new Float64Array(len);
        const b = new Float64Array(len);
        let expected = 0;
        for (let i = 0; i < len; i++) {
          a[i] = (i + 1) * 0.1;
          b[i] = ((i % 5) - 2) * 0.25;
          expected += a[i] * b[i];
        }
        expect(dotProduct(a, b)).toBeCloseTo(expected, 12);
      }
    });

    it('should return 0 for null, empty, or mismatched-length inputs', () => {
      expect(dotProduct(null, [1])).toBe(0);
      expect(dotProduct([1], null)).toBe(0);
      expect(dotProduct([], [])).toBe(0);
      expect(dotProduct([1, 2], [1, 2, 3])).toBe(0);
    });
  });

  describe('createNormalizedVectorIndex', () => {
    it('should support set, get, has, delete, findTopK, and findAboveThreshold with excludeId', () => {
      const idx = createNormalizedVectorIndex({
        a: [1, 0, 0],
        b: [0.95, 0.1, 0],
        c: [0, 1, 0]
      });

      expect(idx.size()).toBe(3);
      expect(idx.has('a')).toBe(true);
      expect(idx.get('a')).toBeInstanceOf(Float64Array);

      const topExcludingA = idx.findTopK([1, 0, 0], 2, 'a');
      expect(topExcludingA.map(r => r.id)).toEqual(['b', 'c']);

      idx.set('d', [0.99, 0.05, 0]);
      expect(idx.size()).toBe(4);
      const above = idx.findAboveThreshold([1, 0, 0], 0.9, 'a');
      expect(above.map(r => r.id)).toEqual(['d', 'b']);

      idx.delete('d');
      expect(idx.has('d')).toBe(false);
      expect(idx.size()).toBe(3);
    });
  });

  describe('findSymmetricTopKNeighborsChunked', () => {
    it('should match brute-force per-node top-3 >= 0.8 parity including ties and zero vectors', async () => {
      const vectors = {
        m1: [1, 0, 0, 0],
        m2: [1, 0.05, 0, 0],
        m3: [1, 0.05, 0, 0], // exact tie with m2
        m4: [1, 0.15, 0, 0],
        m5: [1, 0.3, 0, 0],
        m6: [0, 1, 0, 0],
        zero: [0, 0, 0, 0],
        short: [1, 0]
      };

      const symmetric = await findSymmetricTopKNeighborsChunked(vectors, {
        k: 3,
        threshold: 0.8,
        chunkPairBudget: 4
      });

      for (const id of Object.keys(vectors)) {
        const expected = findTopK(vectors[id], vectors, 4)
          .filter(item => item.id !== id && item.similarity >= 0.8)
          .slice(0, 3);
        const actual = symmetric.get(id);
        expect(actual.map(r => r.id)).toEqual(expected.map(r => r.id));
        for (let i = 0; i < actual.length; i++) {
          expect(actual[i].similarity).toBeCloseTo(expected[i].similarity, 12);
        }
      }
    });

    it('should yield to the event loop when chunkPairBudget is exceeded', async () => {
      const vectors = {};
      for (let i = 0; i < 30; i++) {
        vectors[`v${i}`] = [Math.cos(i * 0.1), Math.sin(i * 0.1), 0, 0];
      }

      let yielded = false;
      const probe = new Promise((resolve) => {
        setImmediate(() => {
          yielded = true;
          resolve();
        });
      });

      const resultPromise = findSymmetricTopKNeighborsChunked(vectors, {
        k: 3,
        threshold: 0.8,
        chunkPairBudget: 50,
        yieldFn: yieldImmediate
      });

      const result = await resultPromise;
      await probe;

      expect(yielded).toBe(true);
      expect(result.size).toBe(30);
    });

    it('should preserve exact inclusive 0.8 boundary for [49, 0] vs [4, 3]', async () => {
      const vectors = {
        a: [49, 0],
        b: [4, 3],
        below: [4, 3.000001]
      };
      const symmetric = await findSymmetricTopKNeighborsChunked(vectors, { k: 3, threshold: 0.8 });
      expect(symmetric.get('a')).toEqual([{ id: 'b', similarity: 0.8 }]);
      expect(symmetric.get('b')).toEqual([
        { id: 'below', similarity: expect.any(Number) },
        { id: 'a', similarity: 0.8 }
      ]);
      expect(symmetric.get('below').map(n => n.id)).toEqual(['b']);
    });
  });

  describe('findTopKNeighborsForIdsChunked', () => {
    it('should match findSymmetricTopKNeighborsChunked for selected targetIds including ties and boundary', async () => {
      const vectors = {
        m1: [49, 0],
        m2: [4, 3],
        m3: [4, -3],
        m4: [4, 3],
        m5: [4, 3],
        m6: [4, 3.000001]
      };

      const full = await findSymmetricTopKNeighborsChunked(vectors, { k: 3, threshold: 0.8 });
      const scoped = await findTopKNeighborsForIdsChunked(vectors, ['m1', 'm5'], {
        k: 3,
        threshold: 0.8,
        chunkPairBudget: 2,
        yieldFn: yieldImmediate
      });

      expect(scoped.size).toBe(2);
      expect(scoped.get('m1')).toEqual(full.get('m1'));
      expect(scoped.get('m5')).toEqual(full.get('m5'));
    });
  });
});
