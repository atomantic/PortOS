/**
 * Request schemas for the Concept Explorer routes: variation writing, option rounds and tree/board reads.
 */

import { CAST_FEATURES, CAST_FEATURE_HINT_MAX, CAST_FEATURE_MODES } from './castFeatures.js';
import { BIBLE_LIMITS } from '../bibleLimits.js';
import { z } from '../schema/index.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { RECORD_RENDER_MODEL_MAX } from '../renderTargets.js';
import { QUEUEABLE_IMAGE_MODES } from '../generationModes.js';
import {
  EXPLORE_KIND_IDS, EXPLORE_LINE_MAX, EXPLORE_MAX_REFERENCES, EXPLORE_ROUND_DEFAULT, EXPLORE_ROUND_MAX, EXPLORE_TEXT_MAX, VARIATION_LEVELS,
} from './conceptExplorer.js';

const imageFile = z.string().trim().min(1).max(512);
// A gallery basename: lineage is recorded on gallery sidecars only.
const galleryFile = imageFile.regex(/^[^\\/\x00-\x1f?#]+\.(?:png|jpe?g|webp|gif)$/i, 'Expected a gallery image filename');
const freeText = z.string().trim().max(EXPLORE_TEXT_MAX).optional().transform((s) => (s ? s : undefined));
const optionalId = z.string().trim().max(200).optional().transform((s) => (s ? s : undefined));

const castFeature = z.object({
  mode: z.enum(CAST_FEATURE_MODES),
  hint: z.string().trim().min(1).max(CAST_FEATURE_HINT_MAX).optional(),
}).strict();

// A round starts from an idea (a new starting point) or branches from `parent`.
const subject = {
  kind: z.enum(EXPLORE_KIND_IDS),
  prompt: freeText,
  parent: galleryFile.optional(),
  note: freeText,
  variationLevel: z.number().int().min(1).max(VARIATION_LEVELS.length).optional(),
  castFeatures: z.object(Object.fromEntries(Object.keys(CAST_FEATURES).map(key => [key, castFeature.optional()]))).strict().optional(),
  castSheet: z.object({ name: z.string().trim().min(1).max(BIBLE_LIMITS.NAME_MAX).optional() }).strict().optional(),
};
const castOptionsMatchKind = (v) => v.kind === 'character' || (!v.castSheet && !v.castFeatures);
// Exactly one: an idea starts a tree, a parent branches it (steered by `note`).
const hasSubject = (v) => Boolean(v.parent) !== Boolean(v.prompt);
const SUBJECT_MESSAGE = 'Send an idea (prompt) to start, or a parent image to branch from, not both';

const withSubject = (fields) => z.object({ ...subject, ...fields }).strict()
  .refine(hasSubject, SUBJECT_MESSAGE)
  .refine(castOptionsMatchKind, 'Reference sheets and feature controls are available for cast only');

export const exploreVariationsSchema = withSubject({
  count: z.number().int().min(2).max(EXPLORE_ROUND_MAX).default(EXPLORE_ROUND_DEFAULT),
  providerId: optionalId,
  model: optionalId,
  effort: z.enum(EFFORT_LEVELS).optional(),
});

export const exploreRoundSchema = withSubject({
  // One option per line; a blank line renders the idea as written.
  lines: z.array(z.string().trim().max(EXPLORE_LINE_MAX)).min(1).max(EXPLORE_ROUND_MAX)
    .default(() => Array.from({ length: EXPLORE_ROUND_DEFAULT }, () => '')),
  referenceImageFiles: z.array(imageFile).max(EXPLORE_MAX_REFERENCES).default([]),
  imageMode: z.enum(QUEUEABLE_IMAGE_MODES).nullish(),
  imageModelId: z.string().trim().max(RECORD_RENDER_MODEL_MAX).nullish(),
});

export const exploreBoardQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(60),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export const exploreTreeParamsSchema = z.object({ filename: galleryFile }).strict();
