import { describe, expect, it } from 'vitest';
import { sceneFinishFilters } from './musicVideoSceneFinish.js';
import { blenderFinishFilter } from '../../services/musicVideo/blender/finishFilter.js';

const frame = { width: 640, height: 360, fps: 24 };
const fade = { style: 'fade-black', enabled: true, overlapSec: 0.5 };

describe('sceneFinishFilters', () => {
  it('paints the same fades through black for two cut segments as a Blender film does for two scenes at the same times', () => {
    const times = [{ startSec: 0, endSec: 2 }, { startSec: 2, endSec: 4 }];
    const film = blenderFinishFilter({ scenes: [{ sceneId: 'mvs-a', ...times[0], cutEffect: fade }, { sceneId: 'mvs-b', ...times[1] }] }, { ...frame, endSec: 4 });
    const cut = sceneFinishFilters([{ id: '0', ...times[0], cutEffect: fade }, { id: '1', ...times[1] }], { ...frame, endSec: 4 });
    expect(cut).toEqual(["fade=t=out:s=42:n=6:enable='between(n,42,47)'", "fade=t=in:s=48:n=6:enable='between(n,48,53)'"]);
    expect(cut.join(',')).toBe(film);
  });

  it('paints a glitch where a shot sets it, counted from the shot, and a glitch on the cut into it', () => {
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 2 }, { sceneId: 'b', startSec: 2, endSec: 4, glitches: [{ atSec: 0.5, style: 'shutter' }] }];
    // Half a second into the second shot is frame 60.
    expect(sceneFinishFilters(scenes, { ...frame, endSec: 4 }).join(',')).toContain('between(n,60,');
    expect(sceneFinishFilters(scenes, { ...frame, startSec: 2.5, endSec: 4 }).join(',')).toContain('between(n,0,');
    expect(sceneFinishFilters([scenes[0], { ...scenes[1], glitches: undefined, transitionIn: 'vhs-glitch' }], { ...frame, endSec: 4 })).toHaveLength(1);
  });

  it('paints nothing for a cut with no effects, a switched-off effect, or a dissolve (which needs footage handles)', () => {
    const plain = [{ sceneId: 'a', startSec: 0, endSec: 2 }, { sceneId: 'b', startSec: 2, endSec: 4 }];
    expect(sceneFinishFilters(plain, { ...frame, endSec: 4 })).toEqual([]);
    expect(sceneFinishFilters([{ ...plain[0], cutEffect: { ...fade, enabled: false } }, plain[1]], { ...frame, endSec: 4 })).toEqual([]);
    expect(sceneFinishFilters([{ ...plain[0], cutEffect: { ...fade, style: 'dissolve' } }, plain[1]], { ...frame, endSec: 4 })).toEqual([]);
    expect(sceneFinishFilters([], { ...frame, endSec: 4 })).toEqual([]);
  });
});
