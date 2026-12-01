/**
 * `scheduleExecutionFieldsSchema` validates optional prompt and provider/model selections before
 * schedule writes, preserving null/empty clears.
 */

import { executionOptionsSchema } from './aiToolkit/internal/executionOptionsValidation.js';
import { z } from './schema/index.js';
import { providerRefFieldSchema } from './zodCompat.js';

// Optional fields preserve omitted values; null/empty selections clear overrides.
export const scheduleExecutionFieldsSchema = z.object({
  prompt: z.string().nullable().optional(),
  providerId: providerRefFieldSchema.nullable().optional(),
  model: z.string().nullable().optional(),
  executionOptions: executionOptionsSchema.optional(),
});
