// What counts as the same setting in each Film slot (#28580): fields that count on each other clash, and the rest is kept.
import { describe, expect, it } from 'vitest';
import { finishingState, mergeSlotEdit } from './draftSlotMerge.js';
import { selectTrackTake } from '../../../../server/lib/film/soundtrack/takes.js';

/** Both sides change a copy of `before`, as `mine` and `theirs` say. */
const merge = (slot, before, mine, theirs, bodyOf = (stored) => stored) => {
  const changed = (change, state) => { const next = structuredClone(state); change(next); return next; };
  return mergeSlotEdit(slot, before, changed(mine, bodyOf(before)), changed(theirs, before));
};
const keepsBoth = (slot, before, mine, theirs, bodyOf) => {
  const expected = structuredClone(before);
  mine(expected);
  theirs(expected);
  return expect(merge(slot, before, mine, theirs, bodyOf)).toMatchObject(expected);
};

describe('finishing', () => {
  const cameras = { setups: [{ id: 'cam-pov', name: 'POV' }, { id: 'cam-roof', name: 'Roof' }] };
  const before = { filmLook: null, cameras, shots: { pier: { transitionOut: 'vhs-glitch' }, cabin: { camera: { setupId: 'cam-pov' } } } };
  const both = (mine, theirs) => merge('finishing', before, mine, theirs, finishingState);
  const removeRoof = (slot) => { slot.cameras.setups.pop(); };
  const giveRoof = (slot) => { slot.shots.pier.camera = { setupId: 'cam-roof' }; };

  it('keeps a change of the film beside one of a shot, and a shot that only one side made or dropped', () => {
    keepsBoth('finishing', before, (slot) => { slot.frame = { aspect: '4:3', height: 1080 }; }, (slot) => { slot.shots.pier.mirror = true; }, finishingState);
    const merged = both((slot) => { delete slot.shots.cabin; }, (slot) => { slot.shots.quay = { mirror: true }; });
    expect(merged.shots).toEqual({ pier: before.shots.pier, quay: { mirror: true } });
  });

  it('does not keep a wipe beside a glitch on one cut, and does on two', () => {
    const wipe = (field) => (slot) => { slot.shots.pier[field] = { style: 'left' }; };
    const glitch = (slot) => { slot.shots.pier.transitionOut = 'vhs-tear'; };
    expect(both(glitch, wipe('wipeOut'))).toBeNull();
    expect(both(wipe('wipeOut'), glitch)).toBeNull();
    expect(both(glitch, wipe('wipeIn')).shots.pier).toEqual({ transitionOut: 'vhs-tear', wipeIn: { style: 'left' } });
  });

  it('leaves no shot with a camera setup that the other side removed', () => {
    expect(both(removeRoof, giveRoof)).toBeNull();
    expect(both(giveRoof, removeRoof)).toBeNull();
    keepsBoth('finishing', before, giveRoof, (slot) => { slot.cameras.setups.push({ id: 'cam-low', name: 'Low' }); }, finishingState);
  });

  it('gives the stored slot when it has the same change already, as after a lost answer', () => {
    const change = (slot) => { slot.shots.pier = { speedFps: 12, wipeOut: { style: 'left' } }; removeRoof(slot); };
    expect(both(change, change)).toMatchObject({ shots: { pier: { speedFps: 12, wipeOut: { style: 'left' } } }, cameras: { setups: [cameras.setups[0]] } });
  });
});

describe('soundtrack', () => {
  const score = { role: 'score', filename: 'sea.wav', label: 'Sea', offsetSec: 0, gain: 1, muted: false };
  const bell = { id: 'bell', role: 'effects', filename: 'bell.wav', label: 'Bell', offsetSec: 0.5, gain: 1, muted: false, anchorShotId: 'cabin', anchorAtSec: 4 };
  const before = { tracks: [score, bell], voices: { MARA: 'piper:alpha' } };
  const both = (mine, theirs) => merge('soundtrack', before, mine, theirs, ({ tracks }) => ({ tracks }));
  const moved = (slot) => { Object.assign(slot.tracks[1], { anchorShotId: 'pier', offsetSec: 4.5, anchorAtSec: 0 }); };
  const nudged = (slot) => { slot.tracks[1].offsetSec = 1.5; };
  const restamped = (slot) => { slot.tracks[1].anchorAtSec = 6; };
  const louder = (slot) => { slot.tracks[1].gain = 0.5; };
  const removed = (slot) => { slot.tracks.pop(); };
  const take = { filename: 'wind.wav', label: 'Wind' };
  const pick = (slot) => { slot.tracks[0] = selectTrackTake(slot.tracks[0], take); };

  it('treats the anchor and the offset of a cue as one setting', () => {
    expect(both(moved, nudged)).toBeNull();
    expect(both(nudged, moved)).toBeNull();
    expect(both(moved, louder).tracks[1]).toMatchObject({ anchorShotId: 'pier', offsetSec: 4.5, anchorAtSec: 0, gain: 0.5 });
  });

  it('does not count the second that any edit stamps on a cue as a change', () => {
    const stamped = (change) => (slot) => { restamped(slot); change(slot); };
    expect(both(stamped(() => {}), nudged).tracks[1]).toMatchObject({ offsetSec: 1.5, anchorAtSec: 4 });
    expect(both(moved, restamped).tracks[1]).toMatchObject({ anchorShotId: 'pier', offsetSec: 4.5, anchorAtSec: 0 });
    expect(both(removed, restamped).tracks).toEqual([score]);
    expect(both(stamped(() => {}), removed).tracks).toEqual([score]);
  });

  it('does not bring back or drop a cue that the other side changed', () => {
    expect(both(removed, louder)).toBeNull();
    expect(both(louder, removed)).toBeNull();
    // `endSec` was not set before, so no field of the removed cue has two values.
    expect(both((slot) => { slot.tracks[1].endSec = 2; }, removed)).toBeNull();
  });

  it('treats the audio of a track as one setting, apart from its level', () => {
    expect(both(pick, (slot) => { slot.tracks[0].takes = [{ filename: 'rain.wav', label: 'Rain' }]; })).toBeNull();
    expect(both(pick, (slot) => { slot.tracks[0].gain = 0.2; }).tracks[0]).toMatchObject({ ...take, gain: 0.2, takes: [{ filename: 'sea.wav', label: 'Sea' }] });
    expect(both((slot) => { slot.tracks[0].followShots = {}; }, (slot) => { Object.assign(slot.tracks[0], { anchorShotId: 'pier' }); })).toBeNull();
  });

  it('keeps a new cue of each side, but no master beside a score', () => {
    const add = (track) => (slot) => { slot.tracks.push({ ...bell, ...track }); };
    const merged = both(add({ id: 'gull' }), add({ id: 'horn' }));
    expect(merged.tracks.map(({ id, role }) => id ?? role)).toEqual(['score', 'bell', 'horn', 'gull']);
    const master = { role: 'master', filename: 'mix.wav', label: 'Mix', offsetSec: 0, gain: 1, muted: false };
    expect(mergeSlotEdit('soundtrack', undefined, { tracks: [master] }, { tracks: [score] })).toBeNull();
  });

  it('keeps the voices of both sides, and sends none when this page changed none', () => {
    const voices = (values) => (slot) => { slot.voices = { ...before.voices, ...values }; };
    expect(both(voices({ CAPTAIN: 'piper:beta' }), voices({ COOK: 'piper:beta' })).voices).toEqual({ MARA: 'piper:alpha', CAPTAIN: 'piper:beta', COOK: 'piper:beta' });
    expect(both(voices({ MARA: 'piper:beta' }), voices({ MARA: 'piper:gamma' }))).toBeNull();
    expect(both((slot) => { slot.voices = {}; }, louder).voices).toEqual({});
    expect(both(louder, voices({ COOK: 'piper:beta' }))).not.toHaveProperty('voices');
  });
});

describe('3D blocking', () => {
  const standing = (instanceId, x) => ({ instanceId, keys: [{ at: 0, position: [x, 0, 0], facingDegrees: 0 }] });
  const keys = [{ at: 0, position: [0, 2, 9], target: [0, 1, 0], focalLengthMm: 50 }];
  const before = {
    cast: [{ id: 'i-ana', name: 'Ana' }, { id: 'i-ben', name: 'Ben' }],
    shots: { pier: { set: { kind: 'builtin', id: 'floor' }, blocking: [standing('i-ana', 0)] }, gone: { blocking: [standing('i-ana', 3)] } },
  };
  const both = (mine, theirs) => merge('previz', before, mine, theirs);
  const removeBen = (slot) => { slot.cast.pop(); };
  const placeBen = (slot) => { slot.shots.pier.blocking.push(standing('i-ben', 1)); };
  const keyCamera = (slot) => { slot.shots.pier.camera = keys; };

  it('keeps a person of one side and a shot of the other, and the shots that left the script as they are stored', () => {
    const merged = both((slot) => { slot.cast.push({ id: 'i-eve', name: 'Eve' }); }, (slot) => { slot.shots.cabin = { blocking: [standing('i-ben', 2)] }; });
    expect(merged.cast.map(({ id }) => id)).toEqual(['i-ana', 'i-ben', 'i-eve']);
    expect(merged.shots).toEqual({ ...before.shots, cabin: { blocking: [standing('i-ben', 2)] } });
  });

  it('leaves nobody in a shot whom the other side removed', () => {
    expect(both(removeBen, placeBen)).toBeNull();
    expect(both(placeBen, removeBen)).toBeNull();
  });

  it('treats the set and what counts on it as one setting, and how the shot is framed as one', () => {
    const changeSet = (slot) => { slot.shots.pier.set = { kind: 'builtin', id: 'room' }; };
    expect(both(changeSet, placeBen)).toBeNull();
    expect(both(changeSet, keyCamera)).toBeNull();
    expect(both((slot) => { slot.shots.pier.holderId = 'i-ana'; }, keyCamera)).toBeNull();
    keepsBoth('previz', before, placeBen, keyCamera);
  });

  it('does not make a part of a shot whose blocking the other side removed', () => {
    const discard = (slot) => { delete slot.shots.pier; };
    expect(both(keyCamera, discard)).toBeNull();
    expect(both(discard, keyCamera)).toBeNull();
  });
});
