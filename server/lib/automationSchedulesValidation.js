// Zod request schemas for the automation schedules routes.

import { z } from './schema/index.js';

export const toggleScheduleSchema = z.object({
  enabled: z.boolean(),
});
