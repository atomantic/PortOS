import { describe, expect, it, vi } from 'vitest';
import { applyPictureStyle, pictureCropStyle } from '../../lib/videoFrame.js';
import { copyVideoFrame } from '../../lib/videoFrameCopy.js';
import { drawFigurePicture, drawFitted, isMirroredPicture } from './animaticPicture.js';

vi.mock('../../lib/videoFrameCopy.js', () => ({ copyVideoFrame: vi.fn(() => null) }));

const recorder = () => {
  const calls = [];
  return {
    calls,
    ctx: {
      globalAlpha: 1, save: () => calls.push('save'), restore: () => calls.push('restore'),
      translate: (x, y) => calls.push(`translate:${x},${y}`), scale: (x, y) => calls.push(`scale:${x},${y}`), rotate() {},
      drawImage: () => calls.push('draw'),
    },
  };
};

const readyImg = (parent) => {
  const img = document.createElement('img');
  img.dataset.shown = 'true';
  Object.defineProperties(img, { complete: { value: true }, naturalWidth: { value: 16 }, naturalHeight: { value: 9 } });
  parent.append(img);
  return img;
};

describe('isMirroredPicture', () => {
  // Uniquely catches a flip on a wrapper (the still) or on the element (the clip) going unseen, or two flips cancelling wrongly.
  it('sees a flip on the element or a wrapper, and two flips cancel', () => {
    const wrap = document.createElement('div');
    const inner = document.createElement('div');
    const img = document.createElement('img');
    wrap.append(inner);
    inner.append(img);
    expect(isMirroredPicture(img)).toBe(false);
    wrap.style.transform = 'scaleX(-1)';
    expect(isMirroredPicture(img)).toBe(true);
    img.style.transform = 'scaleX(-1)';
    expect(isMirroredPicture(img)).toBe(false);
  });
});

describe('drawFigurePicture', () => {
  // Uniquely catches the glitch and wipe overlays redrawing a mirrored shot unflipped, since drawImage ignores the CSS flip.
  it('flips a mirrored still about the frame centre and leaves an unmirrored one alone', () => {
    const figure = document.createElement('div');
    const wrap = document.createElement('div');
    figure.append(wrap);
    readyImg(wrap);
    const plain = recorder();
    expect(drawFigurePicture(plain.ctx, figure, 320, 180)).toBe(true);
    expect(plain.calls).toEqual(['draw']);

    wrap.style.transform = 'scaleX(-1)';
    const flipped = recorder();
    expect(drawFigurePicture(flipped.ctx, figure, 320, 180)).toBe(true);
    expect(flipped.calls).toEqual(['save', 'translate:320,0', 'scale:-1,1', 'draw', 'restore']);
  });

  it('leaves the bars of a fitted clip empty even when a cropped next still is ready', () => {
    const figure = document.createElement('div');
    const clip = document.createElement('video');
    clip.dataset.ready = 'true';
    clip.style.objectFit = 'contain';
    Object.defineProperties(clip, { readyState: { value: 4 }, videoWidth: { value: 16 }, videoHeight: { value: 9 } });
    figure.append(clip);
    const preload = readyImg(figure);
    delete preload.dataset.shown;
    preload.style.objectFit = 'cover';
    preload.setAttribute('aria-hidden', 'true');
    const draws = [];
    document.body.append(figure);
    drawFigurePicture({ drawImage: (...args) => draws.push(args) }, figure, 180, 320);
    figure.remove();
    expect(draws).toEqual([[clip, 0, 109.375, 180, 101.25]]);
  });

  // PreviewVideo covers a paused clip with Save frame's `drawImage` copy (#11630), which is darker than the clip in Chrome.
  it('copies a clip with its colors on screen, and a paused one of Music Video as Save frame does', () => {
    const copy = document.createElement('canvas');
    copyVideoFrame.mockReturnValue(copy);
    const figure = document.createElement('div');
    const clip = document.createElement('video');
    clip.dataset.ready = 'true';
    Object.defineProperties(clip, { readyState: { value: 4 }, videoWidth: { value: 16 }, videoHeight: { value: 9 } });
    figure.append(clip);
    const source = (asSaved) => {
      const drawImage = vi.fn();
      drawFigurePicture({ drawImage }, figure, 320, 180, asSaved);
      return drawImage.mock.lastCall[0];
    };
    expect(source()).toBe(copy);
    clip.dataset.previewVideo = 'true';
    expect(source()).toBe(copy);
    expect(source(true)).toBe(clip);
    clip.style.visibility = 'hidden';
    expect(source()).toBe(clip);
    copyVideoFrame.mockReturnValue(null);
  });

  it('keeps the exact visible region when a glitch samples an off-center crop', () => {
    const figure = document.createElement('div');
    const clip = readyImg(figure);
    clip.style.objectFit = 'cover';
    clip.style.objectPosition = '25% 50%';
    const draws = [];
    document.body.append(figure);
    drawFigurePicture({ drawImage: (...args) => draws.push(args) }, figure, 240, 180);
    figure.remove();
    expect(draws).toEqual([[clip, -20, 0, 320, 180]]);
  });

  it('flips a mirrored shot\'s laid-out photo stack', () => {
    const figure = document.createElement('div');
    const stack = document.createElement('div');
    stack.dataset.photoStack = '';
    stack.style.transform = 'scaleX(-1)';
    const img = readyImg(stack);
    img.dataset.layout = '0,0,1,0,1';
    figure.append(stack);
    const { ctx, calls } = recorder();
    expect(drawFigurePicture(ctx, figure, 320, 180)).toBe(true);
    expect(calls.slice(0, 3)).toEqual(['save', 'translate:320,0', 'scale:-1,1']);
    expect(calls).toContain('draw');
  });
});

describe('drawFitted of a zoomed Film crop (#28325)', () => {
  // Uniquely catches an effect that repaints the shot at its size before the zoom, or unflipped.
  it('draws the same part of the take as the picture under the effect shows', () => {
    const img = document.createElement('img');
    Object.defineProperties(img, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
    document.body.append(img);
    const drawn = (mirrored) => {
      applyPictureStyle(img, pictureCropStyle({ x: 20, y: 50, zoom: 2 }, mirrored));
      const ctx = { save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(), drawImage: vi.fn() };
      drawFitted(ctx, img, 320, 180);
      return [ctx.drawImage.mock.calls[0].slice(1), ctx.scale.mock.calls];
    };
    expect(drawn(false)).toEqual([[-64, -90, 640, 360], []]);
    expect(drawn(true)).toEqual([[-256, -90, 640, 360], [[-1, 1]]]);
    img.remove();
  });
});
