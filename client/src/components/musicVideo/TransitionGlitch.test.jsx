import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TransitionGlitch from './TransitionGlitch.jsx';

// The glitch drawing itself is covered with the render's recipes; here it only has to run.
vi.mock('../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

// Uniquely catches the animatic mounting a glitch layer over a storyboard with no
// transitions, or failing to mount one when a shot sets one.
describe('TransitionGlitch', () => {
  const props = { figureRef: createRef(), audioRef: createRef(), time: 0, endSec: 8, fps: 24 };
  it('gives the outgoing camera effect priority over an incoming wipe until the shot turns it off', () => {
    const camera = { id: 'deck', cuts: { transitionOut: 'sync-fold' } };
    const outgoing = { sceneId: 'a', startSec: 0, shotSheet: { cameraId: camera.id } };
    const incoming = { sceneId: 'b', startSec: 4, wipeIn: { style: 'sync-roll' } };
    const stage = (shot) => <TransitionGlitch {...props} scenes={[shot, incoming]} cameras={[camera]} />;
    const { rerender } = render(stage(outgoing));
    expect(screen.getByTestId('animatic-glitch')).toBeInTheDocument();
    expect(screen.queryByTestId('animatic-wipe')).toBeNull();
    rerender(stage({ ...outgoing, transitionOut: null }));
    expect(screen.queryByTestId('animatic-glitch')).toBeNull();
    expect(screen.getByTestId('animatic-wipe')).toBeInTheDocument();
  });

  it('mounts its canvas only when a shot sets a transition, hidden off the glitched frames', () => {
    const { rerender } = render(<TransitionGlitch {...props} scenes={[{ sceneId: 'a', startSec: 0 }, { sceneId: 'b', startSec: 4 }]} />);
    expect(screen.queryByTestId('animatic-glitch')).toBeNull();
    rerender(<TransitionGlitch {...props} scenes={[{ sceneId: 'a', startSec: 0, transitionOut: 'channel-change' }, { sceneId: 'b', startSec: 4 }]} />);
    expect(screen.getByTestId('animatic-glitch').style.visibility).toBe('hidden');
  });

  // Uniquely catches a glitch over a seeking clip painting the shot's still: a reversed clip seeks on every frame,
  // and its still is the shot's last picture, so a light leak flashed the end of the shot into it.
  it('keeps its last frame while the clip is seeking instead of painting the still', () => {
    const figure = document.createElement('div');
    const still = document.createElement('img');
    still.dataset.shown = 'true';
    Object.defineProperties(still, { complete: { value: true }, naturalWidth: { value: 16 }, naturalHeight: { value: 9 } });
    const clip = document.createElement('video');
    clip.dataset.ready = 'true';
    let seeking = false;
    Object.defineProperties(clip, { seeking: { get: () => seeking }, readyState: { get: () => (seeking ? 1 : 4) }, videoWidth: { value: 16 }, videoHeight: { value: 9 } });
    figure.append(still, clip);
    const drawn = [];
    const ctx = { fillStyle: '', fillRect() {}, drawImage: (el) => drawn.push(el) };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const audio = { paused: true, currentTime: 1, addEventListener() {}, removeEventListener() {} };
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 4, glitches: [{ atSec: 1, style: 'light-leak' }] }];
    const glitchAt = (time) => <TransitionGlitch figureRef={{ current: figure }} audioRef={{ current: audio }} time={time} endSec={4} fps={24} scenes={scenes} />;
    const { rerender } = render(glitchAt(1));
    const canvas = screen.getByTestId('animatic-glitch');
    expect(canvas.style.visibility).toBe('visible');
    expect(drawn).toContain(clip);

    seeking = true;
    drawn.length = 0;
    audio.currentTime = 1 + 1 / 24;
    rerender(glitchAt(audio.currentTime));
    expect(drawn).toEqual([]);
    expect(canvas.style.visibility).toBe('visible');
    vi.restoreAllMocks();
  });

  it('bounds the long edge of a portrait treatment and only reuses an unchanged decoded frame', () => {
    const figure = document.createElement('div');
    const clip = document.createElement('video');
    clip.dataset.ready = 'true';
    Object.defineProperties(clip, { readyState: { value: 4 }, videoWidth: { value: 1080 }, videoHeight: { value: 1920 } });
    figure.append(clip);
    const drawImage = vi.fn();
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, drawImage });
    const bounds = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1080, height: 1920 });
    try {
      const scenes = [{ sceneId: 'a', startSec: 0, endSec: 4, glitches: [{ atSec: 0, style: 'signal-tune', wholeShot: true }] }];
      const stage = time => <TransitionGlitch figureRef={{ current: figure }} time={time} endSec={4} fps={24} scenes={scenes} />;
      const { rerender } = render(stage(0.1));
      const canvas = screen.getByTestId('animatic-glitch');
      expect([canvas.width, canvas.height]).toEqual([540, 960]);
      expect(context).toHaveBeenCalledWith('2d', { willReadFrequently: true });
      rerender(stage(0.105));
      expect(drawImage).toHaveBeenCalledTimes(1);
      clip.currentTime = 1;
      rerender(stage(0.105));
      expect(drawImage).toHaveBeenCalledTimes(2);
      rerender(stage(0.2));
      expect(drawImage).toHaveBeenCalledTimes(3);
    } finally {
      context.mockRestore();
      bounds.mockRestore();
    }
  });

  // Uniquely catches the glitch redrawing a mirrored shot unflipped: drawImage ignores the CSS flip the animatic puts on the shot.
  it.each([[true, 1], [false, 0]])('flips the drawn clip for a mirrored shot only (mirror %s)', (mirror, flips) => {
    const figure = document.createElement('div');
    const clip = document.createElement('video');
    clip.dataset.ready = 'true';
    if (mirror) clip.style.transform = 'scaleX(-1)';
    Object.defineProperties(clip, { seeking: { value: false }, readyState: { value: 4 }, videoWidth: { value: 16 }, videoHeight: { value: 9 } });
    figure.append(clip);
    const calls = [];
    const ctx = {
      fillStyle: '', fillRect() {}, save: () => calls.push('save'), restore: () => calls.push('restore'),
      translate: (x) => calls.push(`translate:${x}`), scale: (x) => calls.push(`scale:${x}`), drawImage: () => calls.push('draw'),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const audio = { paused: true, currentTime: 1, addEventListener() {}, removeEventListener() {} };
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 4, mirror, glitches: [{ atSec: 1, style: 'light-leak' }] }];
    render(<TransitionGlitch figureRef={{ current: figure }} audioRef={{ current: audio }} time={1} endSec={4} fps={24} scenes={scenes} />);
    expect(calls.filter((c) => c === 'scale:-1')).toHaveLength(flips);
    if (mirror) expect(calls).toEqual(['save', 'translate:320', 'scale:-1', 'draw', 'restore']);
    vi.restoreAllMocks();
  });
});
