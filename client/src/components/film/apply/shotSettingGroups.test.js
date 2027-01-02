import { describe, expect, it } from 'vitest';
import { NOT_COPIED, SETTING_GROUPS, TEXT_NOT_COPIED, TEXT_STYLE_FIELDS, copyableSettings, planSettingCopy } from './shotSettingGroups.js';
import { filmLookPreset } from '../../../lib/filmLook.js';
import { applyShotPatch, cleanShotFinishing } from '../../../../../server/lib/film/shotFinishing.js';
import { shotFinishingSchema, shotTextPatchSchema } from '../../../../../server/lib/film/shotEffectsValidation.js';
import { sceneWipeCuts } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';

const look = (grain) => ({ ...filmLookPreset('kodak-vision3-500t'), grain, preset: 'custom' });
const clip = { video: true, filename: 'a.mp4' };
const still = { video: false, filename: 'a.png' };
const film = (...takes) => takes.map((take, index) => ({ sceneId: 'abcdef'[index], startSec: index * 4, endSec: index * 4 + 4, takes: take ? [take] : [] }));
const SCENES = film(clip, clip, clip, clip);

/** Copies the groups `ids` of shot `from` to `to`, and returns the plan with the saved settings it leads to. */
function copy(saved, ids, { from = 'b', to = ['c'], scenes = SCENES, filmLook = null } = {}) {
  const shots = Object.fromEntries(Object.entries(saved).map(([id, entry]) => [id, cleanShotFinishing(entry)]));
  const settings = copyableSettings(shots[from], filmLook).filter(({ id }) => ids.includes(id));
  const plan = planSettingCopy({ settings, targets: new Set(to), shots, scenes });
  return { ...plan, shots: Object.entries(plan.patches).reduce((next, [id, patch]) => applyShotPatch(next, id, patch), shots) };
}

describe('the settings that can be copied between shots', () => {
  it('has a decision for every field a shot can store', () => {
    const copied = SETTING_GROUPS.filter(({ id }) => id !== 'text').flatMap(({ fields }) => fields);
    // A new field goes in a group of SETTING_GROUPS, or in NOT_COPIED when it belongs to one shot only.
    expect([...copied, ...NOT_COPIED, 'textEffect'].sort()).toEqual(Object.keys(shotFinishingSchema.shape).sort());
    expect([...TEXT_STYLE_FIELDS, ...TEXT_NOT_COPIED].sort()).toEqual(Object.keys(shotTextPatchSchema.shape).sort());
  });

  const OWN = { clipStartSec: 1.5, glitches: [{ atSec: 1, style: 'glitch', strength: 0.3 }], screenTravel: 'left', prompt: 'Rain.', endFrame: 'end.png', motionMode: true };
  const SOURCE = {
    clipStartSec: 3, glitches: [{ atSec: 2, style: 'camera-flash', strength: 0.5 }], screenTravel: 'right', prompt: 'Sun.', endFrame: 'other.png',
    filmLook: look(0.4), framing: { fit: 'crop', x: 20, y: 50 }, mirror: true, speedFps: 12, reverse: true, holdLastFrame: true, clipVolume: 1.5,
    transitionIn: 'shutter', transitionInPlacement: { y: -30, height: 40 }, wipeIn: { style: 'iris', lengthSec: 0.5 },
    transitionOut: 'vhs-tear', wipeOut: { style: 'blinds-h', lengthSec: 1 }, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 2, rate: 'beat' },
    textEffect: { text: 'The pier', startSec: 1, font: 'serif', position: 'center', style: 'plate' },
  };
  it.each([
    ['look', ['filmLook'], 'Custom, '],
    ['framing', ['framing', 'mirror'], 'Mirror on · Shot framing Crop, horizontal 20%, vertical 50%'],
    ['speed', ['speedFps', 'reverse', 'holdLastFrame'], 'Speed 1.5x · Reverse on · Hold last frame on'],
    ['sound', ['clipVolume'], '150%'],
    ['wayIn', ['transitionIn', 'transitionInPlacement', 'wipeIn'], 'Wipe in Iris wipe, length 0.5 s'],
    ['wayOut', ['transitionOut', 'wipeOut', 'cutEffect'], 'Into next shot Dissolve, overlap 2 s'],
  ])('copies %s and nothing else, and clears it from a shot with no such setting', (id, fields, words) => {
    expect(copyableSettings(cleanShotFinishing(SOURCE)).find((setting) => setting.id === id)).toMatchObject({ set: true, blocked: null, words: expect.stringContaining(words) });
    const { shots, count } = copy({ b: SOURCE, c: OWN }, [id]);
    expect(count).toBe(1);
    expect(shots.c).toEqual({ ...OWN, ...Object.fromEntries(fields.map((field) => [field, shots.b[field]])) });

    const cleared = copy({ b: OWN, c: SOURCE }, [id]);
    const kept = { ...cleanShotFinishing(SOURCE) };
    for (const field of fields) delete kept[field];
    expect(cleared.shots.c).toEqual(kept);
    expect(copyableSettings(OWN).find((setting) => setting.id === id)).toMatchObject({ set: false });
  });

  it('copies the style of the text and keeps the words and their time', () => {
    const words = { text: 'Cabin', subtitle: 'Night', startSec: 2, endSec: 3 };
    const { shots } = copy({ b: SOURCE, c: { ...OWN, textEffect: { ...words, size: 120, color: '#ff0000' } } }, ['text']);
    expect(shots.c).toEqual(cleanShotFinishing({ ...OWN, textEffect: { ...words, font: 'serif', position: 'center', style: 'plate' } }));
    expect(copyableSettings(cleanShotFinishing(SOURCE)).at(-1)).toMatchObject({ id: 'text', words: 'plate, font serif, position center' });
  });

  it('copies the move of a split half as a move of its own, in the words as well (#28325)', () => {
    const move = { fit: 'crop', x: 20, y: 50, zoom: 1.2, to: { x: 60, y: 50, zoom: 1.5 } };
    const half = { framing: { ...move, part: { from: 0, to: 0.5 } } };
    const words = (entry) => copyableSettings(cleanShotFinishing(entry)).find(({ id }) => id === 'framing').words;
    expect(words(half)).toBe(words({ framing: move }));
    const { shots } = copy({ b: half, d: { framing: { ...move, part: { from: 0.5, to: 1 } } } }, ['framing'], { to: ['c', 'd'] });
    expect(shots).toEqual({ b: half, c: { framing: move }, d: { framing: move } });
  });

  it('leaves the text style out for shots without text or with a title design, and does not offer it from such a shot', () => {
    const design = { active: 'v1', versions: [{ id: 'v1', code: 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }' }] };
    const designed = { textEffect: { text: 'The end', design } };
    const { count, leftOut } = copy({ b: SOURCE, d: designed }, ['text'], { to: ['a', 'c', 'd'] });
    expect({ count, leftOut }).toEqual({ count: 0, leftOut: { text: { 'no text': 2, 'a title design draws the text': 1 } } });
    expect(copyableSettings(OWN).map(({ id }) => id)).not.toContain('text');
    expect(copyableSettings(cleanShotFinishing(designed)).at(-1)).toMatchObject({ id: 'text', blocked: 'a title design draws the text' });
  });

  it('makes the other shots follow the film when the look of this one is the film’s', () => {
    const filmLook = look(0.4);
    const saved = { b: { filmLook: { ...filmLook, preset: 'kodak-vision3-500t' } }, c: { filmLook: look(0.9) }, d: { filmLook } };
    expect(copyableSettings(cleanShotFinishing(saved.b), filmLook)[0]).toMatchObject({ set: false, words: 'same as the film' });
    for (const from of ['a', 'b']) expect(copy(saved, ['look'], { from, to: ['c', 'd'], filmLook }).patches).toEqual({ c: { filmLook: null }, d: { filmLook: null } });
    // Clean is a choice to stay out of any film look, so it is copied as it is.
    const clean = filmLookPreset('none');
    expect(copy({ b: { filmLook: clean } }, ['look']).shots.c.filmLook).toEqual(cleanShotFinishing({ filmLook: clean }).filmLook);
  });

  it('leaves speed and sound out for shots that play no clip, and counts only the shots that change', () => {
    const scenes = film(clip, clip, still, null, clip, clip);
    const saved = { b: { speedFps: 12, clipVolume: 1.5, mirror: true }, f: { speedFps: 12, clipVolume: 1.5, mirror: true } };
    const all = copy(saved, ['framing', 'speed', 'sound'], { scenes, to: ['c', 'd', 'e', 'f'] });
    expect(all.patches).toEqual({ c: { mirror: true }, d: { mirror: true }, e: { mirror: true, speedFps: 12, clipVolume: 1.5 } });
    expect(all).toMatchObject({ count: 3, leftOut: { speed: { 'no clip in the cut': 2 }, sound: { 'no clip in the cut': 2 } } });
    expect(copy(saved, ['speed'], { scenes, to: ['c', 'd', 'f'] }).count).toBe(0);
  });

  it('keeps the way out of the last shot when it needs a next shot, and the way in of the first when it needs one before', () => {
    const last = { transitionOut: 'fade' };
    for (const way of [{ cutEffect: { style: 'dissolve', enabled: true } }, { cutEffect: { style: 'beat-toggle' } }, { wipeOut: { style: 'blinds-h', lengthSec: 1 } }]) {
      const { patches, leftOut } = copy({ b: way, d: last }, ['wayOut'], { to: ['c', 'd'] });
      expect({ ids: Object.keys(patches), leftOut }).toEqual({ ids: ['c'], leftOut: { wayOut: { 'no shot after it': 1 } } });
    }
    const fade = { cutEffect: { style: 'fade-black', enabled: true } };
    expect(copy({ b: fade, d: last }, ['wayOut'], { to: ['d'] }).shots.d).toEqual(fade);
    expect(copy({ b: { wipeIn: { style: 'iris', lengthSec: 1 } } }, ['wayIn'], { to: ['a'] })).toMatchObject({ count: 0, leftOut: { wayIn: { 'no shot before it': 1 } } });
    expect(copy({ b: { transitionIn: 'fade' } }, ['wayIn'], { to: ['a'] }).shots.a).toEqual({ transitionIn: 'fade' });
  });

  it('counts a switched-off cut effect as none, on both sides', () => {
    const off = { cutEffect: { style: 'dissolve', enabled: false, overlapSec: 3 } };
    expect(copyableSettings(off).find(({ id }) => id === 'wayOut')).toMatchObject({ set: false });
    expect(copy({ b: { mirror: true }, c: off }, ['wayOut']).count).toBe(0);
    expect(copy({ b: off, c: { cutEffect: { style: 'fade-black', enabled: true } } }, ['wayOut']).shots.c).toBeUndefined();
  });

  it('gives both shots at a cut their settings, and the cut plays the way out of the first', () => {
    const wipes = { wipeIn: { style: 'iris', lengthSec: 0.5 }, wipeOut: { style: 'blinds-h', lengthSec: 0.5 } };
    const both = copy({ b: wipes }, ['wayIn', 'wayOut'], { to: ['c', 'd'] });
    expect(both.shots).toEqual({ b: wipes, c: wipes, d: { wipeIn: wipes.wipeIn } });
    expect(both).toMatchObject({ count: 2, coveredWayIn: 2, leftOut: { wayOut: { 'no shot after it': 1 } } });
    const styles = (shots) => sceneWipeCuts(SCENES.map((scene) => ({ ...scene, ...shots[scene.sceneId] })), 24).map(({ style }) => style);
    expect(styles(both.shots)).toEqual(['iris', 'blinds-h', 'blinds-h']);

    // Without a way out in front of it, the way in shows.
    const inOnly = copy({ a: { wipeIn: wipes.wipeIn } }, ['wayIn'], { from: 'a', to: ['b', 'c'] });
    expect(inOnly.coveredWayIn).toBe(0);
    expect(styles(inOnly.shots)).toEqual(['iris', 'iris']);
    // A transition in still plays over a dissolve, and a wipe in does not.
    const dissolve = { cutEffect: { style: 'dissolve', enabled: true } };
    expect(copy({ b: dissolve, a: { transitionIn: 'fade' } }, ['wayIn'], { from: 'a' }).coveredWayIn).toBe(0);
    expect(copy({ b: dissolve, a: { wipeIn: wipes.wipeIn } }, ['wayIn'], { from: 'a' }).coveredWayIn).toBe(1);
  });
});
