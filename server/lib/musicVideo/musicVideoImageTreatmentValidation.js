/** Strict wire shapes for image treatments, their live preview and photo stack layouts, shared by Music Video and Film. */

import { z } from '../schema/index.js';
import { PHOTO_LAYOUT_RANGES } from './musicVideoImageEffects.js';
import { IMAGE_TREATMENT_PRESETS, IMAGE_TREATMENT_FORMATS, IMAGE_TREATMENT_POSITIONS,
  IMAGE_TREATMENT_RANGES, IMAGE_TREATMENT_LIMIT, isImageTreatmentDate } from './musicVideoImageTreatments.js';

const imageId = z.string().min(1).max(256).regex(/^[^/\\\\]+$/).refine(id => id !== '.' && id !== '..');
const boundedNumber = ([min, max]) => z.number().min(min).max(max);

export const musicVideoImageTreatmentSchema = z.object({
  imageId,
  type: z.enum(Object.keys(IMAGE_TREATMENT_PRESETS)),
  date: z.string().refine(isImageTreatmentDate, 'Enter a valid calendar date'),
  format: z.enum(Object.keys(IMAGE_TREATMENT_FORMATS)),
  position: z.enum(Object.keys(IMAGE_TREATMENT_POSITIONS)),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  size: boundedNumber(IMAGE_TREATMENT_RANGES.size),
  opacity: boundedNumber(IMAGE_TREATMENT_RANGES.opacity),
  intensity: boundedNumber(IMAGE_TREATMENT_RANGES.intensity),
}).strict().refine(({ type, format }) => type === 'print' || !['month-year', 'full-date'].includes(format), {
  message: 'Optical camera imprints display numeric dates', path: ['format'],
});

export const musicVideoImageTreatmentsSchema = z.array(musicVideoImageTreatmentSchema).max(IMAGE_TREATMENT_LIMIT)
  .refine(items => new Set(items.map(item => item.imageId)).size === items.length, 'Each image can have only one treatment');

/** Where one photo of a stack sits, or null for full frame. */
export const photoLayoutSchema = z.object(Object.fromEntries(Object.entries(PHOTO_LAYOUT_RANGES)
  .map(([key, { min, max }]) => [key, boundedNumber([min, max])]))).strict().nullable();

/** A treatment as the preview image's URL carries it. */
export const imageTreatmentQueryField = z.string().max(950).transform((value, ctx) => {
  try { return JSON.parse(value); }
  catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid image treatment' });
    return z.NEVER;
  }
}).pipe(musicVideoImageTreatmentSchema);

export const musicVideoImageTreatmentQuerySchema = z.object({
  treatment: imageTreatmentQueryField,
  // `cover` answers a 1920px WebP for the docked preview; absent keeps the 1280px PNG.
  size: z.literal('cover').optional(),
}).strict();
