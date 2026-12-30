/** Request schemas for Fit music to cut on the Video Timeline. */
import { z } from './schema/index.js';
import { MUSIC_FIT_FADE } from './musicFitJoin.js';
import { AUDIO_ASSET_KINDS, MAX_AUDIO_TRACK_SEC } from './video/videoTimelineConstraints.js';

const seconds = z.number().min(0).max(MAX_AUDIO_TRACK_SEC);

/** The audio track to fit, by its place in the saved cut and its file, and what the user asked for. An absent length takes its default. */
const fitFields = {
  trackIndex: z.number().int().min(0),
  assetKind: z.enum(AUDIO_ASSET_KINDS),
  assetFile: z.string().min(1).max(255),
  targetSec: seconds.gt(0).optional(),
  protectStartSec: seconds.optional(),
  protectEndSec: seconds.optional(),
  fadeSec: z.number().min(MUSIC_FIT_FADE.min).max(MUSIC_FIT_FADE.max).optional(),
  // Fit only the part this track plays now, in place of everything from its source offset to the end of the file.
  playedPartOnly: z.boolean().optional(),
};

export const musicFitPlanSchema = z.object(fitFields).strict();

export const musicFitApplySchema = z.object({
  ...fitFields,
  planId: z.string().regex(/^[0-9a-f]{32}$/),
  seamId: z.string().regex(/^\d+-\d+$/),
}).strict();
