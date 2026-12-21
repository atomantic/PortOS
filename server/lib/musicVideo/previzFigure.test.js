import { describe, expect, it } from 'vitest';
import { previzArm, previzArms, previzShoulder, sampleHands } from './previzFigure.js';

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe('previz arm solver', () => {
  const targets = [[0, 1.1, 0.3], [0.5, 1.6, 0], [-0.3, 0.3, 0.4], [0, 3, 0], [2, 0, -1], [0.2, 0.25, 0]];

  it.each(['stand', 'lie-left', 'lie-right', 'crouch'])('keeps both bones their length and clamps the reach in %s', (pose) => {
    for (const side of ['left', 'right']) {
      for (const target of targets) {
        const arm = previzArm(pose, side, { target, weight: 1 });
        expect(dist(arm.shoulder, arm.elbow)).toBeCloseTo(0.32, 4);
        expect(dist(arm.elbow, arm.wrist)).toBeCloseTo(0.3, 4);
        expect(arm.wrist.every(Number.isFinite)).toBe(true);
      }
    }
  });

  it('lays the shoulders along the floor on a side sleeper', () => {
    // The trunk lies along the floor: the down shoulder rests on it, the up shoulder sits one body-width higher.
    expect(previzShoulder('lie-left', 'left')[1]).toBeCloseTo(0.02, 5);
    expect(previzShoulder('lie-left', 'right')[1]).toBeCloseTo(0.42, 5);
    expect(previzShoulder('lie-right', 'right')[1]).toBeCloseTo(0.02, 5);
    expect(previzShoulder('lie-left', 'left')[0]).toBeCloseTo(1.4, 5);
  });

  it('never flips the elbow as the wrist sweeps over the upper shoulder', () => {
    const sweep = Array.from({ length: 41 }, (_, i) => previzArm('lie-left', 'right', { target: [-0.4 + i * 0.02, 1.2, 0.1 + i * 0.01], weight: 1 }));
    sweep.slice(1).forEach((arm, i) => expect(dist(arm.elbow, sweep[i].elbow)).toBeLessThan(0.1));
  });

  it('rests with no hand and rests a zero-weight hand at the same place', () => {
    expect(previzArm('stand', 'left', { target: [0, 2, 0], weight: 0 }).wrist).toEqual(previzArm('stand', 'left', null).wrist);
    expect(previzArms('stand', undefined)).toEqual([]);
  });

  it('samples hands as a pure function of the fraction', () => {
    expect(sampleHands({ left: [0, 1, 0] }, { left: [1, 1, 0] }, 0.5).left).toEqual({ target: [0.5, 1, 0], weight: 1 });
    expect(sampleHands({ left: [0, 1, 0] }, {}, 0.25).left.weight).toBeCloseTo(0.75);
    expect(sampleHands({}, {}, 0.3)).toBeUndefined();
  });
});
