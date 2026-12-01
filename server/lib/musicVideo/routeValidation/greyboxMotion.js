/** Shot-local greybox motion render request validation. */

import { z } from '../../schema/index.js';
import { MUSIC_VIDEO_ASPECT_RATIOS } from '../musicVideoValidation.js';
import { MOTION_GUIDE_FPS, MOTION_GUIDE_MAX_DURATION, MOTION_GUIDE_MIN_DURATION } from '../musicVideoGreyboxMotion.js';

const id = z.string().min(1).max(128);
const coord = z.number().min(-1000).max(1000);

export const greyboxMotionRequestSchema = z.strictObject({
  subjectId: id,
  placeRevision: z.string().regex(/^[a-f0-9]{64}$/),
  aspect: z.enum(MUSIC_VIDEO_ASPECT_RATIOS),
  startShotId: id,
  endShotId: id,
  durationSec: z.number().min(MOTION_GUIDE_MIN_DURATION).max(MOTION_GUIDE_MAX_DURATION),
  fps: z.number().int().min(12).max(30).default(MOTION_GUIDE_FPS),
  anchorTrack: z.strictObject({
    anchorId: id,
    endPosition: z.tuple([coord, coord, coord]),
    endFacingDegrees: z.number().min(-360).max(360),
  }).optional(),
});
