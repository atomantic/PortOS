import { describe, expect, it } from 'vitest';
import { analyzePcm } from './audioAnalysis.js';
import { fitSchedule, joinGains } from './musicFitJoin.js';
import { RATE, noise, score } from '../test/musicFitFixtures.js';
import { planMusicFit } from './musicFitPlan.js';

const plan = (samples, over = {}) => planMusicFit({
  samples, sampleRate: RATE, analysis: analyzePcm(samples, RATE), range: { startSec: 0, endSec: samples.length / RATE },
  targetSec: 24, protect: { startSec: 4, endSec: 4 }, fadeSec: 0.06, ...over,
});
const refusal = (...args) => plan(...args).refusal?.code;
const groove = score();
const SAMPLE = 1 / 48_000;

describe('planMusicFit', () => {
  it('takes whole bars out of the repeated middle of a 32 s, 120 BPM score to fit 24 s', () => {
    const { range, seams } = plan(groove);
    expect(seams.length).toBeGreaterThan(1);
    for (const seam of seams) {
      expect(Math.abs(seam.durationSec - 24)).toBeLessThanOrEqual(2 * SAMPLE);
      // The crossfade is counted once: what plays is the kept range less what was removed.
      expect(seam.durationSec).toBeCloseTo(range.endSec - range.startSec - (seam.inSec - seam.outSec), 9);
      expect(seam).toMatchObject({ removedBeats: 16, wholeBars: true, rating: 'strong' });
      expect(seam.outSec - seam.fadeSec / 2).toBeGreaterThanOrEqual(4);
      expect(seam.inSec + seam.fadeSec / 2).toBeLessThanOrEqual(28);
    }
    const outs = seams.map((seam) => seam.outSec).sort((a, b) => a - b);
    for (let i = 1; i < outs.length; i++) expect(outs[i] - outs[i - 1]).toBeGreaterThan(1.7);
  });

  it('gives the same plan every time', () => {
    expect(plan(groove)).toEqual(plan(groove));
  });

  it('keeps the protected parts whole when they, the source offset or the fade change', () => {
    const { seams } = plan(groove, { range: { startSec: 2, endSec: 32 }, targetSec: 22, protect: { startSec: 5, endSec: 9 }, fadeSec: 0.4 });
    expect(seams.length).toBeGreaterThan(0);
    for (const seam of seams) {
      expect(seam.outSec - 0.2).toBeGreaterThanOrEqual(7);
      expect(seam.inSec + 0.2).toBeLessThanOrEqual(23);
      expect(seam.durationSec).toBeCloseTo(22, 3);
    }
  });

  it('ends early rather than late when the beats do not give the asked length, and calls a shifted bar only fair', () => {
    const { seams } = plan(groove, { targetSec: 23.6 });
    expect(seams[0]).toMatchObject({ wholeBars: false, rating: 'fair' });
    expect(seams[0].durationSec).toBeCloseTo(23.5, 2);
    expect(seams[0].offBySec).toBeCloseTo(-0.1, 2);
  });

  it('still finds the repeat under a noise floor', () => {
    const hiss = noise(3);
    expect(plan(groove.map((sample) => sample + hiss() * 0.05)).seams[0].durationSec).toBeCloseTo(24, 3);
  });

  it('refuses what it cannot fit, with the reason', () => {
    const hiss = noise();
    expect(refusal(new Float32Array(32 * RATE))).toBe('MUSIC_FIT_SILENT');
    expect(refusal(Float32Array.from({ length: 32 * RATE }, () => hiss() * 0.3))).toBe('MUSIC_FIT_NO_BEAT');
    expect(refusal(score({ sec: 20 }))).toBe('MUSIC_FIT_NOT_LONGER');
    // Every bar has its own pitch, so nothing sounds like anything else.
    expect(refusal(score({ chordAt: (bar) => ({ hz: [196 * 2 ** (bar / 12)], level: 0.3 }) }))).toBe('MUSIC_FIT_NO_MATCH');
    expect(refusal(groove, { protect: { startSec: 14, endSec: 12 } })).toBe('MUSIC_FIT_PROTECTED');
    expect(refusal(groove, { protect: { startSec: -1, endSec: 4 } })).toBe('MUSIC_FIT_INVALID');
    expect(refusal(groove, { targetSec: Number.NaN })).toBe('MUSIC_FIT_INVALID');
    // Only 15 beats fit between these, one short of the 8 s to remove.
    expect(plan(groove, { protect: { startSec: 11.9, endSec: 12.03 } }).refusal)
      .toMatchObject({ code: 'MUSIC_FIT_NO_LENGTH', message: expect.stringContaining('The nearest leaves 24.5') });
  });

  it('refuses an analysis whose beat grid is not trusted', () => {
    const analysis = { ...analyzePcm(groove, RATE), gridDecision: 'ignore', gridReason: 'Tempo is not steady' };
    expect(plan(groove, { analysis }).refusal).toMatchObject({ code: 'MUSIC_FIT_NO_BEAT', message: expect.stringContaining('tempo is not steady') });
  });
});

describe('fitSchedule', () => {
  const range = { startSec: 2, endSec: 32 };
  const seam = { outSec: 10, inSec: 18, fadeSec: 0.5, curve: 'qsin' };

  it('plays both kept ranges over one shared crossfade', () => {
    expect(fitSchedule(range, seam)).toEqual([
      { atSec: 0, sourceSec: 2, durationSec: 8.25, fadeOut: { atSec: 7.75, durationSec: 0.5, curve: 'qsin' } },
      { atSec: 7.75, sourceSec: 17.75, durationSec: 14.25, fadeIn: { atSec: 0, durationSec: 0.5, curve: 'qsin' } },
    ]);
  });

  it('plays the seconds around the join, and the uncut original through the same moment', () => {
    const join = fitSchedule(range, seam, { joinOnly: true });
    expect(join[0]).toMatchObject({ sourceSec: 7, durationSec: 3.25 });
    expect(join[1]).toMatchObject({ atSec: 2.75, sourceSec: 17.75, durationSec: 3.25 });
    expect(fitSchedule(range, seam, { joinOnly: true, original: true })).toEqual([{ atSec: 0, sourceSec: 7, durationSec: 6 }]);
    expect(fitSchedule(range, seam, { original: true })).toEqual([{ atSec: 0, sourceSec: 2, durationSec: 30 }]);
  });

  it('holds the power of unrelated sides with qsin and the level of matching sides with tri', () => {
    for (const t of [0, 0.25, 0.5, 0.9, 1]) {
      const sine = joinGains('qsin', t);
      expect(sine.out ** 2 + sine.in ** 2).toBeCloseTo(1, 12);
      const straight = joinGains('tri', t);
      expect(straight.out + straight.in).toBeCloseTo(1, 12);
    }
  });
});
