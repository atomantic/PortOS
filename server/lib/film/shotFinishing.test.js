import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cleanShotFinishing, pruneShotFinishing, staleShotFinishingIds } from './shotFinishing.js';
import { filmShotEditsSchema } from './shotEditsValidation.js';
import { FILM_SHOT_PROMPT_MAX, shotFinishingFields, shotFinishingSchema } from './shotEffectsValidation.js';
import { SHOT_TEXT_LIMITS, mergeShotEffects, splitShotEffects } from './shotText.js';
import { TUNING_RANGES } from '../musicVideo/signalTuning.js';
import { BEAT_TOGGLE_OVERLAP } from '../musicVideo/musicVideoCutEffects.js';
import { CLIP_SPEED_FPS_RANGE } from '../musicVideo/musicVideoLayers.js';
import {
  MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, MUSIC_VIDEO_GLITCH_REPEAT_SEC, MUSIC_VIDEO_SHOT_GLITCH_LIMIT,
} from '../musicVideo/musicVideoTransitions.js';
import { MUSIC_VIDEO_WIPE_SEC } from '../musicVideo/musicVideoWipes.js';
import { sessionReviewSchemas } from '../projectReview/projectReviewValidation.js';
import { SHOT_SETTING_FIELDS } from '../projectReview/shotSettingFields.js';
import { MAX_VOLUME } from '../video/videoTimelineConstraints.js';
import { writersRoomFinishingPatchSchema, writersRoomFinishingSchema, writersRoomSnapshotSchema } from '../writersRoomValidation.js';

describe('Film shot prompt in finishing', () => {
  it('keeps a shot prompt and drops a blank or cleared one', () => {
    expect(cleanShotFinishing({ prompt: 'Wide on the doorway' })).toEqual({ prompt: 'Wide on the doorway' });
    expect(cleanShotFinishing({ prompt: '   ' })).toBeNull();
    expect(cleanShotFinishing({ prompt: null, cutEffect: 'flash' })).toEqual({ cutEffect: 'flash' });
  });

  it('keeps picked references and the end frame, tells an empty frame list from automatic, and drops what is unusable', () => {
    const pick = { filename: 'sheet.png', name: 'Example', role: 'character' };
    const entry = { frameReferences: [], clipReferences: [pick], endFrame: 'end.png', endFramePrompt: 'The lamp is dark.' };
    expect(shotFinishingSchema.safeParse(entry).success).toBe(true);
    expect(cleanShotFinishing(entry)).toEqual(entry);
    expect(cleanShotFinishing({ frameReferences: null, clipReferences: [], endFrame: '../x.png', endFramePrompt: ' ' }) ?? {}).toEqual({});
    expect(cleanShotFinishing({ frameReferences: [pick, pick, { filename: 'clip.mp4' }] })).toEqual({ frameReferences: [pick] });
    for (const bad of [{ endFrame: 'clip.mp4' }, { frameReferences: [{ ...pick, filename: '../sheet.png' }] }, { clipReferences: Array(17).fill(pick) }]) {
      expect(shotFinishingSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts a prompt at the limit through the finishing save schema', () => {
    const prompt = 'x'.repeat(FILM_SHOT_PROMPT_MAX);
    const parsed = writersRoomFinishingSchema.parse({ baseRevision: null, shots: { A1: { prompt } } });
    expect(parsed.shots.A1.prompt).toBe(prompt);
  });

  it('refuses an over-limit prompt with its count instead of cutting it', () => {
    const result = shotFinishingSchema.safeParse({ prompt: 'x'.repeat(FILM_SHOT_PROMPT_MAX + 1) });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error.issues)).toContain(`${FILM_SHOT_PROMPT_MAX + 1} characters`);
  });
});

describe('mergeShotEffects', () => {
  const way = { transitionIn: 'glitch', transitionOut: 'fade', wipeIn: 'left', wipeOut: 'right', cutEffect: { style: 'fade-black' } };
  const whole = { style: 'signal-tune', atSec: 0, wholeShot: true };
  const glitches = [whole, { style: 'glitch', atSec: 1 }, { style: 'glitch', atSec: 3.25 }];
  const words = (window) => ({ text: 'Harbour', ...window });

  it.each([
    ['before', { startSec: 0.5, endSec: 1.5 }], ['across', { startSec: 1.5, endSec: 3 }], ['after', { startSec: 2.5 }],
  ])('undoes a split with text %s the cut, whichever half is kept', (_name, window) => {
    const effects = { ...way, glitches, textEffect: words(window) };
    const [first, second] = splitShotEffects(effects, 2);
    for (const keepSecond of [false, true]) {
      const merged = mergeShotEffects(first, second, 2, { keepSecond });
      expect(merged).toEqual({ ...effects, glitches: expect.arrayContaining(glitches) });
      expect(merged.glitches).toHaveLength(glitches.length);
    }
  });

  it.each([false, true])('restores outer transition placement after split/merge (keepSecond=%s)', keepSecond => {
    const top = { y: -30, height: 40 }, side = { x: 25, width: 50 };
    const shot = { transitionIn: 'shutter', transitionInPlacement: top, transitionOut: 'vhs-tear', transitionOutPlacement: side };
    const [first, second] = splitShotEffects(shot, 2);
    expect(cleanShotFinishing({ ...(keepSecond ? second : first), ...mergeShotEffects(first, second, 2, { keepSecond }) })).toEqual(shot);
    // Inner placements may exist on independently edited neighboring shots; neither can survive as an outer placement.
    const innerA = { transitionIn: 'shutter', transitionOut: 'vhs-tear', transitionOutPlacement: side };
    const innerB = { transitionIn: 'shutter', transitionInPlacement: top, transitionOut: 'vhs-tear' };
    const merged = mergeShotEffects(innerA, innerB, 2, { keepSecond });
    expect(merged).toHaveProperty('transitionInPlacement', undefined);
    expect(merged).toHaveProperty('transitionOutPlacement', undefined);
    expect(cleanShotFinishing({ ...(keepSecond ? innerB : innerA), ...merged })).toEqual({ transitionIn: 'shutter', transitionOut: 'vhs-tear' });
  });

  it('keeps what the first shot held past its end out of the second part', () => {
    const first = { textEffect: words({ startSec: 5 }), glitches: [{ style: 'glitch', atSec: 6 }] };
    for (const keepSecond of [false, true]) {
      const merged = mergeShotEffects(first, {}, 4, { keepSecond });
      expect(merged.textEffect).toBeUndefined();
      expect(merged.glitches).toEqual([{ style: 'glitch', atSec: 3.999 }]);
    }
  });

  it('drops switched-off glitches first and counts what it left out', () => {
    const off = [0, 1, 2].map((atSec) => ({ style: 'glitch', atSec, strength: 0 }));
    const live = [0, 1, 2, 3, 4, 5, 6, 7].map((atSec) => ({ style: 'glitch', atSec }));
    const merged = mergeShotEffects({ glitches: off }, { glitches: live }, 4, { keepSecond: true });
    expect(merged.glitches).toEqual(live.map((glitch) => ({ ...glitch, atSec: glitch.atSec + 4 })));
    expect(merged.droppedGlitches).toBe(3);
  });

  it('prefers the kept text and whole-shot glitch and keeps the earliest eight glitches', () => {
    const first = { textEffect: words({ startSec: 1 }), glitches: [whole, ...[4, 3, 2, 1].map((atSec) => ({ style: 'glitch', atSec }))] };
    const second = { textEffect: { text: 'Later' }, glitches: [{ ...whole, style: 'signal-tune', tuning: {} }, ...[0, 1, 2, 3].map((atSec) => ({ style: 'glitch', atSec }))] };
    const merged = mergeShotEffects(first, second, 5, { keepSecond: true });
    expect(merged.textEffect).toEqual({ text: 'Later', startSec: 5 });
    expect(merged.glitches.map((glitch) => [Boolean(glitch.wholeShot), glitch.atSec])).toEqual([
      [true, 0], [false, 1], [false, 2], [false, 3], [false, 4], [false, 5], [false, 6], [false, 7],
    ]);
    expect(merged.glitches[0].tuning).toEqual({});
  });
});

describe('Film signal treatments', () => {
  const signal = { style: 'signal-tune', atSec: 3, wholeShot: true, tuning: { axis: 'vertical', zone: 'band', amount: 0, travel: -26, color: '#00Aa88' } };

  it('keeps a sparse whole-shot treatment on both pieces and retimes a timed effect', () => {
    const timed = { style: 'signal-tune', atSec: 2 };
    const parsed = writersRoomFinishingSchema.parse({ baseRevision: null, shots: { A1: { glitches: [signal, timed] } } });
    const [first, second] = splitShotEffects(cleanShotFinishing(parsed.shots.A1), 1);
    expect(first.glitches).toEqual([signal]);
    expect(second.glitches).toEqual([signal, { ...timed, atSec: 1 }]);
  });

  it('keeps placement on the outer cuts when splitting a shot and on both copies of a whole-shot effect', () => {
    const top = { y: -30, height: 40 };
    const side = { x: 25, width: 50 };
    const placed = { ...signal, placement: side };
    const shot = { transitionIn: 'shutter', transitionInPlacement: top, transitionOut: 'vhs-tear', transitionOutPlacement: side, glitches: [placed] };
    const parsed = writersRoomFinishingSchema.parse({ baseRevision: null, shots: { A1: shot } });
    const [first, second] = splitShotEffects(cleanShotFinishing(parsed.shots.A1), 1).map(cleanShotFinishing);
    expect(first).toEqual({ transitionIn: 'shutter', transitionInPlacement: top, glitches: [placed] });
    expect(second).toEqual({ transitionOut: 'vhs-tear', transitionOutPlacement: side, glitches: [placed] });
  });

  it('accepts each dial at both limits and refuses invalid or unknown settings', () => {
    const valid = patch => shotFinishingSchema.safeParse({ glitches: [{ ...signal, ...patch }] }).success;
    for (const [key, [min, max]] of Object.entries(TUNING_RANGES)) {
      for (const value of [min, max]) expect(valid({ tuning: { [key]: value } }), key).toBe(true);
      for (const value of [min - 1, max + 1]) expect(valid({ tuning: { [key]: value } }), key).toBe(false);
    }
    for (const tuning of [{ color: 'blue' }, { axis: 'diagonal' }, { zone: 'corner' }, { unknown: 1 }, { speed: '0' }]) {
      expect(valid({ tuning })).toBe(false);
    }
    expect(valid({ wholeShot: 1 })).toBe(false);
    expect(valid({ atSec: undefined })).toBe(false);
  });
});

describe('Film clip sound and start in finishing', () => {
  it('keeps positive values, clamps volume and drops zero or absent ones', () => {
    expect(cleanShotFinishing({ clipVolume: 0.5, clipStartSec: 1.5 })).toEqual({ clipVolume: 0.5, clipStartSec: 1.5 });
    expect(cleanShotFinishing({ clipVolume: 7 })).toEqual({ clipVolume: 4 });
    expect(cleanShotFinishing({ clipVolume: 0, clipStartSec: 0 })).toBeNull();
    expect(cleanShotFinishing({ clipVolume: null, clipStartSec: null })).toBeNull();
  });

  it('accepts them through the save schema and refuses out-of-range values', () => {
    expect(shotFinishingSchema.safeParse({ clipVolume: 4, clipStartSec: 2 }).success).toBe(true);
    expect(shotFinishingSchema.safeParse({ clipVolume: 4.5 }).success).toBe(false);
    expect(shotFinishingSchema.safeParse({ clipStartSec: -1 }).success).toBe(false);
  });
});

describe('Film screen travel in finishing (#25030)', () => {
  it('keeps a direction through the save schema and the cleaner, and clears it with null', () => {
    const parsed = writersRoomFinishingSchema.parse({ baseRevision: null, shots: { A1: { screenTravel: 'right' } } });
    expect(cleanShotFinishing(parsed.shots.A1)).toEqual({ screenTravel: 'right' });
    expect(cleanShotFinishing({ screenTravel: null, clipVolume: 0.5 })).toEqual({ clipVolume: 0.5 });
    expect(shotFinishingSchema.safeParse({ screenTravel: 'up' }).success).toBe(false);
    expect(cleanShotFinishing({ screenTravel: 'up' })).toBeNull();
  });
});

describe('pruning finishing for removed shots (#24981)', () => {
  const shots = { a: { prompt: 'x' }, gone: { cutEffect: 'flash' } };
  it('lists and drops only entries for shots not live', () => {
    expect(staleShotFinishingIds(shots, ['a'])).toEqual(['gone']);
    expect(pruneShotFinishing(shots, ['a'])).toEqual({ a: { prompt: 'x' } });
  });
  it('returns the same object when nothing is stale', () => {
    expect(pruneShotFinishing(shots, ['a', 'gone'])).toBe(shots);
    expect(pruneShotFinishing(undefined, ['a'])).toBeUndefined();
  });
});

describe('Mirror', () => {
  it('is kept only when true', async () => {
    const { cleanShotFinishing } = await import('./shotFinishing.js');
    expect(cleanShotFinishing({ mirror: true })).toEqual({ mirror: true });
    expect(cleanShotFinishing({ mirror: false })).toBeNull();
    expect(cleanShotFinishing({ mirror: 'yes' })).toBeNull();
  });
});

describe('Speed and Reverse', () => {
  it('keeps non-zero integer speedFps and true reverse, clamping bounds and dropping defaults', () => {
    expect(cleanShotFinishing({ speedFps: 12, reverse: true })).toEqual({ speedFps: 12, reverse: true });
    expect(cleanShotFinishing({ speedFps: 999 })).toEqual({ speedFps: 48 });
    expect(cleanShotFinishing({ speedFps: -999 })).toEqual({ speedFps: -18 });
    expect(cleanShotFinishing({ speedFps: 0, reverse: false })).toBeNull();
    expect(shotFinishingSchema.safeParse({ speedFps: -12, reverse: true }).success).toBe(true);
    expect(shotFinishingSchema.safeParse({ speedFps: 100 }).success).toBe(false);
    expect(shotFinishingSchema.safeParse({ speedFps: 1.5 }).success).toBe(false);
  });
});

// The agent editing guide (#28331) must keep up with the finishing fields it documents.
describe('Film editing guide for agents', () => {
  const doc = readFileSync(new URL('../../../.agents/skills/portos-film/editing.md', import.meta.url), 'utf8');
  const rows = doc.split('\n').filter((line) => line.startsWith('| '));
  const rowFor = (field) => rows.find((line) => line.split('|')[2]?.trim() === `\`${field}\``);
  // Inputs to the next render. Every other finishing field changes the cut and needs a row.
  const RENDER_INPUTS = new Set(['screenTravel', 'prompt', 'motionMode', 'motionPrompt', 'frameReferences',
    'clipReferences', 'endFrame', 'endFramePrompt', 'startFrameLayout', 'camera', 'keptStart']);

  it('has a row for every finishing field that changes picture or sound, and a review can suggest each', () => {
    const fields = Object.keys({ ...shotFinishingFields, ...shotFinishingSchema.shape }).filter((field) => !RENDER_INPUTS.has(field));
    expect(fields.filter((field) => !rowFor(field))).toEqual([]);
    expect([...SHOT_SETTING_FIELDS].sort()).toEqual(fields.sort());
  });

  it('states the ranges the schema enforces', () => {
    const ranges = {
      speedFps: [CLIP_SPEED_FPS_RANGE.min, CLIP_SPEED_FPS_RANGE.max],
      clipVolume: [0, MAX_VOLUME],
      wipeIn: [MUSIC_VIDEO_WIPE_SEC.min, MUSIC_VIDEO_WIPE_SEC.max],
      wipeOut: [MUSIC_VIDEO_WIPE_SEC.min, MUSIC_VIDEO_WIPE_SEC.max],
      cutEffect: [BEAT_TOGGLE_OVERLAP.min, BEAT_TOGGLE_OVERLAP.max],
      glitches: [MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, MUSIC_VIDEO_GLITCH_REPEAT_SEC.min, MUSIC_VIDEO_GLITCH_REPEAT_SEC.max],
      textEffect: [SHOT_TEXT_LIMITS.textMax, SHOT_TEXT_LIMITS.sizeMin, SHOT_TEXT_LIMITS.sizeMax],
    };
    for (const [field, numbers] of Object.entries(ranges)) {
      for (const number of numbers) expect(rowFor(field), field).toMatch(new RegExp(`(?<![\\d.])${number}(?!\\.?\\d)`));
    }
  });

  it('gives example values and bodies that pass the route schemas', () => {
    const examples = rows.map((line) => line.split('|').map((cell) => cell.trim().replace(/^`|`$/g, '')))
      .filter((cells) => cells[2] in shotFinishingSchema.shape);
    for (const [, , field, example] of examples) {
      expect(shotFinishingSchema.safeParse({ [field]: JSON.parse(example) }).error?.issues, field).toBeUndefined();
    }
    const bodies = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map(([, body]) => JSON.parse(body));
    expect(bodies).toHaveLength(4);
    const [version, shotEdits, finishing, suggestions] = bodies;
    expect(writersRoomSnapshotSchema.safeParse(version).success).toBe(true);
    expect(filmShotEditsSchema.safeParse({ ...shotEdits, contentHash: 'a'.repeat(64) }).success).toBe(true);
    expect(writersRoomFinishingPatchSchema.safeParse(finishing).success).toBe(true);
    expect(sessionReviewSchemas.film.safeParse(suggestions).success).toBe(true);
  });
});
