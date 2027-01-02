/** Adds the displayed `width` and `height` of its picture to a sketch, so a wall of sketches holds the right space before one loads. */
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { safeUnder } from '../../lib/pathContainment.js';
import { PATHS } from '../../lib/paths.js';
import { PICTURE_SIZE_CONCURRENCY, pictureSize } from '../moodBoard/pinSizes.js';

// A clip has its poster's shape.
function picturePath(mediaKey) {
  const [, type, ref] = /^(image|video):(.+)$/.exec(mediaKey ?? '') ?? [];
  if (!type) return null;
  return type === 'image' ? safeUnder(PATHS.images, ref) : safeUnder(PATHS.videoThumbnails, `${ref}.jpg`);
}

export const withPictureSizes = (sketches) => mapWithConcurrency(sketches, PICTURE_SIZE_CONCURRENCY, async (sketch) => {
  const path = picturePath(sketch.media_key);
  const size = path && await pictureSize(path);
  return size ? { ...sketch, width: size.width, height: size.height } : sketch;
});
