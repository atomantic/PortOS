// Zod request schemas for the spotify routes.

import { boundedPaginationQuerySchema } from './queryValidation.js';
import { z } from './schema/index.js';

export const spotifyCredentialsSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});

export const spotifyLikedSongsQuerySchema = boundedPaginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
});
