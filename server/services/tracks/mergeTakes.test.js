import { describe, expect, it } from 'vitest';
import { mergeTakes, takesOf } from './mergeTakes.js';

const take = (id, audioFilename, extra = {}) => ({ id, audioFilename, createdAt: '2026-12-01T00:00:00.000Z', ...extra });
const again = (kept, moving) => mergeTakes(mergeTakes(kept, moving).renders, moving).renders;

describe('mergeTakes', () => {
  it('folds a second record of one file into one take and reports the new id', () => {
    const merged = mergeTakes([take('k', 'song.mp3')], [take('m', 'song.mp3', { rating: 'up' })]);
    expect(merged).toEqual({ renders: [take('k', 'song.mp3', { rating: 'up' })], renderIds: { m: 'k' } });
  });

  it('keeps both judgements when one file was rated differently on each track, once however often it repeats', () => {
    const kept = [take('same', 'song.mp3', { note: 'mine' })];
    const moving = [take('same', 'song.mp3', { note: 'theirs', createdAt: '2026-12-02T00:00:00.000Z' })];
    expect(mergeTakes(kept, moving).renderIds).toEqual({ same: 'same-2' });
    expect(again(kept, moving).map((r) => [r.id, r.note])).toEqual([['same', 'mine'], ['same-2', 'theirs']]);
  });

  it('keeps a clear made on the copied take when the merge is run again', () => {
    const moving = [take('m', 'b.mp3', { rating: 'up' })];
    const cleared = mergeTakes([], moving).renders.map((r) => ({ ...r, rating: null }));
    expect(mergeTakes(cleared, moving).renders).toEqual(cleared);
  });

  it('counts audio a track plays that no take records', () => {
    expect(takesOf({ audioFilename: 'loose.mp3', createdAt: '2026-12-01T00:00:00.000Z', renders: [take('a', 'a.mp3')] })
      .map((r) => r.audioFilename)).toEqual(['a.mp3', 'loose.mp3']);
  });
});
