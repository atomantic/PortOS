/** HTTP inputs for the fixed local coding trial suite. */

import { z } from './schema/index.js';

// Repeated passes over the suite: one pass is a single sample per fixture, and an agent loop
// that passes once may fail the next time, so 3 or 5 passes give a pass rate instead of a coin flip.
export const CODING_TRIAL_PASS_OPTIONS = Object.freeze([1, 3, 5]);

export const codingTrialStartSchema = z.strictObject({
  presets: z.array(z.string().regex(/^[a-z][a-z-]{0,40}$/)).min(2).max(8)
    .refine((ids) => new Set(ids).size === ids.length, 'Choose distinct local presets'),
  passes: z.number().int().refine((n) => CODING_TRIAL_PASS_OPTIONS.includes(n), {
    message: `passes must be one of ${CODING_TRIAL_PASS_OPTIONS.join(', ')}`,
  }).optional(),
});

export const codingTrialCancelSchema = z.strictObject({ id: z.uuid() });
