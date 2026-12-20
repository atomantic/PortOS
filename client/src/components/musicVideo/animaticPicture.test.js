import { describe, expect, it } from 'vitest';
import { drawFigurePicture, isMirroredPicture } from './animaticPicture.js';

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
