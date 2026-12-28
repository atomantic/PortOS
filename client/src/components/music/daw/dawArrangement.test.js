// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DAW_MAX_SECONDS, DAW_SAMPLE_RATE } from '../../../../../server/lib/daw/dawLimits.js';
import { dawSessionSchema } from '../../../../../server/lib/daw/dawValidation.js';
import {
  applyManualStripEdit, arrangementSeconds, audibleLaneIds, barSeconds, clipEnvelope,
  deleteAutomationPoint, duplicateClip, duplicateTimeRange, emptyHistory, evaluateAutomationCurve, HISTORY_LIMIT,
  mapLane, moveAutomationPoint, moveClip, pushHistory, redoHistory, removeDawReturn, rewriteHistory, sessionPatch,
  setAutomationEnabled, setClipRate, snapSeconds, splitClip, synthTrackSilentNames, toggleAutomationPointShape,
  toggleClipLoop, trimClipEnd, trimClipStart, undoHistory, updateSynthTrackMix, upsertAutomationPoint,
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

describe('duplicateTimeRange', () => {
  it('copies trimmed, rate-adjusted material and gaps across lanes in one undo step', () => {
    const original = session({ lanes: [
      lane('vocals', { clips: [clip({ startSec: 0, durationSec: 2, playbackRate: 2 })] }),
      lane('keys', { clips: [clip({ startSec: 3, durationSec: 1, outSec: 2 })] }),
      lane('bass', { clips: [clip({ startSec: 4 })] }),
    ] });
    const result = duplicateTimeRange(original, { laneIds: ['vocals', 'keys'], startSec: 1, endSec: 4 }, ids('v-copy', 'k-copy'));
    expect(result.range).toEqual({ laneIds: ['vocals', 'keys'], startSec: 4, endSec: 7 });
    expect(result.session.lanes[0].clips.at(-1)).toMatchObject({ id: 'v-copy', startSec: 4, durationSec: 1, inSec: 3, outSec: 5 });
    expect(result.session.lanes[1].clips.at(-1)).toMatchObject({ id: 'k-copy', startSec: 6, durationSec: 1 });
    expect(result.session.lanes[2]).toBe(original.lanes[2]);
    expect(undoHistory(pushHistory(emptyHistory(original), result.session)).present).toBe(original);
  });

  it('refuses all lanes when a destination clip crosses the range edge', () => {
    const original = session({ lanes: [lane('a', { clips: [clip({ durationSec: 1 })] }), lane('b', { clips: [clip()] })] });
    const idFor = ids('first');
    const result = duplicateTimeRange(original, { laneIds: ['a', 'b'], startSec: 1, endSec: 4 }, idFor);
    expect(result).toEqual({ error: 'The destination range already contains clips on a selected lane.' });
    expect(idFor()).toBe('first');
  });

  it('keeps the source phase when a selection starts inside a looping clip', () => {
    const original = session({ lanes: [lane('drums', { clips: [
      clip({ startSec: 0, durationSec: 5, inSec: 0, outSec: 2, loop: true, fadeInSec: 0, fadeOutSec: 0 }),
    ] })] });
    const result = duplicateTimeRange(original, { laneIds: ['drums'], startSec: 1, endSec: 6 }, ids('pickup', 'repeats'));
    expect(result.session.lanes[0].clips.slice(1)).toMatchObject([
      { id: 'pickup', startSec: 6, durationSec: 1, inSec: 1, outSec: 2, loop: false },
      { id: 'repeats', startSec: 7, durationSec: 3, inSec: 0, outSec: 2, loop: true },
    ]);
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

  it.each([0.25, 0.5])('keeps a full source sample when trimming at %sx and refuses clipped split points', (playbackRate) => {
    const sample = 1 / DAW_SAMPLE_RATE;
    const slowed = clip({ playbackRate, outSec: 2, durationSec: 1 / playbackRate });
    const end = slowed.startSec + slowed.durationSec;
    const sessionWith = (...clips) => session({ lanes: [lane('a', { clips })] });

    expect(dawSessionSchema.parse(sessionWith(trimClipStart(slowed, end))).lanes[0].clips[0].durationSec).toBeCloseTo(sample);
    expect(splitClip(slowed, slowed.startSec + sample)).toBeNull();
    expect(splitClip(slowed, end - sample)).toBeNull();
    const parts = splitClip(slowed, slowed.startSec + slowed.durationSec / 2, ids('clip-b'));
    expect(dawSessionSchema.parse(sessionWith(...parts)).lanes[0].clips).toHaveLength(2);
  });

  it('keeps fast one-sample clips and their fades within saveable bounds', () => {
    const sample = 1 / DAW_SAMPLE_RATE;
    const single = clip({ inSec: 0, outSec: sample, durationSec: sample, fadeInSec: sample, fadeOutSec: sample });
    const edits = [setClipRate(single, 4), toggleClipLoop({ ...single, playbackRate: 4, loop: true }), trimClipEnd({ ...single, playbackRate: 4 }, single.startSec)];
    for (const edited of edits) {
      const saved = dawSessionSchema.parse(session({ lanes: [lane('a', { clips: [edited] })] }));
      expect(saved.lanes[0].clips[0].durationSec).toBe(sample);
    }
  });

  it('fits moves, trims and rate changes to the timeline cap and refuses splits and copies that overrun it', () => {
    const startSec = DAW_MAX_SECONDS - 2 + 0.1 / DAW_SAMPLE_RATE;
    const edge = clip({ startSec, durationSec: DAW_MAX_SECONDS - startSec, outSec: 2 });
    const edits = [
      moveClip(edge, DAW_MAX_SECONDS + 1),
      trimClipStart(edge, DAW_MAX_SECONDS),
      trimClipEnd(edge, DAW_MAX_SECONDS + 1, DAW_MAX_SECONDS + 1),
      trimClipEnd({ ...edge, loop: true }, DAW_MAX_SECONDS + 1),
      setClipRate(edge, 0.25),
    ];
    for (const edited of edits) {
      expect(dawSessionSchema.parse(session({ lanes: [lane('a', { clips: [edited] })] })).lanes[0].clips).toHaveLength(1);
      expect(edited.startSec + edited.durationSec).toBeLessThanOrEqual(DAW_MAX_SECONDS);
    }
    expect(splitClip(edge, startSec + 1 + 0.45 / DAW_SAMPLE_RATE)).toBeNull();
    expect(duplicateClip(edge)).toBeNull();
  });

  it('ramps the clip gain through its fades from any start point', () => {
    expect(clipEnvelope(clip({ gainDb: 0 }))).toEqual([[0, 0], [0.5, 1], [3, 1], [4, 0]]);
    const resumed = clipEnvelope(clip(), 3.5);
    expect(resumed[0]).toEqual([0, 0.5]);
    expect(resumed.at(-1)).toEqual([0.5, 0]);
  });
});

describe('mix rules', () => {
  it('requires a current track in an active Synth lane to solo the arrangement', () => {
    const synth = lane('synth', { kind: 'synth', synthSource: 'score', synthMix: { solo: ['kick'] } });
    const audio = lane('audio');
    const names = (id) => id === 'synth' ? ['kick', 'bass'] : [];
    const mix = session({ lanes: [synth, audio] });
    expect([...audibleLaneIds(mix, names)]).toEqual(['synth']);
    expect([...audibleLaneIds(mix, () => ['bass'])]).toEqual(['synth', 'audio']);
    expect([...audibleLaneIds(mix)]).toEqual(['synth', 'audio']);
    expect([...audibleLaneIds({ ...mix, importedCodeInert: true }, names)]).toEqual(['synth', 'audio']);
    for (const inactive of [{ ...synth, synthSource: ' ' }, { ...synth, kind: 'audio' }]) {
      expect([...audibleLaneIds({ ...mix, lanes: [inactive, audio] }, names)]).toEqual(['synth', 'audio']);
    }
  });

  it('ignores orphaned solos and prunes obsolete overrides when a track mix changes', () => {
    const synth = lane('synth', { kind: 'synth', synthMix: {
      intensity: 0.5, solo: ['missing'], muted: ['missing', 'kick'], levels: { missing: 0.2, bass: 0.6 },
    } });
    expect(synthTrackSilentNames(synth, ['kick', 'bass'])).toEqual(['kick']);
    const updated = updateSynthTrackMix(session({ lanes: [synth] }), 'synth', { solo: ['missing', 'bass'] }, ['kick', 'bass']);
    expect(updated.lanes[0].synthMix).toEqual({ intensity: 0.5, solo: ['bass'], muted: ['kick'], levels: { bass: 0.6 } });
  });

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

  it('removes every incoming send with the return in one undo step', () => {
    const legacy = session();
    const before = {
      ...legacy,
      lanes: [{ id: 'a', sends: { room: 1, echo: 0.5 } }],
      groups: [{ id: 'g', sends: { room: 0.4 } }],
      returns: [{ id: 'room' }, { id: 'echo', sends: { room: 0.8 } }],
    };
    const after = removeDawReturn(before, 'room');
    expect(after.lanes[0].sends).toEqual({ echo: 0.5 });
    expect(after.groups[0].sends).toEqual({});
    expect(after.returns).toEqual([{ id: 'echo', sends: {} }]);
    expect(undoHistory(pushHistory(emptyHistory(before), after)).present).toBe(before);
    expect(sessionPatch(undoHistory(pushHistory(emptyHistory(legacy), before)).present).returns).toEqual([]);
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

describe('automation curves and manual-override undo semantics', () => {
  it('evaluates linear and hold segments and extends endpoints to boundaries', () => {
    const curve = {
      enabled: true,
      points: [
        { atSec: 2, value: -12, shape: 'linear' },
        { atSec: 4, value: 0, shape: 'hold' },
        { atSec: 6, value: -6, shape: 'linear' },
      ],
    };
    expect(evaluateAutomationCurve(curve, 0, 3)).toBe(-12);
    expect(evaluateAutomationCurve(curve, 3, 3)).toBe(-6);
    expect(evaluateAutomationCurve(curve, 5, 3)).toBe(0);
    expect(evaluateAutomationCurve(curve, 6, 3)).toBe(-6);
    expect(evaluateAutomationCurve(curve, 10, 3)).toBe(-6);
    expect(evaluateAutomationCurve({ ...curve, enabled: false }, 3, 3)).toBe(3);
  });

  it('inserts, moves within neighbor bounds, toggles shape, and deletes breakpoints', () => {
    let curve = upsertAutomationPoint(null, { atSec: 2, value: -6, shape: 'linear' }, 'gainDb', 'lane');
    curve = upsertAutomationPoint(curve, { atSec: 0, value: -12, shape: 'linear' }, 'gainDb', 'lane');
    curve = upsertAutomationPoint(curve, { atSec: 4, value: 0, shape: 'linear' }, 'gainDb', 'lane');
    expect(curve.points.map((p) => p.atSec)).toEqual([0, 2, 4]);

    // Moving point 1 past point 2 clamps strictly before point 2.
    const moved = moveAutomationPoint(curve, 1, { atSec: 5, value: 20 }, 'gainDb', 'lane');
    expect(moved.points[1].atSec).toBeLessThan(4);
    expect(moved.points[1].value).toBe(12);

    const held = toggleAutomationPointShape(moved, 1, 'gainDb');
    expect(held.points[1].shape).toBe('hold');

    const muteCurve = upsertAutomationPoint(null, { atSec: 1, value: 0.8, shape: 'linear' }, 'muted', 'lane');
    expect(muteCurve.points[0]).toEqual({ atSec: 1, value: 1, shape: 'hold' });
    expect(toggleAutomationPointShape(muteCurve, 0, 'muted').points[0].shape).toBe('hold');
    expect(deleteAutomationPoint(muteCurve, 0)).toBeNull();
  });

  it('disables enabled automation on manual strip edit in one undo step and restores both on undo', () => {
    const initial = session({
      lanes: [lane('vox', {
        gainDb: 0,
        automation: {
          gainDb: { enabled: true, points: [{ atSec: 0, value: -12, shape: 'linear' }, { atSec: 2, value: 0, shape: 'linear' }] },
        },
      })],
    });
    let history = emptyHistory(initial);
    const overridden = mapLane(history.present, 'vox', (item) => applyManualStripEdit(item, { gainDb: -4 }));
    history = pushHistory(history, overridden);

    expect(history.present.lanes[0].gainDb).toBe(-4);
    expect(history.present.lanes[0].automation.gainDb.enabled).toBe(false);
    expect(history.present.lanes[0].automation.gainDb.points).toHaveLength(2);

    const undone = undoHistory(history);
    expect(undone.present.lanes[0].gainDb).toBe(0);
    expect(undone.present.lanes[0].automation.gainDb.enabled).toBe(true);

    const reenabled = mapLane(overridden, 'vox', (item) => setAutomationEnabled(item, 'gainDb', true));
    expect(reenabled.lanes[0].automation.gainDb.enabled).toBe(true);
  });

  it('keeps lanes with active unmuting automation audible in audibleLaneIds', () => {
    const lanes = [
      lane('a', { muted: true, automation: { muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }] } } }),
      lane('b', { muted: false, automation: { muted: { enabled: true, points: [{ atSec: 0, value: 1, shape: 'hold' }] } } }),
    ];
    expect([...audibleLaneIds({ lanes, groups: [] })]).toEqual(['a']);
  });
});
