// Film output, optional widescreen acquisition and per-shot viewport shared by preview and render.

export const FRAME_ASPECTS = Object.freeze(['16:9', '2.39:1', '1.85:1', '4:3', '1:1', '9:16']);
export const FRAME_HEIGHTS = Object.freeze([720, 1080, 2160]);
// Earlier 9:16 drafts measured the long side in 720/1080/2160. Keep those sizes readable.
export const PORTRAIT_HEIGHTS = Object.freeze([1280, 1920, 3840]);
export const DEFAULT_FRAME = Object.freeze({ aspect: '16:9', height: 1080 });
/** The frame rate of a film, whatever rate its takes have. */
export const FILM_FPS = 24;

const RATIOS = { '16:9': 16 / 9, '2.39:1': 2.39, '1.85:1': 1.85, '4:3': 4 / 3, '1:1': 1, '9:16': 9 / 16 };

/** Width/height ratio of a frame aspect, or of a canvas that gives its ratio as a number; 16:9 for anything unknown. */
export const frameRatio = (aspect) => (Number.isFinite(aspect) && aspect > 0 ? aspect : RATIOS[aspect] ?? RATIOS['16:9']);

/** Match measured pixels to a frame preset. Some generators round to blocks (e.g. 1104×816 for 4:3). */
export function filmSourceAspect(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  const ratio = width / height;
  let best = 'other';
  let tolerance = 0.02;
  for (const aspect of FRAME_ASPECTS) {
    const difference = Math.abs(ratio / frameRatio(aspect) - 1);
    if (difference <= tolerance) {
      best = aspect;
      tolerance = difference;
    }
  }
  return best;
}

export const validFrameHeight = (aspect, height) =>
  FRAME_HEIGHTS.includes(height) || (aspect === '9:16' && PORTRAIT_HEIGHTS.includes(height));

/** A draft's output frame. An absent source follows the output and an absent fit keeps the whole take. */
export function normalizeFrame(frame) {
  const aspect = FRAME_ASPECTS.includes(frame?.aspect) ? frame.aspect : DEFAULT_FRAME.aspect;
  const height = validFrameHeight(aspect, frame?.height) ? frame.height : DEFAULT_FRAME.height;
  return {
    aspect, height,
    ...(frame?.sourceAspect === '16:9' ? { sourceAspect: '16:9' } : {}),
    ...(frame?.fit === 'crop' ? { fit: 'crop' } : {}),
  };
}

export const isDefaultFrame = (frame) => {
  const { aspect, height, sourceAspect, fit } = normalizeFrame(frame);
  return aspect === DEFAULT_FRAME.aspect && height === DEFAULT_FRAME.height && !sourceAspect && !fit;
};

const landscapeHeight = height => FRAME_HEIGHTS[PORTRAIT_HEIGHTS.indexOf(height)] ?? height;

/** Switching orientations chooses the same resolution tier, leaving existing drafts untouched on load. */
export function changeFrameAspect(frame, aspect) {
  const height = landscapeHeight(frame.height);
  return { ...frame, aspect, height: aspect === '9:16' ? PORTRAIT_HEIGHTS[FRAME_HEIGHTS.indexOf(height)] : height };
}

/** New camera pictures can stay wide even when the cut is vertical. Titles use the output frame. */
export function generationFrame(frame) {
  const { aspect, height, sourceAspect } = normalizeFrame(frame);
  return sourceAspect ? { aspect: sourceAspect, height: landscapeHeight(height) } : { aspect, height };
}

/** How far a crop can enlarge the picture: 1 is the largest window of the output's shape, 2 shows half its width. */
export const FRAMING_ZOOM = Object.freeze({ min: 1, max: 3 });
// The soft curve is flat at its ends, so a shorter part of it has no slope left to measure.
export const MIN_MOVE_PART = 1e-6;

const isPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const framingPoint = point => (isPercent(point?.x) && isPercent(point?.y)
  ? { x: point.x, y: point.y, zoom: Number.isFinite(point.zoom) ? Math.min(FRAMING_ZOOM.max, Math.max(FRAMING_ZOOM.min, point.zoom)) : 1 } : null);

/**
 * A crop's valid fields, or null without a position: `{ x, y, zoom?, to?, part? }`. `x` and `y` are the percent of the spare
 * picture left out on the left and top, after mirroring. With `to` the frame moves there over the shot. `part` is the
 * stretch of a longer move that this shot plays, `{ from, to }` of 0 to 1, which a split sets (`splitFraming`).
 */
export function normalizeCrop(crop) {
  const start = framingPoint(crop);
  if (!start) return null;
  const { x, y, zoom } = start;
  const to = framingPoint(crop.to);
  const { from, to: end } = crop.part ?? {};
  const partial = to && from >= 0 && end <= 1 && end - from >= MIN_MOVE_PART && (from > 0 || end < 1);
  return { x, y, ...(zoom > 1 ? { zoom } : {}), ...(to ? { to } : {}), ...(partial ? { part: { from, to: end } } : {}) };
}

/** Whether the frame moves during the shot. */
export const isMovingCrop = crop => Boolean(crop?.to)
  && (crop.to.x !== crop.x || crop.to.y !== crop.y || crop.to.zoom !== (crop.zoom ?? 1));

// The soft start and end of a move: no speed at 0 and at 1.
const soft = s => s * s * (3 - 2 * s);

/** A move's stretch of the soft curve: `{ from, to }` and the curve's own values there. */
export function framingCurve({ part } = {}) {
  const { from = 0, to = 1 } = part ?? {};
  return { from, to, first: soft(from), last: soft(to) };
}

/**
 * Where the frame stands `progress` (0 to 1) of the way through its shot in film time: `{ x, y, zoom }`. Before the
 * shot and after it, as in a dissolve, the frame rests on its first and last position.
 */
export function framingAt(crop, progress) {
  const { x, y, zoom = 1, to } = crop;
  if (!to) return { x, y, zoom };
  const curve = framingCurve(crop);
  // A shot without a length has no progress (NaN) and shows its start.
  const at = progress > 0 ? Math.min(1, progress) : 0;
  const share = (soft(curve.from + (curve.to - curve.from) * at) - curve.first) / (curve.last - curve.first);
  const between = (a, b) => a + (b - a) * share;
  return { x: between(x, to.x), y: between(y, to.y), zoom: between(zoom, to.zoom) };
}

const MOVE_KEYS = ['x', 'y', 'zoom'];
// Far finer than a pixel of an 8K picture, and short in a saved file.
const roundPart = value => Math.round(value * 1e6) / 1e6;
const samePlace = (a, b) => MOVE_KEYS.every(key => Math.abs(a[key] - b[key]) < 1e-3);

/** The framings (or crops) of the two halves of a shot split `share` (0 to 1) into it. Together they make the same move. */
export function splitFraming(framing, share) {
  if (!framing?.to) return [framing, framing];
  const { from, to } = framing.part ?? { from: 0, to: 1 };
  const cut = roundPart(from + (to - from) * share);
  const at = framingAt(framing, share);
  const middle = Object.fromEntries(MOVE_KEYS.map(key => [key, roundPart(at[key])]));
  return [
    { ...framing, to: middle, part: { from, to: cut } },
    { ...framing, ...middle, part: { from: cut, to } },
  ];
}

/**
 * One move for two joined shots, the opposite of `splitFraming`, or null when they are not one: both move, the second
 * starts where the first ends, and neither turns back.
 */
export function joinFraming(first, second) {
  if (!first?.to || !second?.to) return null;
  const middle = { zoom: 1, ...second };
  if (!samePlace(first.to, middle)) return null;
  const { part, ...start } = first;
  const whole = { ...start, to: second.to };
  if (part && second.part && Math.abs(part.to - second.part.from) < 1e-3) {
    const { from } = part;
    const { to } = second.part;
    const joined = { ...whole, part: { from, to } };
    if (samePlace(framingAt(joined, (part.to - from) / (to - from)), middle)) return joined;
  }
  const turnsBack = MOVE_KEYS.some(key => (first.to[key] - (first[key] ?? 1)) * (second.to[key] - middle[key]) < 0);
  return turnsBack ? null : whole;
}

/**
 * `shots` after `cuts` moved: the two halves of one split move stay that move, split at the new cut. Every other move runs over
 * its own shot, whatever its length. A cut is `{ shotId, lengthSec, previous: { shotId, lengthSec } }`, with the new lengths.
 */
export const rolledFramings = (shots, cuts) => cuts.reduce((next, { shotId, lengthSec, previous }) => {
  const [first, second] = [next[previous.shotId], next[shotId]];
  const whole = first?.framing?.part && second?.framing?.part ? joinFraming(first.framing, second.framing) : null;
  if (!whole?.part) return next;
  const [before, after] = splitFraming(whole, previous.lengthSec / (previous.lengthSec + lengthSec));
  return { ...next, [previous.shotId]: { ...first, framing: before }, [shotId]: { ...second, framing: after } };
}, shots);

/** Percentages position the visible window after mirroring. Fitting a shot overrides a project crop. */
export function shotCrop(frame, shot) {
  const framing = shot?.framing;
  if (framing?.fit === 'crop') return normalizeCrop(framing);
  return framing?.fit !== 'fit' && frame?.fit === 'crop' ? { x: 50, y: 50 } : null;
}

/** A canvas size cannot identify which part of the source a cropped cut includes. */
export const hasFilmCrop = finishing => finishing?.frame?.fit === 'crop'
  || Object.values(finishing?.shots ?? {}).some(shot => shot?.framing?.fit === 'crop');

/** Pixel size of the frame. Width is rounded to an even number, as video encoders require. */
export function frameSize(frame) {
  const { aspect, height } = normalizeFrame(frame);
  return { width: Math.round((height * frameRatio(aspect)) / 2) * 2, height };
}
