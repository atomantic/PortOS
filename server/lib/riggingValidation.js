/** Request schemas for the character rigging routes (`/api/rigging`). */
import { z } from './schema/index.js';
import { AUTO_SKIN_LIMITS } from '../services/rigging/autoSkinReport.js';
import { DEFAULT_RETARGET_MODE, RETARGET_LIMITS, RETARGET_MODES } from '../services/rigging/retargetReport.js';
import { SKELETON_BONE_MAPPINGS } from '../services/rigging/skeletonMapping.js';

// The only input this lane accepts: force a re-probe instead of reading the short-lived
// memo. Present so the Settings card's "Recheck" reflects an install the user just ran.
export const readinessQuerySchema = z.object({
  refresh: z.enum(['1', 'true']).optional(),
});

/**
 * Advanced overrides for one auto-skin run. Both are ABSENT by default: the ceiling and
 * the weld distance are defended thresholds (`autoSkinReport.js` documents why each
 * number is where it is), so a request that omits them gets the defended value, and one
 * that supplies a number gets it validated against the range the gate can still reason
 * about. Nothing here persists between runs.
 */
export const rigRequestSchema = z.object({
  skeletonHint: z.enum(Object.keys(SKELETON_BONE_MAPPINGS)).optional(),
  weldDistance: z.number().min(AUTO_SKIN_LIMITS.weldDistanceMin).max(AUTO_SKIN_LIMITS.weldDistanceMax).optional(),
  unweightedCeiling: z.number()
    .min(AUTO_SKIN_LIMITS.unweightedCeilingMin)
    .max(AUTO_SKIN_LIMITS.unweightedCeilingMax)
    .optional(),
});

export const modelIdSchema = z.object({ id: z.string().trim().min(1).max(128) });

/**
 * One retarget run. `clip` names a file in the local clip library — `resolveClipSource`
 * rejects traversal and any extension that is not a clip, so the schema only has to
 * bound the length. `clipName` selects an animation INSIDE that file and is optional
 * because a library drop is normally single-clip.
 *
 * `mode` defaults to the diagnostic one deliberately: the head-zone cleanup edits skin
 * weights, so the user gets the measured proposal first and opts into the edit second.
 */
export const retargetRequestSchema = z.object({
  clip: z.string().trim().min(1).max(255),
  clipName: z.string().trim().min(1).max(255).optional(),
  mode: z.enum(RETARGET_MODES).default(DEFAULT_RETARGET_MODE),
  headCleanupFraction: z.number()
    .min(RETARGET_LIMITS.headCleanupFractionMin)
    .max(RETARGET_LIMITS.headCleanupFractionMax)
    .optional(),
});
