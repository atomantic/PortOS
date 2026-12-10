import { describe, it, expect } from 'vitest';
import { listCodeSongs, newestCodeTake } from './codeSongs.js';

const take = (id, createdAt, language, source = 'code', extra = {}) => ({
  id, createdAt, durationSec: 30, codeProvenance: { language, source, settings: { tempoBpm: 120 } }, ...extra,
});
const TRACKS = [
  { id: 'a', title: 'Night Drive', renders: [take('a1', '2026-01-01T00:00:00Z', 'synth'), take('a2', '2026-01-03T00:00:00Z', 'synth')] },
  { id: 'b', title: 'Rain Loop', renders: [{ id: 'b0', createdAt: '2026-01-09T00:00:00Z' }, take('b1', '2026-01-02T00:00:00Z', 'strudel')] },
  { id: 'c', title: 'Uploaded', renders: [{ id: 'c1', createdAt: '2026-01-05T00:00:00Z', source: 'upload' }] },
  { id: 'd', title: 'Blank', renders: [take('d1', '2026-01-06T00:00:00Z', 'synth', '   ')] },
];

describe('codeSongLibrary', () => {
  it('lists each track once as its newest code take, newest first, without source', () => {
    const rows = listCodeSongs(TRACKS);
    expect(rows.map((row) => [row.trackId, row.renderId])).toEqual([['a', 'a2'], ['b', 'b1']]);
    expect(rows[0]).toEqual({
      trackId: 'a', renderId: 'a2', title: 'Night Drive', language: 'synth', tempoBpm: 120, durationSec: 30, savedAt: '2026-01-03T00:00:00Z',
    });
    expect(JSON.stringify(rows)).not.toContain('"source"');
  });

  it('searches title and language by every word, and filters by language', () => {
    expect(listCodeSongs(TRACKS, { q: 'night' }).map((row) => row.trackId)).toEqual(['a']);
    expect(listCodeSongs(TRACKS, { q: 'RAIN strudel' }).map((row) => row.trackId)).toEqual(['b']);
    expect(listCodeSongs(TRACKS, { q: 'night strudel' })).toEqual([]);
    expect(listCodeSongs(TRACKS, { language: 'strudel' }).map((row) => row.trackId)).toEqual(['b']);
  });

  it('tolerates tracks with no takes or malformed input', () => {
    expect(listCodeSongs(null)).toEqual([]);
    expect(newestCodeTake({})).toBeNull();
    expect(newestCodeTake({ renders: [null, { codeProvenance: {} }] })).toBeNull();
  });
});
