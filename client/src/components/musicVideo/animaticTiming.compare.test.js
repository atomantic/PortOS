// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { sequenceTakeSelectionPatch } from '../../../../server/lib/musicVideo/musicVideoSequenceTake.js';
import { clipTimeAt } from './animaticTiming.js';

const active = { kind: 'video', assetId: 'active', takeId: 'a' };
const challenger = {
  kind: 'video', assetId: 'challenger', takeId: 'b',
  sequence: { sceneIds: ['prior', 'second'], index: 1, offsetFrames: 24, from: 'cut' },
  shotInstruction: { shotMode: 'performance', edit: { inSec: 2, outSec: 5 } },
};
const audition = (scene, take) => ({
  ...scene, videoHistoryId: take.assetId, ...sequenceTakeSelectionPatch(scene, take),
});
const numberedFrame = (scene, songTime, duration, fps) => {
  const target = clipTimeAt(scene, songTime, duration, { showGaps: true, fps });
  return target == null ? null : Math.floor(target * fps);
};

describe('numbered source frames on the comparison song clock', () => {
  it('maps the common cut through each take’s edit-in, sequence offset, speed and native cadence', () => {
    const scene = {
      sceneId: 'second', videoHistoryId: 'active', takes: [active, challenger], shotMode: 'performance',
      startSec: 10, endSec: 13, loop: false, speedFps: 12, offsetFrames: 12,
    };
    const a = audition(scene, active);
    const b = audition(scene, challenger);
    expect([9.75, 10, 10.5, 11, 12, 13].map((t) => [
      numberedFrame(a, t, 8, 24), numberedFrame(b, t, 5, 30),
    ])).toEqual([[null, null], [12, 90], [30, 112], [48, 135], [84, null], [null, null]]);
    expect(scene).toMatchObject({ videoHistoryId: 'active', offsetFrames: 12 });
    expect(audition(b, active).offsetFrames).toBeNull();
  });

  it('shows the reversed frames in order, then a gap or an authored hold', () => {
    const reversed = { startSec: 2, endSec: 6, reverse: true, speedFps: 24, offsetFrames: 12, loop: true };
    expect([2, 2.25, 3, 4].map((t) => numberedFrame(reversed, t, 3, 24))).toEqual([59, 47, 11, null]);
    expect(numberedFrame({ ...reversed, holdLastFrame: true }, 4, 3, 24)).toBe(0);
    expect(numberedFrame({ ...reversed, offsetFrames: 72, holdLastFrame: true }, 2, 3, 24)).toBeNull();
  });

  it('ends a performance take at its edited out-point and holds the last covered frame when asked', () => {
    const take = {
      ...challenger, sequence: null,
      shotInstruction: { shotMode: 'performance', edit: { inSec: 2, outSec: 3.01 } },
    };
    const scene = { startSec: 6, endSec: 10, shotMode: 'performance', loop: true, takes: [take] };
    const b = audition(scene, take);
    expect([6, 7, 7.02, 8].map((t) => numberedFrame(b, t, 9, 30))).toEqual([60, 90, null, null]);
    expect(numberedFrame({ ...b, holdLastFrame: true }, 8, 9, 30)).toBe(90);
  });

  it('honors lead, loop and forward hold across the cut', () => {
    const scene = { startSec: 3, endSec: 8, offsetFrames: -12, speedFps: 24 };
    const times = [3, 3.5, 3.75, 4.5, 5];
    expect(times.map((t) => numberedFrame(scene, t, 2, 30))).toEqual([0, 0, 15, 0, 30]);
    expect(times.map((t) => numberedFrame({ ...scene, loop: false }, t, 2, 30))).toEqual([0, 0, 15, null, null]);
    expect(numberedFrame({ ...scene, loop: false, holdLastFrame: true }, 5, 2, 30)).toBe(59);
  });
});
