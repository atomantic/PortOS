import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateLaunchVideoAssets } from '../../lib/launchVideoValidation.js';
import './kit/portos-motion.js';

const {
  spring, track, rng, indicator, graphemes, typing, typedAt, followWidth,
  cursor, frameRect, reveal, counter, scramble, expandClip,
} = globalThis.PortosMotion;

describe('PortOS motion kit', () => {
  it('resamples unequal contours to a fixed topology over the full morph interval', async () => {
    const { compileVectorMark } = await import('../../lib/musicVideo/vectorMarkSvg.js');
    const a = compileVectorMark('<svg viewBox="0 0 10 10"><rect width="8" height="4"/></svg>');
    const b = compileVectorMark('<svg viewBox="0 0 10 10"><path d="M1 2Q5 9 9 1T8 0Z"/><circle cx="4" cy="4" r="1"/></svg>');
    const marks = [0, 0.25, 0.5, 0.75, 1].map(t => globalThis.PortosMotion.morph(a, b, t));
    for (const mark of marks) {
      expect(mark.paths.map(path => path.segments.length)).toEqual(marks[0].paths.map(path => path.segments.length));
      expect(mark.paths.every(path => path.segments.every(segment => segment.length === 6 && segment.every(Number.isFinite)))).toBe(true);
    }
    expect(marks[0].paths[1].length).toBe(0);
    expect(marks.at(-1).paths[1].length).toBeGreaterThan(0);
    expect(marks.at(-1).paths[0].start).toEqual(b.paths[0].start);
  });

  it('retargets a tracked value without a positional pop and settles on the last key', () => {
    const keys = [[0, 0], [0.2, 100], [0.35, 40], [0.5, 300]];
    // Retargeting mid-flight (before the previous spring settles) stays continuous.
    for (const [time] of keys.slice(1)) {
      expect(Math.abs(track(time + 1e-4, keys) - track(time - 1e-4, keys))).toBeLessThan(0.5);
    }
    expect(track(5, keys)).toBeCloseTo(300, 3);
    expect(spring(0)).toBe(0);
    expect(spring(3, 120, 30)).toBeCloseTo(1, 5); // critically damped path
  });

  it('stretches an indicator while travelling and closes it back to its width', () => {
    const stops = [[0, 0], [0.1, 400]];
    const moving = indicator(0.2, stops, 120);
    expect(moving.right - moving.left).toBeGreaterThan(160);
    const settled = indicator(4, stops, 120);
    expect(settled.right - settled.left).toBeCloseTo(120, 1);
  });

  it('repeats a seeded sequence exactly, so seek(t) redraws the same frame', () => {
    const a = rng(7);
    const b = rng(7);
    const first = Array.from({ length: 50 }, () => a());
    expect(Array.from({ length: 50 }, () => b())).toEqual(first);
    expect(first.every(value => value >= 0 && value < 1)).toBe(true);
    expect(rng(8)()).not.toBe(first[0]);
  });

  it('builds reproducible typing schedules with word pauses and exact endpoints', () => {
    const phrase = 'Heyy, go';
    const options = { start: 1, end: 3, seed: 42 };
    const { times } = typing(phrase, options);
    expect(typing(phrase, options).times).toEqual(times);
    expect(typing(phrase, { ...options, seed: 43 }).times).not.toEqual(times);
    expect(times).toHaveLength(phrase.length);
    expect(times[0]).toBe(1);
    expect(times.at(-1)).toBe(3);
    const intervals = times.slice(1).map((time, i) => time - times[i]);
    expect(intervals.every(interval => interval > 0)).toBe(true);
    expect(intervals[2]).toBeLessThan(intervals[1]); // repeated y
    expect(intervals[4]).toBeGreaterThan(intervals[1]); // after the comma
    expect(intervals[5]).toBeGreaterThan(intervals[1]); // after the space
    expect(typing('', options).times).toEqual([]);
    expect(typing('💡', options).times).toEqual([1]);
  });

  it('types whole graphemes and derives the caret phase from time', () => {
    const family = '👨‍👩‍👧‍👦';
    const accented = 'e\u0301';
    const phrase = family + accented + '!';
    const { times } = typing(phrase, { start: 1, end: 2, seed: 4 });
    expect(graphemes(phrase)).toEqual([family, accented, '!']);
    expect(typedAt(phrase, times, 0.1)).toEqual({ text: '', caretOn: true });
    expect(typedAt(phrase, times, 0.4)).toEqual({ text: '', caretOn: false });
    expect(typedAt(phrase, times, 0.63)).toEqual({ text: '', caretOn: true });
    expect(typedAt(phrase, times, times[0])).toEqual({ text: family, caretOn: true });
    expect(typedAt(phrase, times, times[1])).toEqual({ text: family + accented, caretOn: true });
    expect(typedAt(phrase, times, 2.5)).toEqual({ text: phrase, caretOn: false });
  });

  it('follows prefix widths continuously and settles on the last width', () => {
    const times = [1, 1.04];
    const widths = [12, 30, 50];
    expect(followWidth(1, times, widths)).toBe(12);
    const beforeSecondKey = followWidth(1.04, times.slice(0, 1), widths.slice(0, 2));
    expect(followWidth(1.04, times, widths)).toBe(beforeSecondKey);
    expect(followWidth(1.06, times, widths)).toBeGreaterThan(beforeSecondKey);
    expect(followWidth(3, times, widths)).toBeCloseTo(50, 5);
    expect(() => followWidth(1, times, [12, 30])).toThrow(RangeError);
  });

  it('requires the cursor tip to arrive early and holds the press for 0.12 seconds', () => {
    const path = [[0, 0, 0], [0.15, 80, 40]];
    const clicks = [{ t: 1, x: 80, y: 40 }];
    expect(() => cursor(0, path, [{ t: 0.2, x: 80, y: 40 }])).toThrow('cursor arrives late for click at 0.2s');
    expect(() => cursor(0, [...path, [0.9, 0, 0]], clicks)).toThrow('cursor arrives late for click at 1s');
    expect(cursor(0.99, path, clicks)).toMatchObject({ pressed: false, pressScale: 1 });
    expect(cursor(1, path, clicks).pressed).toBe(true);
    const midPress = cursor(1.06, path, clicks);
    expect(midPress.pressed).toBe(true);
    expect(midPress.pressScale).toBeLessThan(1);
    expect(midPress.x).toBeCloseTo(80, 2);
    expect(midPress.y).toBeCloseTo(40, 2);
    expect(cursor(1 + 0.12, path, clicks)).toMatchObject({ pressed: false, pressScale: 0.9 });
    expect(cursor(3, path, clicks).pressScale).toBeCloseTo(1, 5);
  });

  it('centers a target and fits both axes inside the available padding', () => {
    const viewport = { width: 800, height: 600 };
    const wide = { x: 50, y: 30, width: 400, height: 150 };
    const tall = { x: 100, y: 300, width: 300, height: 800 };
    expect(frameRect(wide, viewport, { padding: 40 })).toEqual({ scale: 1.8, x: -50, y: 111 });
    expect(frameRect(tall, viewport)).toEqual({ scale: 0.63, x: 242.5, y: -141 });
  });

  it('maps forward, center and seeded random staggers to their original indices', () => {
    const options = { start: 1.1, stagger: 0.1, duration: 0.8 };
    expect(reveal(1.15, 5, options).map(value => value > 0)).toEqual([true, false, false, false, false]);
    expect(reveal(1.15, 5, { ...options, order: 'center' }).map(value => value > 0)).toEqual([false, false, true, false, false]);
    const random = { ...options, order: 'random', seed: 7 };
    const values = reveal(1.7, 5, random);
    expect(values).toEqual(reveal(1.7, 5, random));
    expect(values).not.toEqual(reveal(1.7, 5, { ...random, seed: 8 }));
    expect([...values].sort()).toEqual(reveal(1.7, 5, options).sort());
    expect(reveal(options.start + 4 * options.stagger + options.duration, 5, random)).toEqual([1, 1, 1, 1, 1]);
  });

  it('formats a spring counter with exact endpoints', () => {
    const options = { from: -8.5, to: 13.25, start: 1, duration: 1, decimals: 2 };
    expect(counter(0, options)).toBe('-8.50');
    const moving = Number(counter(1.25, options));
    expect(moving).toBeGreaterThan(0);
    expect(moving).toBeLessThan(13.25);
    expect(counter(2, options)).toBe('13.25');
  });

  it('decodes a scramble from left to right and restores the exact text', () => {
    const phrase = '👩‍💻 Café';
    const options = { start: 1, duration: 1, seed: 5, glyphs: '◆' };
    expect(scramble(1, phrase, options)).toBe('◆ ◆◆◆◆');
    expect(scramble(1.5, phrase, options)).toBe('👩‍💻 C◆◆◆');
    expect(scramble(2, phrase, options)).toBe(phrase);
  });

  it('springs the control clip and radius to an exact full frame', () => {
    const rect = { x: 30, y: 12, width: 40, height: 20 };
    const viewport = { width: 100, height: 80 };
    const options = { start: 1, duration: 0.7, radius: 8 };
    expect(expandClip(1, rect, viewport, options)).toBe('inset(12px 30px 48px 30px round 8px)');
    const mid = expandClip(1.2, rect, viewport, options);
    const top = Number.parseFloat(mid.slice('inset('.length));
    expect(top).toBeGreaterThan(0);
    expect(top).toBeLessThan(12);
    expect(expandClip(1.7, rect, viewport, options)).toBe('inset(0px 0px 0px 0px round 0px)');
  });

  it('returns identical results for scrambled and reverse-ordered frame requests', () => {
    const rect = { x: 20, y: 30, width: 50, height: 35 };
    const viewport = { width: 200, height: 140 };
    const path = [[0, 0, 0], [0.1, 20, 30]];
    const clicks = [{ t: 1, x: 20, y: 30 }];
    const phrase = 'Run demo';
    const options = { start: 1, end: 2, duration: 1, seed: 42 };
    const read = (t) => {
      const { times } = typing(phrase, options);
      return [
        graphemes(phrase), times, typedAt(phrase, times, t), followWidth(t, times, [0, 8, 16, 24, 28, 36, 44, 52, 60]),
        cursor(t, path, clicks), frameRect(rect, viewport), reveal(t, 5, { ...options, order: 'random' }),
        counter(t, { ...options, from: 0, to: 100 }), scramble(t, phrase, options), expandClip(t, rect, viewport, options),
      ];
    };
    const times = [0, 0.8, 1.1, 1.24, 1.85, 2.7];
    const frames = times.map(read);
    for (const i of [5, 1, 4, 2, 3, 0, 2]) expect(read(times[i])).toEqual(frames[i]);
  });

  it('passes launch-video admission as a UTF-8 script asset', () => {
    const assets = new Map([
      ['/index.html', Buffer.from('<script src="portos-motion.js"></script>')],
      ['/plan.md', Buffer.from('Demo plan')],
      ['/caption.txt', Buffer.from('Demo caption')],
      ['/storyboard.json', Buffer.from(JSON.stringify({ posterSec: 0, scenes: [{ durationSec: 15, lines: [] }] }))],
      ['/portos-motion.js', readFileSync(new URL('./kit/portos-motion.js', import.meta.url))],
    ]);
    expect(validateLaunchVideoAssets(assets, { targetDurationSec: 15 }).durationSec).toBe(15);
  });

  describe('song()', () => {
    const analysis = {
      bpm: 120,
      beats: [0.5, 1, 1.5, 2],
      downbeats: [0.5, 2.5],
      sections: [{ label: 'a', startSec: 0, endSec: 1, energy: 0.2 }, { label: 'b', startSec: 1, endSec: 3, energy: 0.9 }],
      features: {
        envelopes: { fps: 10, rms: [0, 0.5, 1], low: [0, 1, 0], mid: [0.2, 0.2, 0.2], high: [0, 0, 0] },
        onsets: { low: [0.5, 1], mid: [0.75], high: [] },
        truncatedAtSec: null,
      },
    };
    const song = globalThis.PortosMotion.song(analysis);

    it('returns identical values for the same t regardless of query order', () => {
      const times = Array.from({ length: 40 }, (_, i) => i * 0.0625 - 0.2);
      const read = (t) => [song.env('low', t), song.hit('kick', t), song.hit('snare', t, 0.3), song.beatAt(t), song.beatPhase(t), song.barAt(t)];
      const forward = times.map(read);
      const order = times.map((_, i) => i).sort((a, b) => ((a * 7) % 13) - ((b * 7) % 13));
      const shuffled = [];
      for (const i of order) shuffled[i] = read(times[i]);
      expect(shuffled).toEqual(forward);
    });

    it('interpolates envelopes, decays hit pulses from past onsets only, and reads 0 outside the song', () => {
      expect(song.env('low', 0.05)).toBeCloseTo(0.5, 6);
      expect(song.env('low', 0.1)).toBeCloseTo(1, 6);
      expect(song.env('low', -1)).toBe(0);
      expect(song.env('low', 5)).toBe(0);
      expect(song.hit('kick', 0.49)).toBe(0); // before any onset
      expect(song.hit('kick', 0.5)).toBeCloseTo(1, 6);
      expect(song.hit('kick', 0.62, 0.12)).toBeCloseTo(0.5, 6);
      expect(song.hit('low', 1.0, 0.12)).toBeCloseTo(1 + 0.5 ** (0.5 / 0.12), 6);
      expect(song.hit('hat', 1)).toBe(0);
    });

    it('locates beat, bar, phase and section', () => {
      expect(song.beatAt(0.4)).toBe(-1);
      expect(song.beatAt(1.25)).toBe(1);
      expect(song.barAt(2.6)).toBe(1);
      expect(song.beatPhase(1.25)).toBeCloseTo(0.5, 6);
      expect(song.beatPhase(0.25)).toBeCloseTo(0.5, 6); // extends the first interval backwards
      expect(song.sectionAt(1.5)).toMatchObject({ index: 1, label: 'b', progress: 0.25 });
      expect(song.sectionAt(9)).toBeNull();
    });

    it('is not ready, and reads as silence, when the analysis has no feature track', () => {
      const legacy = globalThis.PortosMotion.song({ bpm: 120, beats: [0], features: null });
      expect(legacy.ready).toBe(false);
      expect(legacy.env('low', 1)).toBe(0);
      expect(legacy.hit('kick', 1)).toBe(0);
      expect(song.ready).toBe(true);
    });
  });
});
