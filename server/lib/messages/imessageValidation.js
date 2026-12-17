/** Request schemas for the iMessage manager routes (`/api/imessage`). */
import { z } from '../schema/index.js';

export const listConversationsQuerySchema = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

export const eventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(2000).optional(),
  before: z.string().datetime().optional(),
  cursor: z.string().min(1).max(512).optional(),
});

export const blocklistAddSchema = z.object({
  handles: z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(100)]),
  purgeExisting: z.boolean().optional().default(false),
});
