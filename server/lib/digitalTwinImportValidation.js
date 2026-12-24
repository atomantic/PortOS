// Zod request schemas for the import routes.

import { z } from './schema/index.js';
import { documentFilenameSchema, optionalModelSchema } from './digitalTwinValidation.js';

export const importSaveSchema = z.object({
  source: z.string().min(1),
  suggestedDoc: z.object({
    filename: documentFilenameSchema,
    content: z.string().min(1),
    title: z.string().optional(),
    category: z.string().optional(),
    // Set by the "Replace" button. Without it the save never overwrites.
    replaces: z.boolean().optional(),
  }),
});

export const spotifyBrowserImportSchema = z.object({
  providerId: z.string().min(1),
  model: optionalModelSchema,
});
