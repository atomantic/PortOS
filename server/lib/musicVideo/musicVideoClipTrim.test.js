import { describe, expect, it } from 'vitest';
import { shotClipTrimBasis, shotClipTrimPlan, shotClipTrimRefusal } from './musicVideoClipTrim.js';

// A 3s shot on a planned section, selected clip 'clip'.
const shot = (extra = {}) => ({ sceneId: 's2', videoHistoryId: 'clip', startSec: 10, endSec: 13, sectionIndex: 1, ...extra });
const projectWith = (scene, others = []) => ({ id: 'mv-1', scenes: [...others, scene] });
// A 10s clip at 24 fps.
const clip = { fps: 24, totalFrames: 240 };

describe('shotClipTrimPlan', () => {
  it('keeps the span from the offset plus one frame, and plays the copy from its start', () => {
    const scene = shot({ offsetFrames: 48 });
    expect(shotClipTrimPlan(projectWith(scene), scene, clip)).toEqual({
      ok: true, startFrame: 48, endFrame: 48 + 72 + 1, keptFrames: 73, totalFrames: 240, offsetFrames: null,
    });
  });

  it('keeps span × speed of source, on the source frame grid', () => {
    // 36 fps on the 24 grid plays 1.5 s of clip a second: 3 s of shot reads 4.5 s.
    const scene = shot({ speedFps: 12 });
    const plan = shotClipTrimPlan(projectWith(scene), scene, { fps: 30, totalFrames: 300 });
    expect(plan).toMatchObject({ ok: true, startFrame: 0, endFrame: Math.ceil((4.5 + 1.5 / 24) * 30), offsetFrames: null });
  });

  it('keeps a negative offset, which holds the first frame before the clip starts', () => {
    const scene = shot({ offsetFrames: -12 });
    expect(shotClipTrimPlan(projectWith(scene), scene, clip)).toMatchObject({ ok: true, startFrame: 0, endFrame: 72 - 12 + 1, offsetFrames: -12 });
  });

  it('keeps the tail of a reversed clip, which plays from its last frame', () => {
    const scene = shot({ reverse: true, offsetFrames: 24 });
    expect(shotClipTrimPlan(projectWith(scene), scene, clip)).toMatchObject({
      ok: true, startFrame: 240 - (24 + 72 + 1), endFrame: 240 - 24, offsetFrames: null,
    });
  });

  it("keeps the footage a previous shot's dissolve shows before the cut", () => {
    const previous = { sceneId: 's1', startSec: 7, endSec: 10, cutEffect: { style: 'dissolve', overlapSec: 0.5 } };
    const scene = shot({ offsetFrames: 48 });
    expect(shotClipTrimPlan(projectWith(scene, [previous]), scene, clip)).toMatchObject({ ok: true, startFrame: 36, offsetFrames: 12 });
  });

  it('refuses a looping shot whose span runs past the clip, and holds a non-looping one to the clip end', () => {
    const looping = shot({ offsetFrames: 200 });
    expect(shotClipTrimPlan(projectWith(looping), looping, clip)).toMatchObject({ ok: false, code: 'TRIM_LOOPS' });
    const held = shot({ offsetFrames: 200, loop: false });
    expect(shotClipTrimPlan(projectWith(held), held, clip)).toMatchObject({ ok: true, startFrame: 200, endFrame: 240 });
  });

  it('says when the shot already plays the whole clip', () => {
    const scene = shot({ loop: false });
    expect(shotClipTrimPlan(projectWith(scene), scene, { fps: 24, totalFrames: 72 })).toMatchObject({ ok: false, code: 'TRIM_NOTHING' });
  });
});

describe('shotClipTrimRefusal', () => {
  it('offers the step for a timed footage shot', () => {
    const scene = shot();
    expect(shotClipTrimRefusal(projectWith(scene), scene)).toBeNull();
  });

  it('refuses edits that read footage outside the window', () => {
    const untimed = shot({ sectionIndex: undefined });
    expect(shotClipTrimRefusal(projectWith(untimed), untimed)).toMatch(/length from its clip/);
    const scene = shot();
    expect(shotClipTrimRefusal({ ...projectWith(scene), composition: { cutting: 'intercut' } }, scene)).toMatch(/Intercut/);
    const returning = { sceneId: 's9', videoHistoryId: 'clip', startSec: 20, endSec: 22, sourceTake: { sceneId: 's2' } };
    expect(shotClipTrimRefusal(projectWith(scene, [returning]), scene)).toMatch(/returns to this clip/);
    expect(shotClipTrimRefusal(projectWith(returning, [scene]), returning)).toMatch(/another shot's clip/);
    expect(shotClipTrimRefusal(projectWith(shot({ videoHistoryId: null })), shot({ videoHistoryId: null }))).toMatch(/no selected clip/);
  });
});

it('changes the trim basis when the clip or its timing changes', () => {
  const base = shotClipTrimBasis(shot());
  expect(shotClipTrimBasis(shot())).toBe(base);
  for (const change of [{ videoHistoryId: 'other' }, { offsetFrames: 3 }, { speedFps: 2 }, { reverse: true }, { endSec: 14 }]) {
    expect(shotClipTrimBasis(shot(change))).not.toBe(base);
  }
});
