/** Validate source clip IDs and edit requests for music video clip refinement. */

import { z } from '../../schema/index.js';
import { clipRefinementRequestSchema } from '../../video/clipRefinementValidation.js';

export const clipRefinementSourceIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
// The shared preview/submit body (#25120); a pre-#25120 `{ backend, prompt, referenceImages }` body still validates.
export const clipRefinementBodySchema = clipRefinementRequestSchema;
