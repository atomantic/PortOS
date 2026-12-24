/** Request schemas for `/api/creative-sketches`, with the kinds and sources a creative sketch can have. */
import { z } from '../schema/index.js';
import { MEDIA_RATINGS } from '../mediaAnnotationConstraints.js';
import { SKETCH_SET_KINDS } from './creativeCommissionSpec.js';
import { commissionFeedbackTagsSchema } from './creativeCommissionValidation.js';

// The pieces a sketch set makes, then the Idea Workbench's text drafts.
export const SKETCH_KINDS = Object.freeze([...SKETCH_SET_KINDS, 'story', 'visual', 'research', 'plan']);
export const SKETCH_SOURCES = Object.freeze(['idea', 'commission', 'mind']);
export const SKETCH_STATUSES = Object.freeze(['queued', 'running', 'ready', 'failed', 'kept', 'parked', 'superseded']);

export const creativeSketchIdSchema = z.object({ sketchId: z.string().uuid() }).strict();

export const creativeSketchListQuerySchema = z.object({
  source: z.enum(SKETCH_SOURCES).optional(),
  kind: z.enum(SKETCH_KINDS).optional(),
  sourceId: z.string().min(1).max(120).optional(),
  runId: z.string().min(1).max(120).optional(),
  // Several states at once: `status=ready,kept`.
  status: z.string().transform((value) => value.split(',')).pipe(z.array(z.enum(SKETCH_STATUSES)).min(1)).optional(),
  unrated: z.literal('true').transform(() => true).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  // The last sketch of the page before this one.
  before: z.string().uuid().optional(),
}).strict();

// An omitted field keeps its stored value; `rating: null` takes the rating back.
// The note cap is the smallest of the stores a rating is copied to.
export const creativeSketchRatingSchema = z.object({
  rating: z.enum(MEDIA_RATINGS).nullable().optional(),
  note: z.string().trim().max(1000).optional(),
  // What the next run of a commission's tune should do: "more-familiar", "keep-anchors".
  tags: commissionFeedbackTagsSchema.optional(),
}).strict().refine((input) => Object.keys(input).length > 0, { message: 'Send a rating or a note' });

export const creativeSketchDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['keep', 'park', 'restore', 'retry']) }).strict(),
  z.object({ action: z.literal('revise'), feedback: z.string().trim().min(1).max(3000) }).strict(),
]);
