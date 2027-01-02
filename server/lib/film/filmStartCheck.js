// Film start check (#27727): what decides how a shot's clip head and start still look, shared by the server check and the panel's stale test.

import { filmDefaultTake } from './filmScript.js';
import { framingAt, normalizeFrame, shotCrop } from './filmFrame.js';
import { cleanShotFinishing } from './shotFinishing.js';
import { timelinePictureFields } from '../video/videoTimelineConstraints.js';

/**
 * The inputs of one shot's comparison under its finishing entry, or null when the cut plays no clip for it (a
 * provisional shot, or one whose default take is a still or nothing). `still` is the start still a clip renders from.
 */
export function filmStartInputs(shot, finishing) {
  const take = shot?.estimated ? null : filmDefaultTake(shot);
  if (!take?.video) return null;
  const settings = cleanShotFinishing(finishing?.shots?.[shot.sceneId]) ?? {};
  const { clipStartSec = 0, speedFps = 0, reverse = false, mirror, keptStart = null } = settings;
  const crop = shotCrop(finishing?.frame, settings);
  return {
    clip: take.filename,
    still: filmDefaultTake(shot, { kind: 'still' })?.filename ?? null,
    aspect: normalizeFrame(finishing?.frame).aspect,
    // Only the first picture is compared, so where a moving crop goes does not matter here.
    picture: timelinePictureFields({ mirror, crop: crop && framingAt(crop, 0) }),
    clipStartSec, speedFps, reverse,
    keptStart,
    // The shot's length only moves the first picture when the window plays from its far end.
    lengthSec: reverse ? Math.round((shot.endSec - shot.startSec) * 1000) / 1000 : null,
  };
}

/** Changes whenever the take, still, head trim, speed, reverse or framing does; `keptStart` is the director's answer, not an input. */
export const filmStartSignature = ({ keptStart: _answer, ...inputs }) => JSON.stringify(Object.values(inputs));
