/** Clip refinement request bodies (#25120) for the Music Video and Film preview and submit routes. */

import { z } from '../schema/index.js';
import { galleryImageName } from '../musicVideo/musicVideoValidation.js';
import { CLIP_REFINEMENT_BACKENDS, CLIP_REFINEMENT_INTENTS } from './clipRefinementRequest.js';

const lightingSchema = z.object({
  change: z.string().max(1000).refine((text) => text.trim().length > 0, 'Describe the light change.'),
  where: z.string().max(500).default(''),
  when: z.string().max(500).default(''),
}).strict();

const rangeSchema = z.object({
  startSec: z.number().min(0).max(3600),
  endSec: z.number().positive().max(3600),
}).strict().refine((range) => range.endSec > range.startSec, 'The range must end after it starts.');

const clipRefinementRequestFields = {
  backend: z.enum(CLIP_REFINEMENT_BACKENDS),
  // Absent means free-form, so a body written before lighting-only edits existed reads as it did.
  intent: z.enum(CLIP_REFINEMENT_INTENTS).default('free'),
  prompt: z.string().max(5000).optional(),
  lighting: lightingSchema.optional(),
  referenceImages: z.array(galleryImageName).max(30).refine((ids) => new Set(ids).size === ids.length, 'Select each reference once.').default([]),
  includeAudio: z.boolean().default(false),
  range: rangeSchema.optional(),
  acceptWholeFile: z.boolean().default(false),
  acceptUnpriced: z.boolean().default(false),
  expectedSourceRevision: z.string().regex(/^[a-f0-9]{16}$/).optional(),
};

/** A free-form edit needs its prompt; a lighting-only edit takes its fields instead and composes the prompt. */
const refineClipRefinementIntent = (body, ctx) => {
  if (body.intent === 'lighting') {
    if (!body.lighting) ctx.addIssue({ code: 'custom', path: ['lighting'], message: 'Describe the light change.' });
    if (body.prompt !== undefined) ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'A lighting-only edit composes its prompt from lighting.' });
  } else {
    if (!body.prompt?.trim()) ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'Write an edit prompt.' });
    if (body.lighting) ctx.addIssue({ code: 'custom', path: ['lighting'], message: 'Set intent to lighting to send lighting fields.' });
  }
};

export const clipRefinementRequestSchema = z.object(clipRefinementRequestFields).strict().superRefine(refineClipRefinementIntent);

// Film (#25120): which saved video take to edit, checked against the saved draft the shot editor read.
const takeFile = z.string().min(1).max(256).regex(/^[^/\\]+\.(mp4|mov)$/i, 'must be a saved MP4 or MOV take file name');

export const filmShotIdParamSchema = z.string().min(1).max(64).regex(/^[\w-]+$/);
export const filmClipRefinementQuerySchema = z.object({ source: takeFile }).strict();
export const filmClipProvenanceQuerySchema = z.object({ source: z.string().min(1).max(256).regex(/^[^/\\]+\.(mp4|mov|m4v|webm)$/i) }).strict();

export const filmClipRefinementSchema = z.object({
  ...clipRefinementRequestFields,
  source: takeFile,
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine(refineClipRefinementIntent);
