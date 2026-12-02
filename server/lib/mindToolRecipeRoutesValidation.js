// Zod request schemas for the mind tool recipe routes routes.

import { z } from './schema/index.js';

export const recipeIdSchema = z.object({ recipeId: z.uuid() });
