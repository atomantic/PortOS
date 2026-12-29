// A film's frame format: the aspect and height every shot, still and prepared cut is made at.
// Shared by the server (validation, cut canvas) and the client (Film editor, generate handoff).

export const FRAME_ASPECTS = Object.freeze(['16:9', '2.39:1', '1.85:1', '4:3', '1:1', '9:16']);
export const FRAME_HEIGHTS = Object.freeze([720, 1080, 2160]);
export const DEFAULT_FRAME = Object.freeze({ aspect: '16:9', height: 1080 });

const RATIOS = { '16:9': 16 / 9, '2.39:1': 2.39, '1.85:1': 1.85, '4:3': 4 / 3, '1:1': 1, '9:16': 9 / 16 };

/** Width/height ratio of a frame aspect; 16:9 for anything unknown. */
export const frameRatio = (aspect) => RATIOS[aspect] ?? RATIOS['16:9'];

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

/** A draft's frame, with an absent or invalid field read as the default (16:9 at 1080). */
export function normalizeFrame(frame) {
  const aspect = FRAME_ASPECTS.includes(frame?.aspect) ? frame.aspect : DEFAULT_FRAME.aspect;
  const height = FRAME_HEIGHTS.includes(frame?.height) ? frame.height : DEFAULT_FRAME.height;
  return { aspect, height };
}

export const isDefaultFrame = (frame) => {
  const { aspect, height } = normalizeFrame(frame);
  return aspect === DEFAULT_FRAME.aspect && height === DEFAULT_FRAME.height;
};

/** Pixel size of the frame. Width is rounded to an even number, as video encoders require. */
export function frameSize(frame) {
  const { aspect, height } = normalizeFrame(frame);
  return { width: Math.round((height * frameRatio(aspect)) / 2) * 2, height };
}
