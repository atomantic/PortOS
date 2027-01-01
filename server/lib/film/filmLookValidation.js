/**
 * `filmLookSchema` / `filmLookBakeSchema`: the Zod shape of a film look, derived from
 * `FILM_LOOK_CONTROLS`.
 *
 * `filmLookSavedPresetsSchema` for the install's saved looks.
 */

import { z } from '../schema/index.js';
import { FILM_LOOK_CONTROLS, FILM_LOOK_PRESET_IDS, filmLookFromInput } from './filmLook.js';

/**
 * The film-look record a project stores and a gallery bake receives, derived
 * from the one control table so a new control is validated the moment it is
 * declared. Every field is optional (the normalizer fills defaults); unknown
 * keys are refused so a typo never silently becomes "no effect".
 */
const controlShape = {};
for (const control of FILM_LOOK_CONTROLS) {
  if (control.type === 'color') controlShape[control.id] = z.string().regex(/^#[0-9a-f]{6}$/i, `${control.id} is #rrggbb`).optional();
  else if (control.type === 'toggle') controlShape[control.id] = z.boolean().optional();
  else if (control.type === 'select') controlShape[control.id] = z.enum(control.options.map((option) => option.id)).optional();
  else controlShape[control.id] = z.number().min(control.min).max(control.max).optional();
}

export const filmLookSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  preset: z.enum([...FILM_LOOK_PRESET_IDS, 'custom']).optional(),
  ...controlShape,
}).strict();

/** A look an API write stores: a preset sent by name starts from that preset's values. */
export const filmLookWriteSchema = filmLookSchema.transform(filmLookFromInput);

/** Body of `POST /api/image-gen/:filename/film-look`: the look to bake into a new copy. */
export const filmLookBakeSchema = z.object({
  look: filmLookSchema,
}).strict();

/**
 * The install's saved film looks (`settings.filmLookPresets`): named looks the
 * user keeps to reapply on any project, shot or gallery image.
 */
const FILM_LOOK_SAVED_PRESETS_MAX = 50;
export const filmLookSavedPresetsSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  label: z.string().trim().min(1).max(60),
  look: filmLookWriteSchema,
}).strict()).max(FILM_LOOK_SAVED_PRESETS_MAX);
