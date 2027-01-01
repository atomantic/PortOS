/**
 * Meatspace (location/health log) schemas.
 */

import { z } from './schema/index.js';
import { calendarDateSchema } from './sharedSchemas.js';
import { parseTsMs } from './lwwTimestamp.js';
import { partialWithoutDefaults } from './zodCompat.js';

// GET /alcohol/daily and /nicotine/daily: entries compare these against their
// YYYY-MM-DD date keys as strings, so any other shape silently filters wrong.
export const dailyRangeQuerySchema = z.object({ from: calendarDateSchema.optional(), to: calendarDateSchema.optional() });

// =============================================================================
// LIFE CALENDAR ACTIVITIES
// =============================================================================

export const activitySchema = z.object({
  name: z.string().min(1).max(100),
  cadence: z.enum(['day', 'week', 'month', 'year']),
  frequency: z.number().min(0.01).max(1000),
  icon: z.string().max(50).optional().default('circle'),
});

export const activityUpdateSchema = partialWithoutDefaults(activitySchema);

// The row the client saw at :index. `id` (preferred) names it exactly; `name` is
// the guard clients from before activity ids send. Either mismatch answers 409.
// Stored ids are UUIDs or the shipped `default-<slug>` ids.
export const activityTargetQuerySchema = z.object({
  id: z.string().min(1).max(100).optional(),
  name: activitySchema.shape.name.optional(),
});

// =============================================================================
// LIFE CALENDAR EVENTS
// =============================================================================

export const lifeEventSchema = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(['holiday', 'vacation', 'milestone', 'health', 'custom']),
  recurrence: z.enum(['yearly', 'once']),
  month: z.number().int().min(0).max(11).optional(),     // 0-indexed, for yearly
  day: z.number().int().min(1).max(31).optional(),        // for yearly
  date: calendarDateSchema.optional(), // for 'once' events
  endDate: calendarDateSchema.optional(), // optional end for vacations
  enabled: z.boolean().optional().default(true),
});

export const lifeEventUpdateSchema = partialWithoutDefaults(lifeEventSchema);

// =============================================================================
// MEATSPACE CONFIG & LIFESTYLE
// =============================================================================

const smokingStatusSchema = z.enum(['never', 'former', 'current']);
const dietQualitySchema = z.enum(['excellent', 'good', 'fair', 'poor']);
const stressLevelSchema = z.enum(['low', 'moderate', 'high']);

const lifestyleSchema = z.object({
  smokingStatus: smokingStatusSchema.optional().default('never'),
  alcoholDrinksPerDay: z.number().min(0).max(50).optional(),
  exerciseMinutesPerWeek: z.number().min(0).max(2000).optional().default(150),
  sleepHoursPerNight: z.number().min(0).max(24).optional().default(7.5),
  dietQuality: dietQualitySchema.optional().default('good'),
  stressLevel: stressLevelSchema.optional().default('moderate'),
  bmi: z.number().min(10).max(80).nullable().optional(),
  chronicConditions: z.array(z.string().max(100)).optional().default([])
});

export const configSchema = z.object({
  sex: z.enum(['male', 'female']).nullable().optional(),
  sexSource: z.enum(['genome', 'questionnaire', 'mortalloom']).nullable().optional(),
  lifestyle: lifestyleSchema.optional()
});

// configSchema has no top-level defaults, but its nested `lifestyle` object is
// field-merged by updateConfig() — so a config PATCH carrying `lifestyle` must
// strip that object's inner defaults too, or the untouched lifestyle fields get
// reset to their defaults on every save (top-level .partial() doesn't recurse).
export const configUpdateSchema = configSchema.partial().extend({
  lifestyle: partialWithoutDefaults(lifestyleSchema).optional(),
});

// One `fieldUpdatedAt` entry of the stored and federated config.
export const fieldStampSchema = z.string().refine(value => parseTsMs(value) !== null);

// Stored and federated profile values, checked by type only: MortalLoom imports and older installs hold
// values outside the form's choices, and those must still travel between machines.
const storedTextSchema = z.string().min(1);
export const storedProfileFieldsSchema = z.object({
  birthDate: z.string().refine(value => parseTsMs(value) !== null).nullable(),
  sex: storedTextSchema.nullable(),
  sexSource: storedTextSchema.nullable(),
  smokingStatus: storedTextSchema,
  alcoholDrinksPerDay: z.number().nullable(),
  exerciseMinutesPerWeek: z.number(),
  sleepHoursPerNight: z.number(),
  dietQuality: storedTextSchema,
  stressLevel: storedTextSchema,
  bmi: z.number().nullable(),
  chronicConditions: z.array(z.string())
}).partial();

// =============================================================================
// ALCOHOL
// =============================================================================

export const drinkLogSchema = z.object({
  name: z.string().max(200).optional().default(''),
  oz: z.number().min(0.1).max(1000),
  abv: z.number().min(0).max(100),
  count: z.number().int().min(1).max(100).optional().default(1),
  date: calendarDateSchema.optional()
});

export const substanceEventQuerySchema = z.object({
  id: z.string().min(1).max(200).optional()
});

export const drinkUpdateSchema = z.object({
  id: substanceEventQuerySchema.shape.id,
  name: z.string().max(200).optional(),
  oz: z.number().min(0.1).max(1000).optional(),
  abv: z.number().min(0).max(100).optional(),
  count: z.number().int().min(1).max(100).optional(),
  date: calendarDateSchema.optional()
});

export const customDrinkSchema = z.object({
  name: z.string().min(1).max(200),
  oz: z.number().min(0.1).max(1000),
  abv: z.number().min(0).max(100)
});

export const customDrinkUpdateSchema = customDrinkSchema.partial();

// =============================================================================
// NICOTINE
// =============================================================================

export const nicotineLogSchema = z.object({
  product: z.string().max(200).optional().default(''),
  mgPerUnit: z.number().min(0.1).max(100),
  count: z.number().int().min(1).max(100).optional().default(1),
  date: calendarDateSchema.optional()
});

export const nicotineUpdateSchema = z.object({
  id: substanceEventQuerySchema.shape.id,
  product: z.string().max(200).optional(),
  mgPerUnit: z.number().min(0.1).max(100).optional(),
  count: z.number().int().min(1).max(100).optional(),
  date: calendarDateSchema.optional()
});

export const customNicotineProductSchema = z.object({
  name: z.string().min(1).max(200),
  mgPerUnit: z.number().min(0.1).max(100)
});

export const customNicotineProductUpdateSchema = customNicotineProductSchema.partial();

// =============================================================================
// BLOOD TESTS
// =============================================================================

const reservedBloodFields = ['id', 'createdAt', 'updatedAt', 'aliasIds', 'markers'];
export const bloodTestSchema = z.object({ date: calendarDateSchema })
  .catchall(z.number().finite().nullable())
  .refine(row => Object.keys(row).some(key => key !== 'date'), 'Provide at least one analyte')
  .refine(row => !reservedBloodFields.some(key => Object.hasOwn(row, key)), 'Reserved blood test field');

// =============================================================================
// BODY COMPOSITION
// =============================================================================

export const bodyEntrySchema = z.object({
  date: calendarDateSchema.optional(),
  weightLbs: z.number().min(50).max(1000).optional(),
  weightKg: z.number().min(20).max(500).optional(),
  musclePct: z.number().min(0).max(100).nullable().optional(),
  fatPct: z.number().min(0).max(100).nullable().optional(),
  boneMass: z.number().nullable().optional(),
  temperature: z.number().nullable().optional()
}).refine(({ date: _date, ...measurements }) => Object.values(measurements).some(value => value !== undefined),
  'Provide at least one body composition measurement');

// =============================================================================
// BLOOD PRESSURE
// =============================================================================

export const bloodPressureSchema = z.object({
  date: calendarDateSchema.optional(),
  systolic: z.number().min(40).max(300),
  diastolic: z.number().min(20).max(200)
});

// =============================================================================
// WORKOUTS
// =============================================================================

export const workoutSchema = z.object({
  date: calendarDateSchema.optional(),
  type: z.string().min(1).max(100),
  durationMinutes: z.number().min(0).max(1440).nullable().optional(),
  intensity: z.string().max(50).nullable().optional(),
  notes: z.string().max(1000).nullable().optional()
});

// =============================================================================
// EPIGENETIC TESTS
// =============================================================================

export const epigeneticTestSchema = z.object({
  date: calendarDateSchema,
  chronologicalAge: z.number().min(0).max(150).optional(),
  biologicalAge: z.number().min(0).max(150).optional(),
  paceOfAging: z.number().min(0).max(5).optional(),
  organScores: z.record(z.number().nullable()).optional()
});

// =============================================================================
// EYES
// =============================================================================

export const eyeExamSchema = z.object({
  date: calendarDateSchema,
  rightSphere: z.number().nullable().optional(),
  rightCylinder: z.number().nullable().optional(),
  rightAxis: z.number().nullable().optional(),
  leftSphere: z.number().nullable().optional(),
  leftCylinder: z.number().nullable().optional(),
  leftAxis: z.number().nullable().optional()
});

export const eyeExamUpdateSchema = z.object({
  date: calendarDateSchema.optional(),
  rightSphere: z.number().nullable().optional(),
  rightCylinder: z.number().nullable().optional(),
  rightAxis: z.number().nullable().optional(),
  leftSphere: z.number().nullable().optional(),
  leftCylinder: z.number().nullable().optional(),
  leftAxis: z.number().nullable().optional()
});

export const healthRowParamSchema = z.object({
  id: z.string().min(1).max(200)
});

export const healthDayParamSchema = z.object({
  date: calendarDateSchema
});
