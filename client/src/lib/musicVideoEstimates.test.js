// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { boardJobEstimate } from './musicVideoEstimates.js';

const scene = (order, extra = {}) => ({ sceneId: `s${order}`, order, startSec: order * 5, endSec: order * 5 + 5, referenceImageId: 'frame.png', ...extra });

describe('boardJobEstimate', () => {
  it('counts a Google or Higgsfield clip toward the known price', () => {
    for (const backend of ['google', 'higgsfield']) {
      const estimate = boardJobEstimate({ scenes: [scene(0), scene(1)], videoSettings: { backend } });
      expect(estimate.knownUsd).toBeGreaterThan(0);
      expect(estimate.unpriced).toBe(0);
    }
  });

  it('leaves a local batch unpriced', () => {
    const estimate = boardJobEstimate({ scenes: [scene(0)], videoSettings: { backend: 'local' } });
    expect(estimate.knownUsd).toBe(0);
    expect(estimate.unpriced).toBe(1);
  });
});
