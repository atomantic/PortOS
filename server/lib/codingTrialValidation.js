/** HTTP inputs for the fixed local coding trial suite. */

import { z } from './schema/index.js';

export const codingTrialStartSchema = z.strictObject({
  presets: z.array(z.string().regex(/^[a-z][a-z-]{0,40}$/)).min(2).max(8)
    .refine((ids) => new Set(ids).size === ids.length, 'Choose distinct local presets'),
});

export const codingTrialCancelSchema = z.strictObject({ id: z.uuid() });
