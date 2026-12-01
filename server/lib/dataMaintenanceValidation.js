// Zod request schemas for the data maintenance routes.

import { z } from './schema/index.js';

export const paramsSchema = z.object({ operationId: z.string().min(1).max(100) });
