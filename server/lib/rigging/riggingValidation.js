/** Request schemas for the character rigging routes (`/api/rigging`) and the override bounds they enforce. */
import { z } from '../schema/index.js';
import { SKELETON_BONE_MAPPINGS } from './skeletonMapping.js';

/** Advanced-override bounds, enforced by `rigRequestSchema` below. */
export const AUTO_SKIN_LIMITS = Object.freeze({
  weldDistanceMin: 1e-9,
  weldDistanceMax: 1e-3,
  unweightedCeilingMin: 0,
  unweightedCeilingMax: 0.25,
});

/**
 * The two head-zone cleanup modes, and why both exist.
 *
 * `diagnostic` measures the proposed cleanup and the cap it would run under, and
 * changes NOTHING. It is the default because the cleanup edits skin weights a
 * human never reviewed; a user gets the number first and opts into the edit second.
 *
 * `write` applies the same proposal, and may not exceed the cap.
 */
export const RETARGET_MODES = Object.freeze(['diagnostic', 'write']);
export const DEFAULT_RETARGET_MODE = 'diagnostic';

/** Advanced-override bounds, enforced by `retargetRequestSchema` below. */
export const RETARGET_LIMITS = Object.freeze({
  headCleanupFractionMin: 0,
  headCleanupFractionMax: 0.1,
});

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
