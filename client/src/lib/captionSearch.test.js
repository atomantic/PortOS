import { describe, expect, it } from 'vitest';
import {
  buildCaptionIndex, CAPTION_MAX_RESULTS, CAPTION_PHRASE_MAX_GAP_SEC, CAPTION_QUERY_MAX_WORDS, captionMarkRange, captionWords, searchCaptions,
} from './captionSearch.js';

const cue = (start, end, text) => ({ start, end, text });
const find = (cues, query) => searchCaptions(buildCaptionIndex(cues), query);
const spans = (found) => found.results.map(({ startSec, endSec }) => [startSec, endSec]);

describe('captionWords', () => {
  it('ignores case, punctuation, apostrophes and Latin accents, and keeps other scripts', () => {
    expect(captionWords("  DON’T — stop…\tCafé, twenty-one!")).toEqual(['dont', 'stop', 'cafe', 'twenty', 'one']);
    expect(captionWords('Ünïcode naïve')).toEqual(['unicode', 'naive']);
    expect(captionWords('Привет, МИР. किताब है')).toEqual(['привет', 'мир', 'किताब', 'है']);
    // Not an accent: these are different letters.
    expect(captionWords('мой')).not.toEqual(captionWords('мои'));
    // Written without spaces: a character is a word, and a voiced kana stays apart from the plain one.
    expect(captionWords('がっこう。')).toEqual(['が', 'っ', 'こ', 'う']);
  });
});

describe('searchCaptions', () => {
  const interview = [cue(10, 12.5, 'Nothing is, but as sophisticated'), cue(12.6, 14.2, 'as these systems are.'), cue(30, 31, 'Another thought')];

  it('finds a phrase across a cue break with its exact combined time and text', () => {
    const found = find(interview, 'BUT as sophisticated, as these systems');
    expect(found.total).toBe(1);
    expect(found.results[0]).toMatchObject({ startSec: 10, endSec: 14.2, cues: interview.slice(0, 2), count: 1 });
    expect(find(interview, 'sophisticated systems').total).toBe(0);
    expect(find(interview, 'phistic').total).toBe(0);
    expect(find(interview, '  … ')).toEqual({ results: [], total: 0, reason: null });
  });

  it('does not join words across a pause longer than the gap cap', () => {
    const at = (gap) => find([cue(0, 1, 'but as sophisticated'), cue(1 + gap, 9, 'as these systems')], 'sophisticated as these').total;
    expect(at(CAPTION_PHRASE_MAX_GAP_SEC)).toBe(1);
    expect(at(CAPTION_PHRASE_MAX_GAP_SEC + 0.01)).toBe(0);
    // A cue without words does not bridge the pause.
    expect(find([cue(0, 1, 'one'), cue(2, 4, '♪'), cue(4.5, 5, 'two')], 'one two').total).toBe(0);
  });

  it('measures the pause from the latest end among overlapping cues and reports that end', () => {
    const cues = [cue(0, 8, 'long one'), cue(1, 2, 'short two'), cue(9, 10, 'three')];
    expect(spans(find(cues, 'one short two three'))).toEqual([[0, 10]]);
    expect(spans(find(cues, 'one short'))).toEqual([[0, 8]]);
  });

  it('gives one result per cue span for repeated and overlapping matches, in spoken order', () => {
    const found = find([cue(0, 1, 'no no no'), cue(1, 2, 'no'), cue(20, 21, 'no no')], 'no no');
    expect(found.results.map((result) => [result.key, result.count])).toEqual([['0-0', 2], ['0-1', 1], ['2-2', 1]]);
    expect(found.total).toBe(3);
  });

  it('bounds the results and the query, and searches a long source', () => {
    const many = Array.from({ length: 5000 }, (_, i) => cue(i, i + 1, 'the same words again'));
    const found = find(many, 'again the same');
    expect(found.total).toBe(4999);
    expect(found.results).toHaveLength(CAPTION_MAX_RESULTS);
    expect(find(many, 'the').results[0].count).toBe(1);
    expect(find(many, 'a '.repeat(CAPTION_QUERY_MAX_WORDS + 1)).reason).toBe('Search for 64 words or fewer. This has 65.');
  });
});

describe('captionMarkRange', () => {
  const match = { startSec: 10.01, endSec: 14.2 };

  it('holds the match on whole frames', () => {
    expect(captionMarkRange(match, { durationSec: 60, fps: 24 })).toEqual({ inSec: 10, outSec: 341 / 24, clipped: false });
    expect(captionMarkRange({ startSec: 2, endSec: 5 }, { durationSec: 60, fps: 24 })).toEqual({ inSec: 2, outSec: 5, clipped: false });
    expect(captionMarkRange(match, { durationSec: 60, fps: null })).toEqual({ inSec: 10.01, outSec: 14.2, clipped: false });
  });

  it('clips to the end of the source, or refuses outside it or without a known length', () => {
    expect(captionMarkRange(match, { durationSec: 12, fps: 24 })).toEqual({ inSec: 10, outSec: 12, clipped: true });
    expect(captionMarkRange(match, { durationSec: 9, fps: 24 }).reason).toMatch(/inside the source/);
    for (const durationSec of [null, undefined, 0, Infinity]) {
      expect(captionMarkRange(match, { durationSec, fps: 24 }).reason).toMatch(/not known/);
    }
  });
});
