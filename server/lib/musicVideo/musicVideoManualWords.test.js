import { describe, expect, it } from 'vitest';
import { isHandTimedLine, mergeManualWords } from './musicVideoManualWords.js';

const word = (w, startSec, endSec, conf) => ({ w, startSec, endSec, conf });

describe('musicVideoManualWords', () => {
  it('keeps a hand-set word and clamps its neighbours around it', () => {
    const kept = [word('a', 1, 1.5, 'matched'), word('b', 1.6, 2.4, 'manual'), word('c', 2.5, 3, 'matched')];
    const fresh = [word('a', 1.1, 2, 'matched'), word('b', 2, 2.6, 'matched'), word('c', 2.6, 3.2, 'matched')];
    const merged = mergeManualWords(kept, fresh);
    expect(merged[1]).toEqual(kept[1]);
    expect(merged[0].endSec).toBeLessThanOrEqual(1.6);
    expect(merged[2].startSec).toBeGreaterThanOrEqual(2.4);
    expect(merged.every((entry) => entry.endSec >= entry.startSec)).toBe(true);
  });
  it('returns the fresh words when the lengths differ', () => {
    const fresh = [word('a', 1, 2, 'matched')];
    expect(mergeManualWords([], fresh)).toBe(fresh);
  });
  it('recognises a line whose every word is hand-set', () => {
    expect(isHandTimedLine({ words: [word('a', 1, 2, 'manual')] })).toBe(true);
    expect(isHandTimedLine({ words: [word('a', 1, 2, 'manual'), word('b', 2, 3, 'matched')] })).toBe(false);
    expect(isHandTimedLine({ words: [] })).toBe(false);
  });
});
