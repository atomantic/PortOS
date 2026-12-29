import { describe, expect, it } from 'vitest';
import { songMomentNow, songRangeCut } from '../../lib/musicVideo/musicVideoSongRange.js';
import { removeRangeFromProject } from './rangeRemoval.js';

const analysis = { bpm: 120, durationSec: 20, beats: [0, 5, 10, 15], downbeats: [0, 10], sections: [{ label: 'Verse', startSec: 0, endSec: 20 }] };
const remove = (project, range) => removeRangeFromProject({ audioAnalysis: analysis, lyricCues: [], ...project }, songRangeCut(range, 20), { masterFilename: 'edited.flac' });
const shot = (sceneId, startSec, endSec, fields = {}) => ({ sceneId, startSec, endSec, videoHistoryId: `clip-${sceneId}`, ...fields });
const spans = ({ fields }) => fields.scenes.map(({ sceneId, startSec, endSec }) => [sceneId, startSec, endSec]);

describe('songRangeCut', () => {
  it('snaps an edge within 0.05 s of the song start or end to it', () => {
    expect(songRangeCut({ startSec: 0.04, endSec: 3 }, 20)).toMatchObject({ startSec: 0, endSec: 3, durationSec: 17, tail: false });
    expect(songRangeCut({ startSec: 15, endSec: 19.96 }, 20)).toMatchObject({ startSec: 15, endSec: 20, durationSec: 15, tail: true });
  });
});

describe('songMomentNow', () => {
  const removed = (startSec, endSec, fromSha256, toSha256) => ({ removed: { startSec, endSec, fromSha256, toSha256 } });
  const revisions = [removed(4, 6, 'a', 'b'), { input: {} }, removed(0, 1, 'b', 'c')];
  it('follows footage through each removed range, and drops footage a range was cut through', () => {
    expect(songMomentNow(revisions, { sha256: 'a', atSec: 8, spanSec: 2 })).toEqual({ sha256: 'c', atSec: 5 });
    expect(songMomentNow(revisions, { sha256: 'a', atSec: 1, spanSec: 3 })).toEqual({ sha256: 'c', atSec: 0 });
    expect(songMomentNow(revisions, { sha256: 'a', atSec: 3, spanSec: 2 })).toBeNull();
    expect(songMomentNow(revisions, { sha256: 'other', atSec: 3, spanSec: 2 })).toEqual({ sha256: 'other', atSec: 3 });
  });
});

describe('removeRangeFromProject', () => {
  it('shortens a shot around the range in one piece, and moves the moments inside it', () => {
    const result = remove({ scenes: [shot('a', 0, 12, { glitches: [{ atSec: 2 }, { atSec: 5 }, { atSec: 9 }] })] }, { startSec: 4, endSec: 6 });
    expect(spans(result)).toEqual([['a', 0, 10]]);
    expect(result.fields.scenes[0].glitches).toEqual([{ atSec: 2 }, { atSec: 7 }]);
    expect(result.fields.scenes[0].offsetFrames).toBeUndefined();
  });

  it('keeps whole-shot tuning when trimming away the start of the shot', () => {
    const signal = { style: 'signal-tune', atSec: 0, wholeShot: true, tuning: { speed: -1 } };
    const glitches = [signal, { ...signal, wholeShot: false }];
    const { fields } = remove({ scenes: [shot('a', 0, 8, { glitches })] }, { startSec: 0, endSec: 2 });
    expect(fields.scenes[0].glitches).toEqual([signal]);
  });

  it('advances the clip by its own speed, after a held first frame', () => {
    const { fields } = remove({ scenes: [shot('fast', 0, 8, { speedFps: 12 }), shot('held', 8, 16, { offsetFrames: -12 })] }, { startSec: 0, endSec: 1 });
    expect(fields.scenes[0].offsetFrames).toBe(36);
    const held = remove({ scenes: [shot('held', 8, 16, { offsetFrames: -12 })] }, { startSec: 7, endSec: 9 });
    expect(held.fields.scenes[0]).toMatchObject({ startSec: 7, endSec: 14, offsetFrames: 12 });
  });

  it('gives a sliver a trim left to the shot beside it', () => {
    const scenes = [shot('a', 0, 4), shot('b', 4, 6.2), shot('c', 6.2, 20)];
    expect(spans(remove({ scenes }, { startSec: 4, endSec: 6 }))).toEqual([['a', 0, 4.2], ['c', 4.2, 18]]);
    const first = remove({ scenes }, { startSec: 0.2, endSec: 4 });
    expect(spans(first)).toEqual([['b', 0, 2.4], ['c', 2.4, 16.2]]);
  });

  it('gives a returning shot the clip when the shot it returns to is removed', () => {
    const scenes = [shot('source', 0, 4), shot('b', 4, 8), { ...shot('return', 8, 12), videoHistoryId: null, sourceTake: { sceneId: 'source', offsetSec: 1 } }];
    const back = remove({ scenes }, { startSec: 0, endSec: 4 }).fields.scenes.at(-1);
    expect(back).toMatchObject({ sceneId: 'return', startSec: 4, endSec: 8, videoHistoryId: 'clip-source', offsetFrames: 24 });
    expect(back).not.toHaveProperty('sourceTake');
  });

  it('keeps the words of a line sung outside the range, with their text and anchors', () => {
    const word = (w, startSec) => ({ w, startSec, endSec: startSec + 1 });
    const { fields, changes } = remove({ lyricCues: [{ id: 'l', text: 'one two three four', startSec: 2, endSec: 6, words: [word('one', 2), word('two', 3), word('three', 4), word('four', 5)] }],
      scenes: [shot('a', 0, 5, { lyricAnchor: { cueId: 'l', wordIndex: 1 } }), shot('b', 5, 12, { lyricAnchor: { cueId: 'l', wordIndex: 3 } })] }, { startSec: 3, endSec: 5 });
    expect(fields.lyricCues[0]).toMatchObject({ text: 'one four', startSec: 2, endSec: 4 });
    expect(fields.lyricCues[0].words.map(({ startSec }) => startSec)).toEqual([2, 3]);
    expect(fields.scenes[0]).not.toHaveProperty('lyricAnchor');
    expect(fields.scenes[1].lyricAnchor).toEqual({ cueId: 'l', wordIndex: 1 });
    expect(changes.lines).toEqual({ removed: 0, trimmed: 1 });
  });

  it('moves text cues, the poster and the title card, and keeps the poster inside a trimmed song', () => {
    const project = { scenes: [], phrases: [{ text: 'p', startSec: 10, endSec: 12 }], titleCard: { startSec: 0, endSec: 3, outroStartSec: 17, outroEndSec: 20 },
      composition: { mode: 'composed', posterSec: 19, textCues: [{ id: 'gone', startSec: 4.5, endSec: 5 }, { id: 'later', startSec: 10, endSec: 12 }] } };
    const middle = remove(project, { startSec: 4, endSec: 6 }).fields;
    expect(middle.composition).toMatchObject({ posterSec: 17, textCues: [{ id: 'later', startSec: 8, endSec: 10 }] });
    expect(middle.titleCard).toEqual({ startSec: 0, endSec: 3, outroStartSec: 15, outroEndSec: 18 });
    expect(middle.phrases[0]).toMatchObject({ startSec: 8, endSec: 10 });
    const tail = remove(project, { startSec: 15, endSec: 20 }).fields;
    expect(tail.composition.posterSec).toBeCloseTo(14.95);
    expect(tail.titleCard).toMatchObject({ outroStartSec: 12, outroEndSec: 15 });
  });
});
