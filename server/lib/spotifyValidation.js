// Zod request schemas for the spotify routes.

import { z } from './schema/index.js';

export const spotifyCredentialsSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});
