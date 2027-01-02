import { describe, expect, it } from 'vitest';
import { filmLookPreset } from './filmLook.js';
import { currentFilmCut, filmCutChanges, filmFinishingFingerprint } from './filmCutStatus.js';

const looks = { revision: 'f1', filmLook: { ...filmLookPreset('none'), grain: 0.3 }, frame: { aspect: '4:3', height: 1080 }, shots: { a: { mirror: true, speedFps: 12 }, b: { transitionIn: 'fade' } } };
// Every setting a shot can have (`cleanShotFinishing`), without its camera setup.
const SHOT_SETTINGS = {
  filmLook: { grain: 0.5 }, textEffect: { text: 'Later' }, transitionIn: 'dissolve', transitionOut: 'dissolve', transitionInPlacement: 'cut', transitionOutPlacement: 'cut',
  wipeIn: { style: 'iris' }, wipeOut: { style: 'iris' }, cutEffect: 'flash', screenTravel: 'left', prompt: 'A door', motionMode: 'fixed', motionPrompt: 'Slow push',
  frameReferences: ['r.png'], clipReferences: ['c.png'], endFrame: 'end.png', endFramePrompt: 'Door open', startFrameLayout: 'layout', clipVolume: 0.4, clipStartSec: 1,
  speedFps: -12, reverse: true, holdLastFrame: true, mirror: false, framing: { fit: 'crop', x: 10, y: 50 }, glitches: [{ style: 'gate-jump', atSec: 1 }], keptStart: 'kept',
};
const revisionWith = (finishing) => ({ contentHash: 'h1', soundtrack: null, finishing });
const cutOf = (finishing, extra = {}) => ({
  contentHash: 'h1', soundtrackRevision: null, finishingRevision: finishing?.revision ?? null, finishingFingerprint: filmFinishingFingerprint(finishing),
  canvas: { width: 1440, height: 1080 }, ...extra,
});
const saved = (change = {}) => ({ ...structuredClone(looks), revision: 'f2', ...change });
const changesAfter = (change, cut = cutOf(looks)) => filmCutChanges(cut, revisionWith(saved(change)));

describe('filmCutChanges: finishing (#28730)', () => {
  it('calls a cut current again once the setting is put back, whatever order the fields are saved in', () => {
    expect(changesAfter({ shots: { ...looks.shots, a: { mirror: true } } })).toEqual(['finishing settings']);
    expect(changesAfter({ shots: { b: { transitionIn: 'fade' }, a: { speedFps: 12, mirror: true } } })).toEqual([]);
  });

  it('treats settings that were all taken back as a film that never had any', () => {
    const cut = cutOf(null, { canvas: { width: 1920, height: 1080 } });
    expect(filmCutChanges(cut, revisionWith({ revision: 'f2', filmLook: null, frame: { aspect: '16:9', height: 1080 }, shots: {} }))).toEqual([]);
    expect(filmCutChanges(cut, revisionWith({ revision: 'f2', filmLook: null, shots: { a: { mirror: true } } }))).toEqual(['finishing settings']);
  });

  it('never dates a cut for a camera setup', () => {
    const cameras = [{ id: 'cam-1', name: 'Wide' }];
    const assigned = { ...looks.shots, b: { ...looks.shots.b, camera: 'cam-1' }, c: { camera: 'cam-1' } };
    expect(changesAfter({ cameras, shots: assigned })).toEqual([]);
    const cut = cutOf({ ...looks, cameras, shots: assigned });
    expect(changesAfter({ cameras: [{ id: 'cam-1', name: 'Close' }], shots: assigned }, cut)).toEqual([]);
    expect(changesAfter({}, cut)).toEqual([]);
  });

  it.each(Object.entries(SHOT_SETTINGS))('dates a cut for a shot\'s %s', (field, value) => {
    expect(changesAfter({ shots: { ...looks.shots, a: { ...looks.shots.a, [field]: value } } })).toEqual(['finishing settings']);
    expect(changesAfter({ shots: { ...looks.shots, c: { [field]: value } } })).toEqual(['finishing settings']);
  });

  it('dates a cut for the look and frame of the film, and for a setting it does not know', () => {
    expect(changesAfter({ filmLook: { ...looks.filmLook, grain: 0.4 } })).toEqual(['finishing settings']);
    expect(changesAfter({ filmLook: null })).toEqual(['finishing settings']);
    expect(changesAfter({ frame: { ...looks.frame, fit: 'crop' } })).toEqual(['finishing settings']);
    expect(changesAfter({ frame: { aspect: '16:9', height: 1080 } })).toEqual(['finishing settings', 'frame size']);
    expect(changesAfter({ laterSetting: true })).toEqual(['finishing settings']);
  });

  it('keeps the status of a cut from before fingerprints: the id of the save decides', () => {
    const legacy = cutOf(looks, { finishingFingerprint: undefined });
    expect(filmCutChanges(legacy, revisionWith(looks))).toEqual([]);
    expect(changesAfter({}, legacy)).toEqual(['finishing settings']);
  });

  it('says nothing about finishing for a cut that recorded none, except that a crop cannot be verified', () => {
    const unrecorded = { contentHash: 'h1', canvas: { width: 1440, height: 1080 } };
    expect(changesAfter({}, unrecorded)).toEqual([]);
    expect(changesAfter({ frame: { ...looks.frame, fit: 'crop' } }, unrecorded)).toEqual(['unverified crop']);
  });

  it('finds the current cut of a film whose change was taken back', () => {
    const cut = cutOf(looks, { managed: true });
    expect(currentFilmCut([cut], revisionWith(saved()))).toBe(cut);
    expect(currentFilmCut([cut], revisionWith(saved({ filmLook: null })))).toBeNull();
  });
});
