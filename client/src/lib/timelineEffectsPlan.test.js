import { describe, expect, it } from 'vitest';
import { sceneWipeCuts } from '../../../server/lib/musicVideo/musicVideoTransitions.js';
import fixture from '../../../server/lib/video/fixtures/timelineEffects.json' with { type: 'json' };
import { effectsSecAt, finishingLook, finishingWindowAt, plainCutNote, timelineEffectsPlan, withEffectsDraft } from './timelineEffectsPlan.js';
import { historySourceDuration, resolvePlaybackLanes, timelineFps } from './videoTimelineModel.js';

// The player half of the effects parity fixture. server/services/videoTimeline/local.effects.test.js plans the same cut for the
// export, and client/src/components/videoTimeline/VideoTimelineWorkspace.effects.test.jsx looks at the frames the player draws.
it('plans the effects of a cut on the frames the export puts them', () => {
  const metaFor = (id) => ({ id, filename: `${id}.mp4`, fps: fixture.fps, numFrames: fixture.takes[id] });
  const { segments } = resolvePlaybackLanes({ segments: fixture.segments }, { sourceDurationFor: (id) => historySourceDuration(metaFor(id)), bedDurationFor: () => null });
  const fps = timelineFps(segments, metaFor);
  const plan = timelineEffectsPlan(segments, { finishing: fixture.finishing, metaFor, fps });
  const inFrames = ({ startSec, endSec, ...entry }) => ({ ...entry, frames: [Math.round(startSec * fps), Math.round(endSec * fps)] });
  expect(plan.scenes.map(inFrames)).toEqual(fixture.scenes);
  expect(plan.plainCuts).toEqual(fixture.plainCuts);
  expect(plan.looks).toEqual({
    filmLook: fixture.finishing.filmLook, scenes: fixture.windows.map(({ frames: [from, to], ...window }) => ({ ...window, startSec: from / fps, endSec: to / fps })),
  });
  // As WipeOverlay reads them.
  expect(sceneWipeCuts(plan.scenes, fps, { endSec: plan.bounds.at(-1) / fps })).toMatchObject(fixture.wipes);
});

const clip = (clipId, extra = {}) => ({ type: 'clip', clipId, inSec: 2, outSec: 3.9, ...extra });
const metaFor = (id) => ({ filename: `${id}.mp4`, numFrames: 144, fps: id === 'slow' ? 16 : 24 });
const look = { version: 2, preset: 'custom', vignette: 0.5 };
const otherLook = { ...look, vignette: 0.1 };
const warmLook = { ...look, vignette: 0.9 };

describe('timelineEffectsPlan', () => {
  it.each([
    ['a clip', clip('a'), 'a.at-20', 'a.at-38'],
    ['a file name that needs escaping', clip('take #1'), 'take%20%231.at-20', 'take%20%231.at-38'],
    ['a clip that plays from the start of its file', clip('a', { inSec: 0 }), 'a.at-0', 'a.at-38'],
    ['a reversed clip', clip('a', { reverse: true }), 'a.at-38', 'a.at-20'],
    ['a clip at double speed', clip('a', { speedFps: 24 }), 'a.at-20', 'a.at-38'],
    ['a held last frame', clip('a', { holdSec: 1 }), 'a.at-20', 'a.at-38'],
    // What is just before the start of a clip, or past its last frame, can be another camera shot.
    ['a clip that starts between two tenths', clip('a', { inSec: 1.26 }), 'a.at-13', 'a.at-38'],
    ['a clip that starts on a tenth between two frames', clip('a', { inSec: 1.2 }), 'a.at-12', 'a.at-38'],
    ['a reversed clip that ends between two tenths', clip('a', { inSec: 1.26, reverse: true }), 'a.at-38', 'a.at-13'],
    ['a clip that starts on the last frame of its file', clip('a', { inSec: 5.98, outSec: 6 }), 'a.at-59', 'a.at-59'],
    ['a file of 16 frames a second, whose last frame here starts at 1.1875 s', clip('slow', { inSec: 0, outSec: 1.25 }), 'slow.at-0', 'slow.at-11'],
  ])('asks for the pictures that %s shows at its two cuts', (_, segment, first, last) => {
    const plan = timelineEffectsPlan([{ ...segment, transitionIn: 'vhs-tear' }], { metaFor, fps: 24 });
    const poster = (name) => `/data/video-poster-thumbnails/${name}.webp`;
    expect([plan.firstPictures.get('0'), plan.lastPictures.get('0')]).toEqual([poster(first), poster(last)]);
  });

  it.each([24, 30])('never asks for a time before the start of what a clip plays, at %i frames a second', (fps) => {
    const wrong = [];
    for (let frame = 0; frame <= 5 * fps; frame++) {
      for (const reverse of [false, true]) {
        const plan = timelineEffectsPlan([clip('a', { inSec: frame / fps, outSec: 6, reverse, transitionIn: 'vhs-tear' })], { metaFor: () => ({ filename: 'a.mp4', fps, numFrames: 6 * fps }), fps });
        const asked = Number(/\.at-(\d+)\.webp$/.exec((reverse ? plan.lastPictures : plan.firstPictures).get('0'))[1]) / 10;
        if (asked < frame / fps - 1e-6 || asked >= frame / fps + 0.1) wrong.push({ frame, reverse, asked });
      }
    }
    expect(wrong).toEqual([]);
  });

  // The server has no picture past the start of a file's last frame. The cut's rate is its first clip's, so a file can have another one.
  it.each([16, 24, 25, 30, 60])('never asks a file of %i frames a second for a time past its last frame', (rate) => {
    const wrong = [];
    for (const fps of new Set([rate, 24, 60])) {
      for (let frames = 1; frames <= 300; frames++) {
        const plan = timelineEffectsPlan([clip('a', { inSec: 0, outSec: frames / rate, transitionIn: 'vhs-tear' })], { metaFor: () => ({ filename: 'a.mp4', fps: rate, numFrames: frames }), fps });
        const asked = Number(/\.at-(\d+)\.webp$/.exec(plan.lastPictures.get('0'))[1]) / 10;
        const early = (frames - 1) / rate - asked;
        // On a coarser grid the render itself can end up to a frame and a half before the file does.
        if (early < -1e-6 || early > 0.1 + (fps === rate ? 0 : 1.5 / fps)) wrong.push({ fps, frames, asked });
      }
    }
    expect(wrong).toEqual([]);
  });

  it('takes a still’s own picture, black where a clip fades, and the stored picture of a file no frame can be cut from', () => {
    const segments = [
      { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 1, transitionIn: 'vhs-tear' },
      clip('a', { fadeInSec: 0.5 }), clip('b', { fadeOutSec: 0.5 }), clip('webm'), clip('no record'),
    ];
    const records = { a: metaFor('a'), b: metaFor('b'), webm: { filename: 'upload.webm', thumbnail: 'upload-1.jpg', numFrames: 144, fps: 24 } };
    const { firstPictures, lastPictures } = timelineEffectsPlan(segments, { metaFor: (id) => records[id], fps: 24 });
    const black = expect.stringMatching(/^data:image/);
    expect([...firstPictures.values()]).toEqual([
      '/data/images/plate.png', black, '/data/video-poster-thumbnails/b.at-20.webp', '/data/video-thumbnails/upload-1.jpg', null]);
    expect([...lastPictures.values()]).toEqual([
      '/data/images/plate.png', '/data/video-poster-thumbnails/a.at-38.webp', black, '/data/video-thumbnails/upload-1.jpg', null]);
  });

  it('draws every cut effect but a beat toggle, which the render plays as a cut', () => {
    const styles = ['dissolve', 'beat-toggle', 'fade-black'];
    const plan = timelineEffectsPlan(styles.map((style) => clip('a', { cutEffect: { style, enabled: true, overlapSec: 1 } })), { metaFor, fps: 24 });
    expect(plan.cutScenes.map(({ cutEffect }) => cutEffect?.style)).toEqual(['dissolve', undefined, 'fade-black']);
    expect(plan.plainCuts).toEqual([1]);
  });

  it('starts an effect with its picture at a cut that falls between two frames', () => {
    // The cut at 1.9 s is frame 45.6. The render makes it frame 46, and the player shows the incoming clip from 1.9 s.
    const plan = timelineEffectsPlan([clip('a', { filmLook: look }), clip('b')], { metaFor, fps: 24 });
    const frameAt = (sec) => Math.floor(effectsSecAt(plan, sec) * 24 + 1e-6);
    expect([1.89, 1.9, 1.95, 2].map(frameAt)).toEqual([45, 46, 46, 48]);
    expect(finishingWindowAt(plan, effectsSecAt(plan, 1.89))).toMatchObject({ filmLook: look });
    expect(finishingWindowAt(plan, effectsSecAt(plan, 1.9))).toBeNull();
    expect(frameAt(3.8)).toBe(90);
  });

  it('starts a look of a prepared cut on the first whole frame, and returns to the film-wide look after it', () => {
    const finishing = { filmLook: null, scenes: [{ startSec: 0.51, endSec: 1, filmLook: look }] };
    const plan = timelineEffectsPlan([clip('a')], { finishing, metaFor, fps: 24 });
    expect([0.52, 13 / 24, 0.99, 1].map((sec) => Boolean(finishingWindowAt(plan, sec)))).toEqual([false, true, true, false]);
  });
});

it.each([
  ['the edge of a wipe', 1, { wipeOut: { style: 'iris', color: '#ff0000' } }],
  ['the words of a text', 1, { textEffect: { text: 'Two' } }],
  ['a first text on a clip with a look', 0, { textEffect: { text: 'One' } }],
  ['a first text on a plain clip', 2, { textEffect: { text: 'Three' } }],
  ['the place of a glitch over the cut', 2, { transitionOut: 'vhs-tear', transitionOutPlacement: { x: 25, y: 0, width: 50, height: 100 } }],
  ['the look of a clip with a text', 1, { filmLook: otherLook }],
  ['the first text of a cut with look windows', 1, { textEffect: { text: 'Two' } }, { plain: true }],
  ['the first look of a cut with look windows', 0, { filmLook: otherLook }, { plain: true }],
])('shows %s while it changes as the saved cut will', (_, index, change, { plain = false } = {}) => {
  const segments = plain ? [clip('a'), clip('b'), clip('c')]
    : [clip('a', { filmLook: look }), clip('b', { wipeOut: { style: 'iris' }, textEffect: { text: 'One' } }), clip('c', { transitionOut: 'vhs-tear' })];
  // The first window ends a little after the first clip.
  const finishing = plain ? { filmLook: null, scenes: [{ startSec: 0, endSec: 2, filmLook: look }, { startSec: 2, endSec: 5.7, filmLook: warmLook }] } : null;
  const planOf = (lane) => timelineEffectsPlan(lane, { finishing, metaFor, fps: 24 });
  // The look and the text of every frame. The same windows can be cut in other places.
  const drawn = ({ segments: _segments, looks, ...plan }) => ({
    ...plan,
    frames: Array.from({ length: plan.bounds.at(-1) }, (_frame, frame) => {
      const window = finishingWindowAt({ looks, fps: 24 }, frame / 24);
      return [finishingLook({ looks }, window), window?.textEffect];
    }),
  });
  const saved = planOf(segments.map((segment, i) => (i === index ? { ...segment, ...change } : segment)));
  expect(drawn(withEffectsDraft(planOf(segments), { sceneId: String(index), ...change }))).toEqual(drawn(saved));
});

it('names the clips whose beat toggle stays a cut', () => {
  expect(plainCutNote([])).toBeNull();
  expect(plainCutNote([1])).toBe('Clip 2: the beat toggle into the next clip needs a beat grid, so it plays as a cut.');
  expect(plainCutNote([0, 2])).toBe('Clips 1 and 3: the beat toggle into the next clip needs a beat grid, so it plays as a cut.');
});
