import { describe, expect, it } from 'vitest';
import { launchTextCrossesMargin, launchTextHoldFindings, launchTextLines, launchTextWordCounts, launchVideoTextSamples } from './launchVideoTextAudit.js';

const frame = { width: 1280, height: 720 };
const box = { x0: 100, x1: 300, y0: 200, y1: 260, alpha: 1 };

describe('launch rendered text', () => {
  it('snaps each scene forward to the frame grid and caps visits while preserving every scene', () => {
    const scenes = Array.from({ length: 96 }, (_, index) => ({ startSec: index * 1.25, endSec: (index + 1) * 1.25 }));
    scenes.splice(0, 2, { startSec: 0, endSec: 1.29 }, { startSec: 1.29, endSec: 2.5 });
    const times = launchVideoTextSamples(scenes, 25);
    expect(times.flat()).toHaveLength(480);
    expect(times[1][0]).toBe(1.32);
    times.forEach((sceneTimes, i) => {
      expect(sceneTimes.length).toBeGreaterThan(0);
      for (const t of sceneTimes) {
        expect(t).toBeGreaterThanOrEqual(scenes[i].startSec);
        expect(t).toBeLessThan(scenes[i].endSec);
        expect(t * 25).toBeCloseTo(Math.round(t * 25));
      }
    });
  });

  it('measures the longest uninterrupted hold with case, punctuation and repeated words', () => {
    const scene = { startSec: 1, endSec: 3 };
    const lines = launchTextLines([{ text: '“Now,” now!', holdSec: 1 }]);
    const both = launchTextWordCounts([{ ...box, text: 'NOW Now?' }], frame);
    const one = launchTextWordCounts([{ ...box, text: 'now' }], frame);
    const samples = [both, both, one, both, both, one, one, one].map((counts, index) => ({ atSec: 1 + index / 4, counts }));
    expect(launchTextHoldFindings(scene, lines, samples)).toEqual([
      { kind: 'hold', line: 1, texts: ['“Now,” now!'], atSec: 1, visibleSec: 0.5, holdSec: 1 },
    ]);
    samples[2].counts = both;
    expect(launchTextHoldFindings(scene, lines, samples)).toEqual([]);
  });

  it('requires words to be settled and wholly in frame, and reports a never-visible line at the scene', () => {
    const scene = { startSec: 5, endSec: 6 };
    const lines = launchTextLines([{ text: 'Read me', holdSec: 0.8 }]);
    const counts = launchTextWordCounts([{ ...box, text: 'read', alpha: 0.84 }, { ...box, text: 'me', x1: 1281 }], frame);
    expect(counts.size).toBe(0);
    expect(launchTextHoldFindings(scene, lines, [{ atSec: 5, counts }])).toMatchObject([
      { kind: 'hold', line: 1, atSec: 5, visibleSec: 0 },
    ]);
  });

  it('warns only settled, visible text crossing the title-safe border', () => {
    expect(launchTextCrossesMargin({ ...box, x0: 63 }, frame)).toBe(true);
    expect(launchTextCrossesMargin({ ...box, x0: 64 }, frame)).toBe(false);
    expect(launchTextCrossesMargin({ ...box, x0: 63, alpha: 0.84 }, frame)).toBe(false);
    expect(launchTextCrossesMargin({ ...box, x0: -700, x1: -500 }, frame)).toBe(false);
  });

  it('checks the portrait caption and UI zones independently of the title-safe border', () => {
    const vertical = { width: 1080, height: 1920 };
    expect(launchTextCrossesMargin({ ...box, y0: 1400, y1: 1460 }, vertical)).toBe(false);
    expect(launchTextCrossesMargin({ ...box, y0: 1400, y1: 1461 }, vertical)).toBe(true);
    expect(launchTextCrossesMargin({ ...box, x0: 900, x1: 940, y0: 1200, y1: 1260 }, vertical)).toBe(true);
    expect(launchTextCrossesMargin(box, vertical)).toBe(true); // top tabs
    expect(launchTextCrossesMargin(box, { width: 1920, height: 1080 })).toBe(false);
  });
});
