/** The `settings.tasteMemory` slice: whether, when and on which model PortOS learns taste from the user's reactions. */
import { z } from '../schema/index.js';
import { recurrenceRuleSchema } from '../recurrenceValidation.js';

export const DEFAULT_TASTE_MEMORY_RECURRENCE = Object.freeze({ frequency: 'weekly', interval: 1, weekdays: [0], time: '05:00' });

export const tasteMemorySettingsSchema = z.object({
  enabled: z.boolean().optional(),
  recurrence: recurrenceRuleSchema.optional(),
  // Null runs on the default model.
  providerId: z.string().trim().max(128).nullable().optional(),
  model: z.string().trim().max(300).nullable().optional(),
}).strict();

/** The slice with its defaults. Learning is off until the user turns it on. */
export function resolveTasteMemorySettings(settings) {
  const { enabled, recurrence, providerId, model } = settings?.tasteMemory || {};
  return { enabled: enabled === true, recurrence: recurrence || DEFAULT_TASTE_MEMORY_RECURRENCE, providerId: providerId || null, model: model || null };
}
