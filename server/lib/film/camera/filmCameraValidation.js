/**
 * Zod shapes for a Film draft's camera setups and a shot's camera assignment (#25113), from the vocabularies in `filmCameraSetups.js`.
 */

import { z } from '../../schema/index.js';
import { CAMERA_FRAMINGS, CAMERA_MOVEMENT_VALUES, CAMERA_SPEEDS } from '../../cameraMovements.js';
import {
  FILM_CAMERA_FIELDS, FILM_CAMERA_ID_PATTERN, FILM_CAMERA_NAME_MAX, FILM_CAMERA_REASON_MAX, FILM_CAMERA_SETUP_LIMIT, FILM_CAMERA_VIEWPOINT_MAX,
} from './filmCameraSetups.js';

const motionSchema = z.object({
  move: z.enum(CAMERA_MOVEMENT_VALUES),
  speed: z.enum(CAMERA_SPEEDS).optional(),
  endFraming: z.enum(CAMERA_FRAMINGS).optional(),
}).strict();

const fieldShape = Object.fromEntries(FILM_CAMERA_FIELDS.map(({ key, kind, options }) => [key, (
  kind === 'text' ? z.string().trim().max(FILM_CAMERA_VIEWPOINT_MAX)
    : kind === 'motion' ? motionSchema
      : z.enum(options.map((option) => option.value))
).optional()]));

const setupIdSchema = z.string().regex(FILM_CAMERA_ID_PATTERN, 'Camera setup ids look like cam-name');

export const filmCameraSetupSchema = z.object({
  id: setupIdSchema,
  name: z.string().trim().min(1).max(FILM_CAMERA_NAME_MAX),
  ...fieldShape,
}).strict();

// A draft's setups and the one its shots inherit; null clears them.
export const filmCamerasSchema = z.object({
  setups: z.array(filmCameraSetupSchema).max(FILM_CAMERA_SETUP_LIMIT)
    .refine((setups) => new Set(setups.map((setup) => setup.id)).size === setups.length, 'Camera setup ids must be unique'),
  defaultId: setupIdSchema.nullable().optional(),
}).strict();

// A shot's camera: an explicit setup (absent inherits the default), a short reason and field overrides.
export const shotCameraSchema = z.object({
  setupId: setupIdSchema.optional(),
  reason: z.string().trim().max(FILM_CAMERA_REASON_MAX).optional(),
  overrides: z.object(fieldShape).strict().optional(),
}).strict();
