/**
 *  Public input for standalone films; authored sources use the shared film contract.
 *
 * Standalone Production film creation, timeline and explicit local soundtrack-attachment validation.
 */
import { z } from '../schema/index.js';
import { musicVideoBlenderSettingsSchema } from '../musicVideo/musicVideoBlenderValidation.js';

const filmTimelineSchema = z.object({
  durationSec: z.number().min(1).max(3600),
  fps: musicVideoBlenderSettingsSchema.shape.fps.unwrap(),
}).strict();
export const createFilmSchema = z.object({
  title: z.string().trim().min(1).max(200),
  timeline: filmTimelineSchema,
}).strict();
export const patchFilmSchema = createFilmSchema.partial();
export const trustImportedFilmSchema = z.strictObject({ acknowledgeLocalExecution: z.literal(true) });
export const filmAudioSchema = z.union([
  z.object({ source: z.literal('track'), trackId: z.string().min(1).max(128) }).strict(),
  z.object({ source: z.literal('upload'), filename: z.string().min(1).max(256).regex(/^[^/\\]+$/) }).strict(),
  z.object({ source: z.literal('none') }).strict(),
]);

export const promoteFilmSchema = z.union([
  z.object({ trackId: z.string().min(1).max(128), name: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ uploadedAudioFilename: z.string().min(1).max(256).regex(/^[^/\\]+$/), name: z.string().trim().min(1).max(200).optional() }).strict(),
]);

// Make showcase film from a published Blender model; options live in the film's own Film options.
export const createShowcaseFilmSchema = z.object({
  modelId: z.string().min(1).max(120),
  title: z.string().trim().min(1).max(200).optional(),
}).strict();
