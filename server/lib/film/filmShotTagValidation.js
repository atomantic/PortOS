/**
 * `filmShot` media-job tag (#24562): the Film shot an Image Gen or Video Gen render is made for.
 *
 * The completion hook (services/writersRoom/film/takeHook.js) files the finished render under
 * that shot as a TAKE note in the tagged draft version.
 */
import { z } from '../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';
import { FILM_SHOT_PROMPT_MAX } from './shotEffectsValidation.js';
import { FILM_CLIP_LANES } from './filmClipLanes.js';

// One still edited by a written change: the take to edit, what to change and whether the shot's references go with it.
export const filmStillRefineSchema = z.object({
  source: z.string().max(500).regex(/^[\w-][\w.-]*\.(png|webp|jpe?g)$/i),
  instruction: z.string().trim().min(1).max(2000),
  includeReferences: z.boolean().optional(),
}).strict();

const clipPicture = z.string().max(500).regex(/^[\w-][\w.-]*\.(png|webp|jpe?g)$/i);
export const filmClipRecipeSchema = z.object({
  lane: z.enum(FILM_CLIP_LANES), model: z.string().max(128).nullable(), startStill: clipPicture,
  motion: z.string().min(1).max(FILM_SHOT_PROMPT_MAX).nullable(),
  references: z.array(clipPicture).max(32), endFrame: clipPicture.nullable(), layout: z.boolean(),
  houseRules: z.boolean(), width: z.number().positive(), height: z.number().positive(), clipSec: z.number().positive(),
}).strict();

const filmShotTagSchema = z.object({
  workId: z.string().min(1).max(200),
  draftId: z.string().min(1).max(200),
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
  // false leaves the owner's house rules out of this render (#25770).
  houseRules: z.boolean().optional(),
  // An end frame still becomes the shot's end frame when it has none.
  frame: z.enum(['end']).optional(),
  // A refine re-composes from this, so "Retry failed" sends the same edit of the same still.
  refine: filmStillRefineSchema.optional(),
  // What the job was queued for: its `promptHash` (a clip's from #25114), and a clip's planned `seconds` and start `still`. "Retry failed" skips a job whose shot no longer matches.
  // A hand-picked start frame stays valid for collection while it is still usable on this shot.
  pinnedStill: z.boolean().optional(),
  // The one-render motion override is retained for exact expectation checks and retries.
  motionOverride: z.string().min(1).max(FILM_SHOT_PROMPT_MAX).refine(text => Boolean(text.trim())).optional(),
  clipRecipe: filmClipRecipeSchema.optional(),
  expected: z.object({
    promptHash: z.string().max(100).optional(),
    seconds: z.number().positive().optional(),
    still: z.string().max(500).optional(),
    // The end frame the shot had when another was queued; null is none.
    endFrame: z.string().max(500).nullable().optional(),
  }).optional(),
});

/** The optional request field; a multipart form sends the tag as one JSON string. */
export const filmShotTagFieldSchema = z.preprocess((value) => {
  if (value === '') return undefined;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}, filmShotTagSchema.optional());
