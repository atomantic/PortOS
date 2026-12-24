/**
 * A place model from straight above with its meters marked, so an agent reads off where the water,
 * the rocks and the open ground are instead of guessing. Drawn over the model's review picture, whose
 * camera is orthographic (blenderModels/reviewCameras.js): one scale holds for the whole picture.
 * Made when first asked for and kept beside that picture, so a new review drops it.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite } from '../../lib/fileCore.js';

const LONG_SIDE_PX = 1400;
// White around the picture for the numbers: left and below, then above and right, where only half a number sticks out.
const EDGE_PX = 56;
const RIM_PX = 20;
const MOST_LINES = 14;

/** The meters from one line to the next: 1, 2 or 5 times a power of ten, with at most MOST_LINES of them across `span`. */
export function mapStep(span) {
  const power = 10 ** Math.floor(Math.log10(span / MOST_LINES));
  return [1, 2, 5, 10].map((times) => times * power).find((step) => span / step <= MOST_LINES);
}

/** Every line's meters across `span`, which is centered on 0. */
const lines = (span, step) => {
  const each = Math.floor(span / 2 / step + 1e-6);
  return Array.from({ length: 2 * each + 1 }, (_, i) => Number(((i - each) * step).toFixed(6)));
};

function gridSvg({ width, height, size, step }) {
  const [left, top] = [EDGE_PX, RIM_PX];
  const px = (meters, span, length) => (meters / span + 0.5) * length;
  const rule = (x1, y1, x2, y2, main) => ['#ffffff', '#000000'].map((color, i) => (
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-opacity="${main ? 0.9 : 0.45}" stroke-width="${(main ? 5 : 3) - 2 * i}"/>`)).join('');
  const word = (x, y, text, anchor) => `<text x="${x}" y="${y}" text-anchor="${anchor}">${text}</text>`;
  const across = lines(size.x, step).map((m) => {
    const x = left + px(m, size.x, width);
    return rule(x, top, x, top + height, m === 0) + word(x, top + height + 24, m === 0 ? 'X 0' : m, 'middle');
  });
  const up = lines(size.y, step).map((m) => {
    const y = top + height - px(m, size.y, height);
    return rule(left, y, left + width, y, m === 0) + word(left - 8, y + 6, m === 0 ? 'Y 0' : m, 'end');
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width + EDGE_PX + RIM_PX}" height="${height + EDGE_PX + RIM_PX}" font-family="Helvetica, Arial, sans-serif" font-size="18" font-weight="bold">${[...across, ...up].join('')}</svg>`;
}

/** The map as a PNG: `picture` is the place from above, `review` how it was taken, `size` its meters in the scene. */
export async function drawPlaceMap({ picture, review, size, step }) {
  const { default: sharp } = await import('sharp');
  const perMeter = review.imageSize / review.views.find((view) => view.id === 'top').orthoScale;
  const crop = { width: Math.round(review.sizeMeters.x * perMeter), height: Math.round(review.sizeMeters.y * perMeter) };
  const zoom = LONG_SIDE_PX / Math.max(crop.width, crop.height);
  const [width, height] = [Math.round(crop.width * zoom), Math.round(crop.height * zoom)];
  const place = await sharp(picture)
    .extract({ left: Math.round((review.imageSize - crop.width) / 2), top: Math.round((review.imageSize - crop.height) / 2), ...crop })
    .resize(width, height, { fit: 'fill' }).toBuffer();
  return sharp({ create: { width: width + EDGE_PX + RIM_PX, height: height + EDGE_PX + RIM_PX, channels: 3, background: '#ffffff' } })
    .composite([{ input: place, left: EDGE_PX, top: RIM_PX }, { input: Buffer.from(gridSvg({ width, height, size, step })), left: 0, top: 0 }])
    .png().toBuffer();
}

/**
 * The map of one build of a place model that is `size` meters wide (x) and deep (y) in the scene, as an image
 * for a prompt; null when PortOS has no picture of that build from above.
 */
export async function placeMap(modelId, buildId, size) {
  const { resolveBlenderModelReviewFile } = await import('../blenderModels/review.js');
  const [top, about] = await Promise.all(['top-textured.png', 'review.json'].map((name) => resolveBlenderModelReviewFile(modelId, buildId, name).catch(() => null)));
  if (!top || !about) return null;
  const step = mapStep(Math.max(size.x, size.y));
  const path = join(dirname(top.absolute), 'map.png');
  await atomicWrite(path, await drawPlaceMap({ picture: top.absolute, review: JSON.parse(await readFile(about.absolute, 'utf8')), size, step }));
  return { label: `map of the place from above: X to the right, Y up, a line every ${step} m`, path };
}
