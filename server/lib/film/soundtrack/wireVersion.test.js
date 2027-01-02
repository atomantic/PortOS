import { describe, it, expect } from 'vitest';
import { filmLookPreset } from '../filmLook.js';
import { shotFinishingSchema } from '../shotEffectsValidation.js';
import { STORY_CANON_SCHEMA_VERSIONS } from '../../schemaVersions/storyCanon.js';
import { finishingWireVersion, soundtrackWireVersion } from './wireVersion.js';

// The wire version a shot needs when only this field is set. clipVolume counts only above 1.
// A new strict finishing field must be listed here and, when an older peer would drop it, get a line in wireVersion.js and a writersRoomWorks bump.
const FINISHING_FIELD_VERSIONS = [
  ['filmLook', 1],
  ['transitionIn', 1],
  ['transitionOut', 1],
  ['transitionInPlacement', 19],
  ['transitionOutPlacement', 19],
  ['wipeIn', 1],
  ['wipeOut', 1],
  ['glitches', 1],
  ['cutEffect', 1],
  ['screenTravel', 1],
  ['textEffect', 9],
  ['prompt', 1],
  ['motionMode', 1],
  ['motionPrompt', 1],
  ['frameReferences', 16],
  ['clipReferences', 16],
  ['endFrame', 16],
  ['endFramePrompt', 16],
  ['startFrameLayout', 17],
  ['clipVolume', 8],
  ['clipStartSec', 1],
  ['speedFps', 1],
  ['reverse', 1],
  ['holdLastFrame', 1],
  ['mirror', 1],
  ['framing', 13],
  ['camera', 1],
  ['keptStart', 15],
];

const needs = (track) => soundtrackWireVersion({ tracks: [{ role: 'score', filename: 'a.wav' }, track] });

describe('soundtrackWireVersion', () => {
  it('requires v21 for a Dialogue line spoken again, on the track or on a take', () => {
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(21);
    const lines = [{ shotId: 'a' }, { shotId: 'a', take: 1 }];
    expect(needs({ role: 'dialogue', lines })).toBe(21);
    expect(needs({ role: 'dialogue', takes: [{ lines }] })).toBe(21);
  });

  it('reads the version from what the tracks hold', () => {
    expect(soundtrackWireVersion({ tracks: [] })).toBe(1);
    for (const tracks of ['x', [null]]) expect(soundtrackWireVersion({ tracks })).toBe(1);
    expect(needs({ role: 'dialogue', source: 'abc', lines: [] })).toBe(1);
    for (const field of ['id', 'anchorShotId', 'anchorAtSec', 'endSec']) expect(needs({ role: 'effects', [field]: 1 })).toBe(2);
    expect(needs({ role: 'voiceover', id: 'v' })).toBe(4);
    expect(needs({ role: 'effects', id: 'g', runwayCue: {} })).toBe(5);
    for (const field of ['takes', 'fullEndSec', 'origin', 'durationSec', 'generation']) {
      expect(needs({ role: 'score', [field]: 1 })).toBe(6);
    }
    for (const field of ['speedFps', 'reverse']) {
      const runwayCue = { picture: [{ shotId: 'a', [field]: true }] };
      expect(needs({ role: 'effects', runwayCue })).toBe(7);
      expect(needs({ role: 'score', takes: [{ runwayCue }] })).toBe(7);
    }
    const followShots = { pieces: [] };
    expect(needs({ role: 'effects', followShots })).toBe(8);
    expect(needs({ role: 'score', takes: [{ followShots }] })).toBe(8);
    const runwayCue = { picture: [{ shotId: 'a', crop: { aspect: '4:3', x: 0, y: 50 }, reverse: true }] };
    expect(needs({ role: 'effects', runwayCue })).toBe(13);
    expect(needs({ role: 'score', takes: [{ runwayCue }] })).toBe(13);
  });
});

describe('finishingWireVersion', () => {
  it('returns 10 for timed or designed shot text, 9 for text any version 9 peer can hold, 8 for clip sound above 100%, and 1 otherwise', () => {
    const textEffect = { text: 'A memory' };
    expect(finishingWireVersion({ shots: { a: { textEffect } } })).toBe(9);
    expect(finishingWireVersion({ shots: { a: { textEffect, clipVolume: 1.5 } } })).toBe(9);
    for (const newer of [{ startSec: 1 }, { subtitle: 'B' }, { design: {} }]) expect(finishingWireVersion({ shots: { a: { textEffect: { ...textEffect, ...newer } } } })).toBe(10);
    expect(finishingWireVersion({ shots: { loud: { clipVolume: 2 }, titled: { textEffect } } })).toBe(9);
    expect(finishingWireVersion({ shots: { a: {}, b: { clipVolume: 1.5 } } })).toBe(8);
    expect([undefined, {}, { shots: { a: null, b: { clipVolume: 1 } } }].map(finishingWireVersion)).toEqual([1, 1, 1]);
    expect(finishingWireVersion({ shots: { a: null, b: 1, c: 'bad', d: [], e: { clipVolume: 1, textEffect: null, prompt: 'wide' } } })).toBe(1);
  });

  it('validates effect placement and protects it from older edits', () => {
    const shot = placement => ({ glitches: [{ style: 'color-block', atSec: 0, placement }] });
    expect(shotFinishingSchema.safeParse(shot({ x: -50, y: 35, width: 25 })).success).toBe(true);
    for (const invalid of [{ y: 51 }, { width: 0 }, { x: '0' }, { left: 25 }]) {
      expect(shotFinishingSchema.safeParse(shot(invalid)).success).toBe(false);
    }
    expect(finishingWireVersion({ shots: { a: shot({ x: 20 }) } })).toBe(19);
  });

  it('protects hidden or repositioned titles from edits by pre-v18 peers', () => {
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(18);
    for (const fields of [{ hidden: true }, { designPlacement: { x: 5, y: 0, scale: 100 } }]) {
      expect(finishingWireVersion({ shots: { a: { startFrameLayout: true, textEffect: { text: 'Bay', ...fields } } } })).toBe(18);
    }
  });

  it('requires v11 only for the new display controls, presets and signal effects', () => {
    const forShot = (shot) => finishingWireVersion({ shots: { a: shot } });
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(11);
    for (const preset of ['crt-daylight', 'crt-midnight', 'crt-tungsten', 'crt-ice', 'crt-cherry']) {
      expect(finishingWireVersion({ filmLook: { preset } })).toBe(11);
      expect(forShot({ filmLook: filmLookPreset(preset) })).toBe(11);
    }
    for (const filmLook of [{ tubeAperture: 1 }, { scanPitch: 7 }]) {
      expect(finishingWireVersion({ filmLook })).toBe(11);
      expect(forShot({ filmLook })).toBe(11);
    }
    for (const style of ['sync-fold', 'field-stack', 'raster-contour', 'chroma-unlock', 'beam-slit']) {
      expect(forShot({ transitionIn: style })).toBe(11);
      expect(forShot({ transitionOut: style })).toBe(11);
      expect(forShot({ glitches: [{ style: 'vhs-tear' }, { style }], textEffect: { text: 'A', subtitle: 'B' } })).toBe(11);
    }
    for (const key of ['wipeIn', 'wipeOut']) expect(forShot({ [key]: { style: 'sync-roll' } })).toBe(11);
    expect(forShot({ filmLook: filmLookPreset('crt'), transitionIn: 'crt-on', glitches: [null, { style: 'vhs-tear' }] })).toBe(1);
    expect(forShot({ glitches: 'bad' })).toBe(1);
  });

  it('protects source and output framing from older peers without restricting existing frame sizes', () => {
    const old = { aspect: '9:16', height: 1080 };
    expect(finishingWireVersion({ frame: old })).toBe(1);
    for (const setting of [{ sourceAspect: '16:9' }, { fit: 'crop' }, { height: 1280 }, { height: 1920 }, { height: 3840 }]) {
      expect(finishingWireVersion({ frame: { ...old, ...setting } })).toBe(13);
    }
    expect(finishingWireVersion({ shots: { a: { framing: { fit: 'fit' } } } })).toBe(13);
  });

  it('requires v20 for a crop that is enlarged or moves, on the shot and in a cue picture', () => {
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(20);
    const place = { x: 50, y: 50 };
    for (const [crop, version] of [[place, 13], [{ ...place, zoom: 1.2 }, 20], [{ ...place, to: { ...place, zoom: 1 } }, 20]]) {
      expect(finishingWireVersion({ shots: { a: { framing: { fit: 'crop', ...crop } } } })).toBe(version);
      const runwayCue = { picture: [{ shotId: 'a', crop: { aspect: '16:9', ...crop } }] };
      expect(needs({ role: 'effects', runwayCue })).toBe(version);
      expect(needs({ role: 'score', takes: [{ runwayCue }] })).toBe(version);
    }
  });

  it('round trips tape damage and aperture controls only on capable peers', () => {
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(19);
    for (const shot of [
      { glitches: [{ style: 'signal-tune', atSec: 0, tuning: { slip: -16, strips: 3, dropouts: 22 } }] },
      { wipeIn: { style: 'horizontal-slit', slit: { height: 20, opacity: 50 } } },
      { wipeOut: { style: 'horizontal-slit' } },
    ]) {
      expect(shotFinishingSchema.parse(shot)).toEqual(shot);
      expect(finishingWireVersion({ shots: { first: shot } })).toBe(19);
    }
    expect(shotFinishingSchema.safeParse({ glitches: [{ style: 'signal-tune', atSec: 0, tuning: { cadence: 0 } }] }).success).toBe(false);
  });

  it('requires v14 for signal tuning, including the default style on either cut', () => {
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(14);
    const style = 'signal-tune';
    const forShot = shot => finishingWireVersion({ shots: { a: shot } });
    for (const key of ['transitionIn', 'transitionOut']) expect(forShot({ [key]: style })).toBe(14);
    for (const glitch of [{ style }, { style: 'vhs-tear', tuning: {} }, { style: 'vhs-tear', wholeShot: false }]) {
      expect(forShot({ framing: { fit: 'fit' }, glitches: [null, glitch] })).toBe(14);
    }
  });

  it('lists every shot finishing field so a new one cannot sync unclassified', () => {
    const probe = (key) => (key === 'textEffect' ? { text: 'A memory' } : key === 'clipVolume' ? 1.5 : true);
    expect(FINISHING_FIELD_VERSIONS.map(([key]) => key)).toEqual(Object.keys(shotFinishingSchema.shape));
    for (const [key, version] of FINISHING_FIELD_VERSIONS) {
      expect(finishingWireVersion({ shots: { a: { [key]: probe(key) } } }), key).toBe(version);
    }
    expect(finishingWireVersion({ shots: { a: { clipVolume: 1 } } })).toBe(1);
    const finishingNeeds = Math.max(...FINISHING_FIELD_VERSIONS.map(([, version]) => version));
    expect(STORY_CANON_SCHEMA_VERSIONS.writersRoomWorks).toBeGreaterThanOrEqual(finishingNeeds);
  });
});
