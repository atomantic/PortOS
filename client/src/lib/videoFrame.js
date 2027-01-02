// Match the timeline encoder's crop, zoom and mirror in Film and Video Timeline previews.

import { framingAt, normalizeCrop } from '../../../server/lib/film/filmFrame.js';

const FLIP = 'scaleX(-1)';
const STYLE_KEYS = ['objectFit', 'objectPosition', 'transform', 'transformOrigin'];
/** How far the element's own picture is enlarged, for an overlay that repaints it: a canvas copy has no CSS transform. */
export const PICTURE_ZOOM = '--picture-zoom';
const percent = (value) => `${Math.round(value * 1e4) / 1e4}%`;

/**
 * The style that shows a picture as the export frames it, `progress` (0 to 1) of the way through its shot. It holds the
 * mirror too. The element must fill its box, and the box must clip it.
 */
export function pictureCropStyle(crop, mirrored, progress = 0) {
  const window = normalizeCrop(crop);
  if (!window) return { transform: mirrored ? FLIP : undefined };
  const { x, y, zoom } = framingAt(window, progress);
  // CSS flips a fitted element; FFmpeg flips the source before cropping.
  const objectPosition = `${percent(mirrored ? 100 - x : x)} ${percent(y)}`;
  if (zoom === 1) return { objectFit: 'cover', objectPosition, transform: mirrored ? FLIP : undefined };
  return {
    objectFit: 'cover', objectPosition,
    // Enlarging about the same percentages crops the rest as the export does. The shift turns the flip about that point
    // into one about the middle of the box.
    transformOrigin: objectPosition,
    transform: mirrored ? `translateX(${percent(2 * x - 100)}) ${FLIP} scale(${zoom})` : `scale(${zoom})`,
    [PICTURE_ZOOM]: zoom,
  };
}

/** Put a `pictureCropStyle` on an element that React does not draw again on every frame. */
export function applyPictureStyle(element, style) {
  for (const key of STYLE_KEYS) element.style[key] = style[key] ?? '';
  element.style.setProperty(PICTURE_ZOOM, style[PICTURE_ZOOM] ?? '');
}

/** How far film time `t` is through `shot`, for `pictureCropStyle`. */
export const shotProgress = (shot, t) => (t - shot.startSec) / (shot.endSec - shot.startSec);

/** A video element has its picture at the place asked for. */
export const hasFrame = (video) => video.readyState >= 2 && !video.seeking;
