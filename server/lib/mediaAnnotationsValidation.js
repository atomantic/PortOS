// Zod request schemas for the media annotations routes.

import { z } from './schema/index.js';
import * as limits from './mediaAnnotationConstraints.js';
import { isValidAnnotationKey } from './mediaItemKey.js';

export const patchSchema = z.object({
  starred: z.boolean().optional(),
  rating: z.enum(limits.MEDIA_RATINGS).nullable().optional(),
  note: z.string().max(limits.NOTE_MAX_LENGTH).optional(),
}).refine((p) => Object.keys(p).length > 0, { message: 'patch must include starred, rating and/or note' });

export const bulkPatchSchema = z.object({
  keys: z.array(z.string().refine(isValidAnnotationKey, { message: 'Invalid annotation key' }))
    .min(1, 'keys must include at least one key')
    .max(limits.MEDIA_ANNOTATION_BULK_MAX),
  patch: patchSchema,
}).strict();
