import { describe, it, expect } from 'vitest';
import { finishingWireVersion, soundtrackWireVersion } from './wireVersion.js';

const needs = (track) => soundtrackWireVersion({ tracks: [{ role: 'score', filename: 'a.wav' }, track] });

describe('soundtrackWireVersion', () => {
  it('reads the version from what the tracks hold', () => {
    expect(soundtrackWireVersion({ tracks: [] })).toBe(1);
    for (const tracks of ['x', [null]]) expect(soundtrackWireVersion({ tracks })).toBe(1);
    expect(needs({ role: 'dialogue', source: 'abc', lines: [] })).toBe(1);
    for (const field of ['id', 'anchorShotId', 'anchorAtSec', 'endSec']) expect(needs({ role: 'effects', [field]: 1 })).toBe(2);
    expect(needs({ role: 'voiceover', id: 'v' })).toBe(4);
    expect(needs({ role: 'effects', id: 'g', runwayCue: {} })).toBe(5);
    for (const field of ['takes', 'fullEndSec', 'origin', 'durationSec', 'generation']) {
      expect(needs({ role: 'score', [field]: 1 })).toBe(6);
    }
    for (const field of ['speedFps', 'reverse']) {
      const runwayCue = { picture: [{ shotId: 'a', [field]: true }] };
      expect(needs({ role: 'effects', runwayCue })).toBe(7);
      expect(needs({ role: 'score', takes: [{ runwayCue }] })).toBe(7);
    }
    const followShots = { pieces: [] };
    expect(needs({ role: 'effects', followShots })).toBe(8);
    expect(needs({ role: 'score', takes: [{ followShots }] })).toBe(8);
  });

  it('reads the version from the loudest clip sound', () => {
    expect([undefined, {}, { shots: { a: null, b: { clipVolume: 1 } } }].map(finishingWireVersion)).toEqual([1, 1, 1]);
    expect(finishingWireVersion({ shots: { a: {}, b: { clipVolume: 1.5 } } })).toBe(8);
  });
});
