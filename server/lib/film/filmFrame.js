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

/** Percentages position the visible window after mirroring. Fitting a shot overrides a project crop. */
export function shotCrop(frame, shot) {
  const framing = shot?.framing;
  if (framing?.fit === 'crop') return { x: framing.x, y: framing.y };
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
