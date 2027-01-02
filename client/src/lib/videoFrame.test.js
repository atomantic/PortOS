// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { framingAt } from '../../../server/lib/film/filmFrame.js';
import { pictureCropStyle } from './videoFrame.js';

const numbers = (text) => (text ?? '').match(/-?\d+(\.\d+)?(?=%)/g).map((value) => Number(value) / 100);

/**
 * The part of the take, as [left edge, width], that a box 1 wide shows with `style`. `covered` is the fitted picture's
 * own width. `mirrored` gives the part in the flipped take, where the export crops.
 */
function visiblePart(style, covered, mirrored) {
  const [position] = numbers(style.objectPosition);
  const [origin] = style.transformOrigin ? numbers(style.transformOrigin) : [0.5];
  const shift = style.transform?.includes('translateX') ? numbers(style.transform)[0] : 0;
  const scale = (style.transform?.includes('scaleX(-1)') ? -1 : 1) * (style['--picture-zoom'] ?? 1);
  const inTake = (edge) => {
    const unscaled = origin + (edge - shift - origin) / scale;
    const at = (unscaled - (1 - covered) * position) / covered;
    return mirrored ? 1 - at : at;
  };
  return [inTake(0), inTake(1) - inTake(0)];
}

describe('pictureCropStyle', () => {
  it('leaves a picture without a crop or a zoom as it was before a zoom existed', () => {
    expect(pictureCropStyle(undefined, false)).toEqual({ transform: undefined });
    expect(pictureCropStyle(undefined, true)).toEqual({ transform: 'scaleX(-1)' });
    expect(pictureCropStyle({ x: 20, y: 70 }, false, 0.5)).toEqual({ objectFit: 'cover', objectPosition: '20% 70%', transform: undefined });
    expect(pictureCropStyle({ x: 20, y: 70 }, true)).toEqual({ objectFit: 'cover', objectPosition: '80% 70%', transform: 'scaleX(-1)' });
  });

  // The export crops `x` percent of what the window leaves out, from the left of the flipped take.
  it.each([
    [{ x: 50, y: 50, zoom: 2 }, 1], [{ x: 20, y: 50, zoom: 2 }, 1], [{ x: 0, y: 50, zoom: 1.3 }, 1.5], [{ x: 85, y: 50 }, 1.5],
  ])('shows the part of the take that the export crops: %o of a take %s times as wide', (crop, covered) => {
    const width = 1 / (covered * (crop.zoom ?? 1));
    for (const mirrored of [false, true]) {
      const [left, shown] = visiblePart(pictureCropStyle(crop, mirrored), covered, mirrored);
      expect(shown).toBeCloseTo(width, 5);
      expect(left).toBeCloseTo((crop.x / 100) * (1 - width), 5);
    }
  });

  it('is where framingAt says at each moment of a move', () => {
    const crop = { x: 50, y: 50, to: { x: 20, y: 70, zoom: 1.5 } };
    for (const progress of [0, 0.25, 0.5, 1]) {
      expect(pictureCropStyle(crop, true, progress)).toEqual(pictureCropStyle(framingAt(crop, progress), true));
    }
    expect(pictureCropStyle(crop, false, 1)).toMatchObject({ objectPosition: '20% 70%', transformOrigin: '20% 70%', transform: 'scale(1.5)' });
  });
});
