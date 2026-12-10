/** Validate CRUD, search, and explicit provider drafts for the local voice library. */
import { z } from '../schema/index.js';
import { VOICE_DESIGN_BRIEF_MAX, VOICE_DESIGN_DESCRIPTION_MAX, VOICE_DESIGN_ID, VOICE_DESIGN_LABEL_MAX } from './voiceDesign.js';

const label = z.string().trim().min(1).max(VOICE_DESIGN_LABEL_MAX);
const description = z.string().trim().min(1).max(VOICE_DESIGN_DESCRIPTION_MAX);
const brief = z.string().max(VOICE_DESIGN_BRIEF_MAX);
export const voiceDesignWriteSchema = z.object({ label, description, brief: brief.optional().default('') }).strict();
export const voiceDesignUpdateSchema = voiceDesignWriteSchema.extend({ revision: z.number().int().positive() });
export const voiceDesignIdSchema = z.object({ id: z.string().regex(VOICE_DESIGN_ID) }).strict();
export const voiceDesignQuerySchema = z.object({
  q: z.string().trim().max(120).optional().default(''),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional().default(0),
}).strict();
export const voiceDesignDraftSchema = z.object({
  brief: brief.refine(value => value.trim().length > 0, 'Enter a voice brief'),
  description: z.string().max(VOICE_DESIGN_DESCRIPTION_MAX).optional().default(''),
  feedback: brief.optional().default(''),
  providerId: z.string().trim().min(1).max(120),
  model: z.string().trim().max(200).optional(),
  effort: z.string().trim().max(32).optional(),
}).strict();
