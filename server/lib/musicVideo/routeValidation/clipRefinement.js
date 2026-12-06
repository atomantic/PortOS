/** Validate source clip IDs and edit requests for music video clip refinement. */

import { z } from '../../schema/index.js';
import { galleryImageName } from '../musicVideoValidation.js';

export const clipRefinementSourceIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
export const clipRefinementBodySchema = z.object({
  backend: z.enum(['gemini', 'fal', 'fal-kling-o3']),
  prompt: z.string().min(1).max(5000).refine((prompt) => prompt.trim().length > 0, 'Write an edit prompt.'),
  referenceImages: z.array(galleryImageName).max(30).refine((ids) => new Set(ids).size === ids.length, 'Select each reference once.').default([]),
}).strict();
