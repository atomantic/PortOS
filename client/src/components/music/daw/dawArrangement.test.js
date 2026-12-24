// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  arrangementSeconds, audibleLaneIds, barSeconds, clipEnvelope, duplicateClip, emptyHistory, HISTORY_LIMIT, pushHistory,
  redoHistory, rewriteHistory, sessionPatch, setClipRate, snapSeconds, splitClip, toggleClipLoop, trimClipEnd, trimClipStart, undoHistory,
} from './dawArrangement.js';

const clip = (fields = {}) => ({
  id: 'clip-a', label: 'Vocal', audioFilename: 'vocal.wav', startSec: 2, durationSec: 4, inSec: 1, outSec: 5,
  fadeInSec: 0.5, fadeOutSec: 1, gainDb: 0, playbackRate: 1, loop: false, ...fields,
});
const strip = (id, fields = {}) => ({ id, name: id, pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, ...fields });
const lane = (id, fields = {}) => ({ ...strip(id), kind: 'audio', gainDb: 0, duckAmount: 0, clips: [], ...fields });
const session = (fields = {}) => ({
  title: 'Test', bpm: 120, timeSignature: [4, 4], key: null, bars: 4, sampleRate: 48000, loopRange: null,
  sections: [], master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  groups: [], lanes: [], ingredients: [], ...fields,
});
const ids = (...values) => {
  let next = 0;
  return () => values[next++];
};

describe('tempo grid', () => {
  it('measures bars and snaps to bars, beats and sixteenths', () => {
    const s = session({ bpm: 120, timeSignature: [3, 4] });
    expect(barSeconds(s)).toBe(1.5);
    expect(snapSeconds(2.2, s, 'bar')).toBe(1.5);
    expect(snapSeconds(2.2, s, 'beat')).toBe(2);
    expect(snapSeconds(2.2, s, 'sixteenth')).toBe(2.25);
    expect(snapSeconds(-1, s, 'off')).toBe(0);
  });

  it('runs to the later of the session bars and its last clip or synth render', () => {
    const s = session({ bars: 2, lanes: [lane('a', { clips: [clip({ startSec: 10, durationSec: 3 })] }), lane('b', { kind: 'synth' })] });
    expect(arrangementSeconds(s)).toBe(13);
    expect(arrangementSeconds(s, { b: 20 })).toBe(20);
  });
});

describe('clip edits', () => {
  it('splits a clip into two that play the same source back to back, and duplicates after itself', () => {
    const [left, right] = splitClip(clip(), 3.5, ids('clip-b'));
    expect(left).toMatchObject({ startSec: 2, durationSec: 1.5, inSec: 1, outSec: 2.5, fadeInSec: 0.5, fadeOutSec: 0 });
    expect(right).toMatchObject({ id: 'clip-b', startSec: 3.5, durationSec: 2.5, inSec: 2.5, outSec: 5, fadeInSec: 0, fadeOutSec: 1 });
    expect(duplicateClip(right, ids('clip-c'))).toMatchObject({ id: 'clip-c', startSec: 6, inSec: 2.5, outSec: 5 });
  });

  it('refuses a split outside the clip, past its source, or through a loop', () => {
    expect(splitClip(clip(), 1)).toBeNull();
    expect(splitClip(clip({ durationSec: 10 }), 8)).toBeNull();
    expect(splitClip(clip({ loop: true }), 3)).toBeNull();
  });

  it('trims the left edge with the source and cannot reach before the source start', () => {
    expect(trimClipStart(clip(), 3)).toMatchObject({ startSec: 3, durationSec: 3, inSec: 2 });
    expect(trimClipStart(clip(), 0)).toMatchObject({ startSec: 1, durationSec: 5, inSec: 0 });
  });

  it('trims the right edge without outrunning the decoded source unless looped', () => {
    expect(trimClipEnd(clip(), 4)).toMatchObject({ durationSec: 2, outSec: 3, fadeOutSec: 1 });
    expect(trimClipEnd(clip(), 20, 7)).toMatchObject({ durationSec: 6, outSec: 7 });
    expect(trimClipEnd(clip({ loop: true }), 20, 7)).toMatchObject({ durationSec: 18, outSec: 5 });
  });

  it('follows a rate change with the clip length and ends a loop at its source', () => {
    expect(setClipRate(clip(), 2)).toMatchObject({ playbackRate: 2, durationSec: 2 });
    expect(toggleClipLoop(clip({ loop: true, durationSec: 12 }))).toMatchObject({ loop: false, durationSec: 4 });
  });

  it('ramps the clip gain through its fades from any start point', () => {
    expect(clipEnvelope(clip({ gainDb: 0 }))).toEqual([[0, 0], [0.5, 1], [3, 1], [4, 0]]);
    const resumed = clipEnvelope(clip(), 3.5);
    expect(resumed[0]).toEqual([0, 0.5]);
    expect(resumed.at(-1)).toEqual([0.5, 0]);
  });
});

describe('mix rules', () => {
  it('silences muted lanes and members of muted buses, and solo wins across lanes and groups', () => {
    const groups = [strip('drums', { gainDb: 0, solo: true })];
    const lanes = [lane('kick', { groupId: 'drums' }), lane('vox'), lane('pad', { muted: true })];
    expect([...audibleLaneIds({ lanes, groups })]).toEqual(['kick']);
    expect([...audibleLaneIds({ lanes, groups: [strip('drums', { gainDb: 0, muted: true })] })]).toEqual(['vox']);
  });
});

describe('history and saving', () => {
  it('undoes and redoes edits and caps its depth', () => {
    let history = emptyHistory('a');
    history = pushHistory(history, 'b');
    history = pushHistory(history, 'c');
    history = undoHistory(history);
    expect(history.present).toBe('b');
    expect(redoHistory(history).present).toBe('c');
    expect(pushHistory(history, 'd').future).toEqual([]);
    for (let i = 0; i < HISTORY_LIMIT + 10; i += 1) history = pushHistory(history, i);
    expect(history.past).toHaveLength(HISTORY_LIMIT);
  });

  it('sends only the fields a client may edit', () => {
    const patch = sessionPatch({ ...session(), id: 'daw-x', createdAt: 'then', updatedAt: 'now', deleted: false, sampleRate: 48000 });
    for (const key of ['id', 'createdAt', 'updatedAt', 'deleted', 'sampleRate']) expect(patch).not.toHaveProperty(key);
    expect(patch).toHaveProperty('lanes');
  });
});

describe('rewriteHistory', () => {
  it('changes every undo step so undo cannot bring the old value back', () => {
    const renamed = rewriteHistory({ past: ['old'], present: 'old', future: ['other'] }, (step) => (step === 'old' ? 'new' : step));
    expect(renamed).toEqual({ past: ['new'], present: 'new', future: ['other'] });
    expect(undoHistory(renamed).present).toBe('new');
  });
});
