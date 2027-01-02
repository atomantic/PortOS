// Match the timeline encoder's crop position in Film and Video Timeline previews.

import { isTimelineCrop } from '../../../server/lib/video/videoTimelineConstraints.js';

// CSS flips a fitted element; FFmpeg flips the source before cropping.
export function pictureCropStyle(crop, mirrored) {
  if (!isTimelineCrop(crop)) return undefined;
  return { objectFit: 'cover', objectPosition: `${mirrored ? 100 - crop.x : crop.x}% ${crop.y}%` };
}

/** A video element has its picture at the place asked for. */
export const hasFrame = (video) => video.readyState >= 2 && !video.seeking;
