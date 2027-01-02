import { describe, it, expect } from 'vitest';
import { applyLyricAlignment, settleAroundHandStarts } from './pipeline.js';
import { hasPlayableLyricWordTimings } from '../musicVideo/timedText.js';

const w = (word, startSec, endSec, conf = 'matched') => ({ w: word, startSec, endSec, conf });
const raw = (forcedWords) => ({ forcedWords, recognized: [], stemPcm: null, windowed: false, durationSec: 20 });
const fresh = [[w('one', 1, 1.5), w('two', 1.6, 2.1), w('three', 2.2, 2.7), w('four', 2.8, 3.3)]];
const handSet = (text, words) => [{ id: 'a', text, startSec: 1, endSec: 3.3, words }];

describe('applyLyricAlignment hand-set words', () => {
  it('keeps hand-set words, takes the rest from the alignment and never overlaps them', () => {
    const cues = handSet('one two three four', [
      w('one', 0.9, 1.4, 'interpolated'), w('two', 1.55, 2.4, 'manual'), w('three', 2.4, 2.9, 'manual'), w('four', 3, 3.1, 'interpolated'),
    ]);
    const [cue] = applyLyricAlignment(raw(fresh), cues).cues;
    expect(cue.words[1]).toEqual(w('two', 1.55, 2.4, 'manual'));
    expect(cue.words[2]).toEqual(w('three', 2.4, 2.9, 'manual'));
    expect(cue.words[0]).toMatchObject({ startSec: 1, endSec: 1.5, conf: 'matched' });
    expect(cue.words[3]).toMatchObject({ startSec: 2.9, endSec: 3.3, conf: 'matched' });
    expect(cue.words[0].endSec).toBeLessThanOrEqual(cue.words[1].startSec);
    expect(cue.matched).toBe(1);
    expect(cue.suspect).toBe(false);
  });

  it('keeps a line whose words are all hand-set untouched', () => {
    const words = ['one', 'two', 'three', 'four'].map((word, i) => w(word, 5 + i, 5.5 + i, 'manual'));
    const [cue] = applyLyricAlignment(raw(fresh), handSet('one two three four', words)).cues;
    expect(cue.words).toEqual(words);
  });

  it('re-aligns a line whose text changed and drops the manual marks', () => {
    const cues = handSet('one two three five', [
      w('one', 0.9, 1.4, 'manual'), w('two', 1.5, 2, 'manual'), w('three', 2.1, 2.6, 'manual'), w('four', 2.7, 3, 'manual'),
    ]);
    const [cue] = applyLyricAlignment(raw(fresh), cues).cues;
    expect(cue.words).toEqual(fresh[0]);
  });

  it('replaces a line the director asked to re-align by id', () => {
    const cues = handSet('one two three four', [
      w('one', 0.9, 1.4, 'manual'), w('two', 1.5, 2, 'manual'), w('three', 2.1, 2.6, 'manual'), w('four', 2.7, 3, 'manual'),
    ]);
    const [cue] = applyLyricAlignment({ ...raw(fresh), windowed: true, forcedWords: fresh }, cues, { cueId: 'a' }).cues;
    expect(cue.words.every((word) => word.conf === 'matched')).toBe(true);
  });
});

describe('applyLyricAlignment hand-set line starts', () => {
  const line = (startSec) => [{ id: 'a', text: 'one two three four', startSec, endSec: null, startSet: true }];
  it('begins the first word at a start set inside it', () => {
    const [cue] = applyLyricAlignment(raw(fresh), line(1.2)).cues;
    expect(cue).toMatchObject({ startSec: 1.2, endSec: 3.3, startSet: true });
    expect(cue.words[0]).toEqual(w('one', 1.2, 1.5));
    expect(cue.words.slice(1)).toEqual(fresh[0].slice(1));
  });

  it('fits words heard before the start in front of the next word instead of dropping the line', () => {
    const heard = [[w('I', 1, 1.1), w('love', 1.3, 1.6), w('you', 1.7, 2), w('so', 2.1, 2.4)]];
    const at = (startSec) => applyLyricAlignment(raw(heard), [{ id: 'a', text: 'I love you so', startSec, endSec: null, startSet: true }]).cues[0];
    expect(at(1.15)).toMatchObject({ startSec: 1.15, endSec: 2.4, matched: 0.75, suspect: true });
    expect(at(1.15).words).toEqual([w('I', 1.15, 1.3, 'interpolated'), ...heard[0].slice(1)]);
    // 50 ms before "you" is too short for two words, so "you" shares its time with them.
    expect(at(1.65).words).toEqual([w('I', 1.65, 1.767, 'interpolated'), w('love', 1.767, 1.883, 'interpolated'), w('you', 1.883, 2, 'interpolated'), heard[0][3]]);
    // The last word is still being sung at the start, so every word shares what is left of it.
    const late = at(2.2).words;
    expect([late[0].startSec, late[3].endSec]).toEqual([2.2, 2.4]);
    expect(late.every((word) => word.endSec > word.startSec)).toBe(true);
  });

  it('drops words the model heard before the line starts', () => {
    const [cue] = applyLyricAlignment(raw(fresh), line(8)).cues;
    expect(cue).toMatchObject({ startSec: 8, endSec: null, startSet: true });
    expect(cue.words).toBeUndefined();
    expect(cue.suspect).toBeUndefined();
  });

  const fit = (words, startSec) => applyLyricAlignment(raw([words]),
    [{ id: 'a', text: words.map((word) => word.w).join(' '), startSec, endSec: null, startSet: true }]).cues[0];
  it('takes the next word into the group when the start falls just before a word', () => {
    const cue = fit([w('one', 1, 1.1), w('two', 1.15, 1.2), w('three', 1.201, 1.5)], 1.2);
    expect(cue.words.map((word) => [word.startSec, word.endSec])).toEqual([[1.2, 1.3], [1.3, 1.4], [1.4, 1.5]]);
    expect(hasPlayableLyricWordTimings(cue, 20)).toBe(true);
  });

  it('keeps the start without word times when the words cannot fit after it', () => {
    const cue = fit([w('one', 10, 11), w('two', 11, 12), w('three', 12, 13), w('four', 13, 14.1)], 14);
    expect(cue).toMatchObject({ startSec: 14, endSec: 14.1 });
    expect(cue.words).toBeUndefined();
  });

  it('never returns a word shorter than 50 ms, wherever the start falls', () => {
    const words = [w('one', 1, 1.1), w('two', 1.15, 1.2), w('three', 1.201, 1.5), w('four', 1.5, 1.56), w('five', 1.7, 2)];
    for (let ms = 1001; ms < 2000; ms++) {
      const cue = fit(words, ms / 1000);
      expect(cue.startSec).toBe(ms / 1000);
      if (!cue.words) { expect(ms).toBeGreaterThan(1750); continue; }
      for (const word of cue.words) expect(Math.round((word.endSec - word.startSec) * 1000), `start ${ms}`).toBeGreaterThanOrEqual(50);
    }
  });
});

describe('settleAroundHandStarts late tail words', () => {
  const words = [w('one', 8, 8.4), w('two', 9, 9.4), w('three', 10, 10.4)];
  const line = { id: 'a', text: 'one two three', startSec: 8, endSec: 10.4, words, matched: 1, suspect: false };
  const settle = (startSec, cue = line) => settleAroundHandStarts([cue, { id: 'b', text: 'next', startSec, endSec: null, startSet: true }])[0];
  const moved = (word, startSec, endSec) => w(word, startSec, endSec, 'interpolated');

  it('fits one late word before the hand start and keeps the other times', () => {
    const cue = settle(9.8);
    expect(cue).toMatchObject({ startSec: 8, endSec: 9.8, suspect: false });
    expect(cue.words).toEqual([words[0], words[1], moved('three', 9.4, 9.8)]);
  });

  it('fits two late words', () => {
    const cue = settle(8.8);
    expect(cue).toMatchObject({ startSec: 8, endSec: 8.8, suspect: false });
    expect(cue.words).toEqual([words[0], moved('two', 8.4, 8.6), moved('three', 8.6, 8.8)]);
  });

  it('ends the word before a little earlier when it sings up to the hand start', () => {
    const cue = settle(10, { ...line, words: [words[0], { ...words[1], endSec: 10 }, words[2]] });
    expect(cue.words).toEqual([words[0], { ...words[1], endSec: 9.95 }, moved('three', 9.95, 10)]);
  });

  it('does not stretch a late word over a long gap', () => {
    const cue = settle(12, { ...line, endSec: 13, words: [words[0], words[1], w('three', 12.5, 12.9)] });
    expect(cue).toMatchObject({ endSec: 9.9 });
    expect(cue.words).toEqual([words[0], words[1], moved('three', 9.4, 9.9)]);
  });

  it('times the whole line again when the late words do not fit', () => {
    const cue = settle(8.08);
    expect(cue.suspect).toBe(true);
    expect(cue.startSec).toBeLessThan(8);
    expect(cue.words.every((word) => word.conf === 'interpolated' && word.endSec <= 8.08)).toBe(true);
  });

  it('never moves a hand-set word in the tail', () => {
    const hand = [words[0], words[1], { ...words[2], conf: 'manual' }];
    const cue = settle(9.8, { ...line, words: hand });
    expect(cue).toMatchObject({ startSec: null, endSec: null, words: hand });
  });
});

describe('applyLyricAlignment unconfirmed lines', () => {
  const lines = [{ id: 'a', text: 'one two three four', startSec: 1, endSec: 3.3, unconfirmed: true },
    { id: 'b', text: 'one two three four', startSec: 5, endSec: 7.3, unconfirmed: true }];
  it('clears the mark on every re-aligned line of a whole-song pass', () => {
    const { cues } = applyLyricAlignment(raw([fresh[0], fresh[0]]), lines);
    expect(cues.map((cue) => cue.unconfirmed)).toEqual([undefined, undefined]);
  });
  it('clears only the re-aligned line of a one-line pass', () => {
    const { cues } = applyLyricAlignment(raw([fresh[0], fresh[0]]), lines, { cueId: 'a' });
    expect(cues.map((cue) => cue.unconfirmed)).toEqual([undefined, true]);
  });
});
