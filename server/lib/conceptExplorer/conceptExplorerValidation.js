/**
 * Request schemas for the Concept Explorer routes: variation writing, option rounds and tree/board reads.
 */

import { z } from '../schema/index.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { RECORD_RENDER_MODEL_MAX } from '../renderTargets.js';
import { QUEUEABLE_IMAGE_MODES } from '../generationModes.js';
import {
  EXPLORE_KIND_IDS, EXPLORE_LINE_MAX, EXPLORE_MAX_REFERENCES, EXPLORE_ROUND_DEFAULT, EXPLORE_ROUND_MAX, EXPLORE_TEXT_MAX,
} from './conceptExplorer.js';

const imageFile = z.string().trim().min(1).max(512);
// A gallery basename: lineage is recorded on gallery sidecars only.
const galleryFile = imageFile.regex(/^[^\\/\x00-\x1f?#]+\.(?:png|jpe?g|webp|gif)$/i, 'Expected a gallery image filename');
const freeText = z.string().trim().max(EXPLORE_TEXT_MAX).optional().transform((s) => (s ? s : undefined));
const optionalId = z.string().trim().max(200).optional().transform((s) => (s ? s : undefined));

// A round starts from an idea (a new starting point) or branches from `parent`.
const subject = {
  kind: z.enum(EXPLORE_KIND_IDS),
  prompt: freeText,
  parent: galleryFile.optional(),
  note: freeText,
};
// Exactly one: an idea starts a tree, a parent branches it (steered by `note`).
const hasSubject = (v) => Boolean(v.parent) !== Boolean(v.prompt);
const SUBJECT_MESSAGE = 'Send an idea (prompt) to start, or a parent image to branch from, not both';

export const exploreVariationsSchema = z.object({
  ...subject,
  count: z.number().int().min(2).max(EXPLORE_ROUND_MAX).default(EXPLORE_ROUND_DEFAULT),
  providerId: optionalId,
  model: optionalId,
  effort: z.enum(EFFORT_LEVELS).optional(),
}).strict().refine(hasSubject, SUBJECT_MESSAGE);

export const exploreRoundSchema = z.object({
  ...subject,
  // One option per line; a blank line renders the idea as written.
  lines: z.array(z.string().trim().max(EXPLORE_LINE_MAX)).min(1).max(EXPLORE_ROUND_MAX)
    .default(() => Array.from({ length: EXPLORE_ROUND_DEFAULT }, () => '')),
  referenceImageFiles: z.array(imageFile).max(EXPLORE_MAX_REFERENCES).default([]),
  imageMode: z.enum(QUEUEABLE_IMAGE_MODES).nullish(),
  imageModelId: z.string().trim().max(RECORD_RENDER_MODEL_MAX).nullish(),
}).strict().refine(hasSubject, SUBJECT_MESSAGE);

export const exploreBoardQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(60),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export const exploreTreeParamsSchema = z.object({ filename: galleryFile }).strict();
