import { describe, expect, it } from 'vitest';
import { filmScenes, filmTimeline } from './filmTimeline.js';

const intro = (sceneId, order, durationSec) => ({ sceneId, order, preMusic: { durationSec } });
const song = { sceneId: 'verse', startSec: 0, endSec: 3.1 };

describe('the film clock', () => {
  it('places the opening in board order, ignores stale timing and keeps untimed scenes off the clock', () => {
    const free = { sceneId: 'free' };
    const first = Object.freeze({ ...intro('first', 1, 8), startSec: 7, endSec: 8 });
    const project = { scenes: [song, free, intro('last', 4, 4.5), first, intro('two', 2, 3), intro('three', 3, 3.5)],
      audioAnalysis: { durationSec: 20 } };
    const { shots, off, songStartSec, durationSec, songCue } = filmTimeline(project);
    expect(shots.map((s) => [s.number, s.startSec, s.endSec])).toEqual([
      [1, 0, 8], [2, 8, 11], [3, 11, 14.5], [4, 14.5, 19], [5, 19, 22.1],
    ]);
    expect(shots[0].scene).toBe(first);
    expect(off).toEqual([free]);
    expect(songStartSec).toBe(19);
    expect(songCue.anchorShotId).toBe('verse');
    expect(durationSec).toBe(39);
    expect(filmScenes(project)[0]).toEqual({ sceneId: 'first', order: 1, startSec: 0, endSec: 8 });
    expect(song.startSec).toBe(0);
  });

  it('preserves the cue identity across splits and follows a retimed opening', () => {
    for (const [opening, start] of [[[intro('a', 1, 2)], 2], [[intro('a', 1, 1), intro('b', 2, 1)], 2], [[intro('a', 1, 5)], 5]]) {
      const { songCue } = filmTimeline({ scenes: [...opening, song] });
      expect(songCue).toMatchObject({ anchorShotId: 'verse', startSec: start, anchorMissing: false });
    }
  });

  it('preserves empty, song-only, opening-only and gapped cuts', () => {
    expect(filmTimeline()).toMatchObject({ shots: [], durationSec: 0, songStartSec: 0 });
    expect(filmScenes({ scenes: [song] })).toEqual([song]);
    const cold = intro('first', 1, 4);
    expect(filmTimeline({ scenes: [cold] })).toMatchObject({ durationSec: 4, songStartSec: 4 });
    expect(filmTimeline({ scenes: [cold, { ...song, startSec: 2 }] })).toMatchObject({
      durationSec: 7.1, songCue: { anchorShotId: null, startSec: 4 },
    });
  });
});
