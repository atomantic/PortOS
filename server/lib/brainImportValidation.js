// Zod request schemas for the brain import routes.

import { z } from './schema/index.js';

export const previewSchema = z.object({
  data: z.unknown()
});

const importTagsSchema = z.array(z.string().min(1).max(50)).max(10);

export const importSchema = z.object({
  data: z.unknown(),
  tags: importTagsSchema.optional(),
  skipEmpty: z.boolean().optional()
});

// Multipart fields arrive as strings. An empty tag field leaves import defaults in effect.
export const zipImportBodySchema = z.object({
  tags: z.string()
    .transform(value => value.split(',').map(tag => tag.trim()).filter(Boolean))
    .pipe(importTagsSchema)
    .transform(tags => tags.length ? tags : undefined)
    .optional(),
  skipEmpty: z.enum(['true', 'false']).optional().transform(value => value !== 'false'),
});
