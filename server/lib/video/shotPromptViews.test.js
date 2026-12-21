import { describe, expect, it } from 'vitest';
import { cameraMoveAddition, shotCameraMoveContext, shotViewText } from './shotPromptViews.js';
import { composeShotPrompt } from '../film/filmShotPrompt.js';
import { effectiveShotCamera } from '../film/camera/filmCameraSetups.js';
import { musicVideoFrameModelInput, musicVideoShotModelInput } from '../musicVideo/musicVideoShotPrompt.js';

const count = (text, part) => text.split(part).length - 1;

describe('shotViewText', () => {
  it('reads a view\'s own text first and falls back to the other view\'s', () => {
    expect(shotViewText('frame', { frame: ' a pier ', motion: 'the wheel turns' })).toBe('a pier');
    expect(shotViewText('clip', { frame: 'a pier', motion: 'the wheel turns' })).toBe('the wheel turns');
    expect(shotViewText('clip', { frame: 'a pier', motion: '  ' })).toBe('a pier');
    expect(shotViewText('frame', { motion: 'the wheel turns' })).toBe('the wheel turns');
    expect(shotViewText('clip', {})).toBe('');
  });
});

describe('one camera cue for Film and Music Video (#25114)', () => {
  // The same synthetic shot in both editors: a close shot from an authored viewpoint with a slow push in.
  const move = { move: 'slow-dolly-in' };
  const filmCamera = effectiveShotCamera({ setups: [{ id: 'cam-wheel', name: 'Wheel', viewpoint: 'beside the cart wheel', shotSize: 'close', motion: move }], defaultId: 'cam-wheel' }, null);
  const filmShot = { heading: 'EXT. PIER - DAY', direction: '', action: 'A wheel spins.', blocks: [] };
  const mvProject = { cameras: [{ id: 'floor', name: 'Floor', kind: 'observer', rule: 'Stay at ankle height.' }] };
  const mvScene = { sceneId: 's1', startSec: 0, endSec: 4, prompt: 'A wheel spins.', camera: move, shotSheet: { cameraId: 'floor', promptFromSheet: true, view: 'Close-up' } };
  const cue = cameraMoveAddition(move, shotCameraMoveContext({ framing: 'close', viewpoint: true }));
  const moveOf = (additions) => additions.filter((item) => item.id === 'camera-move');

  it('emits the same camera-move cue exactly once in each editor, in each mode', () => {
    const film = {
      frame: composeShotPrompt({ title: 'Example', shot: filmShot, text: 'A wheel spins.', camera: filmCamera }),
      clip: composeShotPrompt({ title: 'Example', shot: filmShot, text: 'A wheel spins.', camera: filmCamera, motion: 'A wheel spins.' }),
    };
    const music = {
      clip: musicVideoShotModelInput(mvProject, mvScene, { asTyped: true }),
      composed: musicVideoShotModelInput(mvProject, mvScene),
      heard: musicVideoShotModelInput(mvProject, mvScene, { hears: true }),
    };
    expect(cue.text).not.toContain('eye level');
    for (const input of [film.frame, film.clip]) {
      expect(moveOf(input.additions)).toEqual([cue]);
      expect(count(input.prompt, cue.text)).toBe(1);
    }
    for (const input of Object.values(music)) {
      expect(moveOf(input.promptAdditions)).toEqual([cue]);
      expect(count(input.prompt, cue.text)).toBe(1);
    }
  });

  it('keeps each editor\'s own additions: Film\'s setup and screen travel, Music Video\'s sheet and camera rule', () => {
    const clip = composeShotPrompt({ title: 'Example', shot: filmShot, text: 'A wheel spins.', camera: filmCamera, motion: 'A wheel spins.', screenTravel: 'right' });
    expect(clip.additions.map((item) => item.id)).toEqual(['camera-move', 'screen-travel']);
    const frame = composeShotPrompt({ title: 'Example', shot: filmShot, text: 'A wheel spins.', camera: filmCamera, screenTravel: 'right' });
    expect(frame.additions.map((item) => item.id)).toEqual(['scene-title', 'camera-setup', 'camera-move', 'screen-travel']);
    expect(frame.prompt).toContain('seen from beside the cart wheel');
    const mv = musicVideoShotModelInput(mvProject, mvScene, { asTyped: true });
    expect(mv.promptAdditions.map((item) => item.id)).toEqual(expect.arrayContaining(['shot-sheet-camera', 'shot-sheet-view', 'camera-move']));
    expect(mv.prompt.startsWith('A wheel spins.')).toBe(true);
  });

  it('keeps Music Video\'s frame vs motion choice: the still reads the frame prompt, the clip its own prompt', () => {
    const scene = { sceneId: 's2', startSec: 0, endSec: 4, framePrompt: 'a cart on the pier', prompt: 'the wheel turns' };
    expect(musicVideoFrameModelInput({}, scene).prompt.startsWith('a cart on the pier')).toBe(true);
    expect(musicVideoShotModelInput({}, scene, { asTyped: true }).prompt.startsWith('the wheel turns')).toBe(true);
    expect(musicVideoShotModelInput({}, { ...scene, prompt: '' }, { asTyped: true }).prompt.startsWith('a cart on the pier')).toBe(true);
  });
});
