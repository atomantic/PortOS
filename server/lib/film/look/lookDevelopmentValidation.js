/**
 * `lookDevelopmentPreviewSchema`: body of `POST /api/film-styles/look-development/preview` (#25119),
 * the stateless reference-to-shot look plan shared by the Film and Music Video Film Look studios.
 */

import { z } from '../../schema/index.js';
import { filmLookWriteSchema } from '../filmLookValidation.js';
import { FILM_LOOK_CONTROLS } from '../filmLook.js';
import { LOOK_LIST_MAX, LOOK_OBSERVED_AXES, LOOK_TEXT_MAX, LOOK_TEXTURE_CONTROLS } from './lookDevelopment.js';

const name = z.string().trim().min(1).max(300);
const note = z.string().trim().max(LOOK_TEXT_MAX);
const id = z.string().trim().min(1).max(120);

/** A frame to read: a gallery image, a Media History video at a time, or a Mood Board image pin. */
const lookFrameRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), filename: name, label: note.optional() }).strict(),
  z.object({ kind: z.literal('video'), filename: name, atSec: z.number().min(0).max(36000).default(0), label: note.optional() }).strict(),
  z.object({ kind: z.literal('mood-board-item'), boardId: id, itemId: id, label: note.optional() }).strict(),
]);

const axesSchema = z.object(Object.fromEntries(LOOK_OBSERVED_AXES.map((axis) => [axis, note.optional()]))).strict();

export const lookDevelopmentPreviewSchema = z.object({
  mode: z.enum(['manual', 'vision']).default('manual'),
  // No reference frame is allowed in manual mode: typed notes alone still make a plan.
  reference: lookFrameRefSchema.nullable().default(null),
  referenceLabel: note.optional(),
  source: lookFrameRefSchema.nullable().default(null),
  manual: z.object({
    reference: axesSchema.optional(),
    source: axesSchema.optional(),
    sourceElements: z.array(note).max(LOOK_LIST_MAX).optional(),
    texture: z.object(Object.fromEntries(LOOK_TEXTURE_CONTROLS.map((control) => [control, z.number().min(0).max(1).optional()]))).strict().optional(),
    notes: z.string().trim().max(2000).optional(),
  }).strict().default({}),
  current: z.object({
    filmLook: filmLookWriteSchema.nullable().optional(),
    shotLook: filmLookWriteSchema.nullable().optional(),
    inheritedLook: filmLookWriteSchema.nullable().optional(),
  }).strict().default({}),
  scope: z.object({
    kind: z.enum(['film', 'shot']),
    sceneId: id.optional(),
    label: note.optional(),
  }).strict().default({ kind: 'film' }),
  locked: z.array(z.enum(FILM_LOOK_CONTROLS.map((control) => control.id))).max(FILM_LOOK_CONTROLS.length).default([]),
  overriddenShots: z.array(id).max(500).default([]),
  carry: z.object({ framing: z.boolean().optional(), props: z.boolean().optional(), subjects: z.boolean().optional() }).strict().default({}),
  providerId: z.string().trim().max(200).optional(),
  model: z.string().trim().max(200).optional(),
}).strict()
  .refine((body) => body.mode !== 'vision' || body.reference, { message: 'Vision mode needs a reference frame', path: ['reference'] })
  .refine((body) => body.scope.kind !== 'shot' || body.scope.sceneId, { message: 'A shot scope needs its sceneId', path: ['scope', 'sceneId'] });
