import { describe, expect, it } from 'vitest';
import { sceneWipeCuts } from '../../../server/lib/musicVideo/musicVideoTransitions.js';
import fixture from '../../../server/lib/video/fixtures/timelineEffects.json' with { type: 'json' };
import { effectsSecAt, finishingWindowAt, plainCutNotes, timelineEffectsPlan } from './timelineEffectsPlan.js';
import { historySourceDuration, resolvePlaybackLanes, timelineFps } from './videoTimelineModel.js';

// The player half of the effects parity fixture. server/services/videoTimeline/local.effects.test.js plans the same cut for the export.
it('plans the effects of a cut on the frames the export puts them', () => {
  const metaFor = (id) => ({ id, filename: `${id}.mp4`, fps: fixture.fps, numFrames: fixture.takes[id] });
  const { segments } = resolvePlaybackLanes({ segments: fixture.segments }, { sourceDurationFor: (id) => historySourceDuration(metaFor(id)), bedDurationFor: () => null });
  const fps = timelineFps(segments, metaFor);
  const plan = timelineEffectsPlan(segments, { finishing: fixture.finishing, metaFor, fps });
  const inFrames = ({ startSec, endSec, ...entry }) => ({ ...entry, frames: [Math.round(startSec * fps), Math.round(endSec * fps)] });
  expect(plan.scenes.map(inFrames)).toEqual(fixture.scenes);
  expect(plan.plainCuts).toEqual(fixture.plainCuts);
  expect(plan.dissolves).toEqual(fixture.dissolves);
  expect(plan.looks).toEqual({
    filmLook: fixture.finishing.filmLook, scenes: fixture.windows.map(({ frames: [from, to], ...window }) => ({ ...window, startSec: from / fps, endSec: to / fps })),
  });
  // As WipeOverlay reads them.
  expect(sceneWipeCuts(plan.scenes, fps, { endSec: plan.bounds.at(-1) / fps })).toMatchObject(fixture.wipes);
});

const DISSOLVE = { style: 'dissolve', enabled: true, overlapSec: 1 };
const clip = (clipId, extra = {}) => ({ type: 'clip', clipId, inSec: 2, outSec: 3.9, ...extra });
const metaFor = (id) => ({ filename: `${id}.mp4`, numFrames: 144, fps: 24 });
const look = { version: 2, preset: 'custom', vignette: 0.5 };

describe('timelineEffectsPlan', () => {
  it('waits for the record of a clip before it says that its dissolve has no spare footage', () => {
    const segments = [clip('a', { cutEffect: DISSOLVE }), clip('b')];
    const plan = (records) => timelineEffectsPlan(segments, { metaFor: (id) => (records.includes(id) ? metaFor(id) : undefined), fps: 24 });
    expect(plan([])).toMatchObject({ dissolves: [], plainCuts: [] });
    expect(plan(['a', 'b'])).toMatchObject({ dissolves: [{ fromSceneId: '0', cutFrame: 46 }], plainCuts: [] });
  });

  it('asks for the last picture each segment shows, in a file name that needs escaping too', () => {
    const segments = [clip('take #1', { glitches: [{ atSec: 0, style: 'shutter' }] }), clip('b', { reverse: true }),
      { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 1 }];
    const { posters } = timelineEffectsPlan(segments, { metaFor, fps: 24 });
    expect([...posters.values()]).toEqual([
      '/data/video-poster-thumbnails/take%20%231.at-38.webp', '/data/video-poster-thumbnails/b.at-20.webp', '/data/images/plate.png',
    ]);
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

it('groups the cuts that stay cuts by their reason', () => {
  expect(plainCutNotes([])).toEqual([]);
  expect(plainCutNotes([{ index: 0, style: 'dissolve' }, { index: 1, style: 'beat-toggle' }, { index: 2, style: 'dissolve' }])).toEqual([
    'Clips 1 and 3: the dissolve into the next clip needs spare footage past both clips’ trims, so it plays as a cut.',
    'Clip 2: the beat toggle into the next clip needs a beat grid, so it plays as a cut.',
  ]);
});
