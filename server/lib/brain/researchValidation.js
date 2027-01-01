/** Request schemas for `/api/brain/research`. */
import { z } from '../schema/index.js';
import { RESEARCH_CADENCES, RESEARCH_DEPTH_IDS, RESEARCH_QUESTION_MAX_CHARS } from './researchSpec.js';

// Not trimmed: the question goes to the agent exactly as written.
const question = z.string()
  .refine((value) => value.trim().length > 0, { message: 'Write a question' })
  .refine((value) => value.length <= RESEARCH_QUESTION_MAX_CHARS, {
    error: ({ input }) => `The question is ${input.length} characters. The limit is ${RESEARCH_QUESTION_MAX_CHARS}.`,
  });

export const researchPreviewSchema = z.strictObject({ question, depth: z.enum(RESEARCH_DEPTH_IDS) });

export const researchStartSchema = researchPreviewSchema.extend({
  providerId: z.string().trim().min(1).max(256),
  model: z.string().trim().max(256).optional(),
  effort: z.string().trim().max(32).optional(),
});

export const researchReportIdSchema = z.strictObject({ reportId: z.string().uuid() });

export const researchListQuerySchema = z.strictObject({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const researchPinSchema = z.strictObject({ pinned: z.boolean() });

// `null` removes the schedule.
export const researchScheduleSchema = z.strictObject({ cadence: z.enum(RESEARCH_CADENCES).nullable() });

export const researchDeleteQuerySchema = z.strictObject({ versions: z.enum(['one', 'all']).default('one') });
