import { describe, it, expect } from 'vitest';
import { applyLyricAlignment } from './pipeline.js';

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
    expect(at(1.65).words).toEqual([w('I', 1.65, 1.675, 'interpolated'), w('love', 1.675, 1.7, 'interpolated'), ...heard[0].slice(2)]);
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
