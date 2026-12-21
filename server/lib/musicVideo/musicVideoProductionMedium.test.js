import { describe, expect, it } from 'vitest';
import { normalizeProductionMedium, productionMediumAddition, rendersIntercut, steppedClock, steppedHoldPlan } from './musicVideoProductionMedium.js';

describe('production medium policy', () => {
  it('keeps an unrecognized or absent medium as today (null, no chip, scene cutting stays)', () => {
    expect(normalizeProductionMedium('claymation')).toBeNull();
    expect(productionMediumAddition({})).toBeNull();
    expect(productionMediumAddition({ productionMedium: 'stepped' })).toMatchObject({ id: 'production-medium', label: 'Production medium' });
    expect(rendersIntercut({ composition: { cutting: 'scene' } })).toBe(false);
    expect(rendersIntercut({})).toBe(false);
  });

  it('intercuts a beat-graphic project unless the director chose scene cutting', () => {
    expect(rendersIntercut({ productionMedium: 'beat-graphic' })).toBe(true);
    expect(rendersIntercut({ productionMedium: 'beat-graphic', composition: { cutting: 'scene' } })).toBe(false);
    expect(rendersIntercut({ productionMedium: 'stepped' })).toBe(false);
  });
});

// Uniquely catches the performance exemption and a gap in the tiling: the hold plan is
// what decides which delivered frames are paired.
describe('steppedHoldPlan', () => {
  const sections = [
    { sceneId: 'a', startSec: 0, endSec: 2 },
    { sceneId: 'perf', startSec: 2, endSec: 3 },
    { sceneId: 'b', startSec: 3, endSec: 4 },
    { sceneId: 'c', startSec: 4, endSec: 5 },
  ];

  it('holds every shot but a performance, merging neighbours, and tiles the file', () => {
    const { parts, exemptSceneIds } = steppedHoldPlan(sections, { performanceSceneIds: ['perf'], fps: 24, totalFrames: 120 });
    expect(parts).toEqual([
      { startFrame: 0, endFrame: 48, held: true },
      { startFrame: 48, endFrame: 72, held: false },
      { startFrame: 72, endFrame: 120, held: true },
    ]);
    expect(exemptSceneIds).toEqual(['perf']);
  });

  it('offsets the song by the cold open and leaves the open and any outro unheld', () => {
    const { parts } = steppedHoldPlan(sections, { performanceSceneIds: [], fps: 24, leadSec: 1, totalFrames: 168 });
    expect(parts).toEqual([
      { startFrame: 0, endFrame: 24, held: false },
      { startFrame: 24, endFrame: 144, held: true },
      { startFrame: 144, endFrame: 168, held: false },
    ]);
  });

  // Uniquely catches a draft excerpt restarting the pairing at its own first frame.
  it("keeps the song's pairing in a file that starts inside a held run", () => {
    // 31 frames in: the first frame pairs with song frame 30, before the file.
    expect(steppedHoldPlan(sections, { fps: 24, leadSec: -31 / 24, totalFrames: 24 }).parts).toEqual([
      { startFrame: 0, endFrame: 1, held: false },
      { startFrame: 1, endFrame: 24, held: true },
    ]);
    expect(steppedHoldPlan(sections, { fps: 24, leadSec: -30 / 24, totalFrames: 24 }).parts).toEqual([{ startFrame: 0, endFrame: 24, held: true }]);
    // A performance run that began before the file is copied as before.
    expect(steppedHoldPlan(sections, { performanceSceneIds: ['perf'], fps: 24, leadSec: -49 / 24, totalFrames: 48 }).parts).toEqual([
      { startFrame: 0, endFrame: 23, held: false },
      { startFrame: 23, endFrame: 48, held: true },
    ]);
  });
});

describe('steppedClock', () => {
  const sections = [
    { sceneId: 'a', startSec: 0, endSec: 2 },
    { sceneId: 'perf', startSec: 2, endSec: 4 },
  ];
  const project = { productionMedium: 'stepped', scenes: [{ sceneId: 'perf', shotMode: 'performance' }] };

  it('is null unless the project is stepped', () => {
    expect(steppedClock({ productionMedium: 'beat-graphic' }, sections)).toBeNull();
    expect(steppedClock({}, sections)).toBeNull();
  });

  it('holds frames in pairs on held shots and leaves performance shots alone', () => {
    const clock = steppedClock(project, sections, { fps: 24 });
    expect(clock.holds('a')).toBe(true);
    expect(clock.holds('perf')).toBe(false);
    // Frames 4 and 5 both show frame 4 (middle of its interval).
    expect(clock.timeAt(4 / 24)).toBeCloseTo(4.5 / 24, 6);
    expect(clock.timeAt(5.2 / 24)).toBeCloseTo(4.5 / 24, 6);
    expect(clock.timeAt(6 / 24)).toBeCloseTo(6.5 / 24, 6);
    expect(clock.timeAt(3)).toBe(3);
  });
});
