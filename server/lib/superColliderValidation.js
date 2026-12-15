// Zod request schemas for the super collider routes.

import { z } from './schema/index.js';
import { SUPERCOLLIDER_RENDER, superColliderPartsFit } from './superColliderRuntime.js';
import { PROMPT_MAX, TITLE_MAX } from './trackLimits.js';
import { MUSIC_CODE_MAX } from './musicCodeLimits.js';

export const setupSchema = z.object({ rebuild: z.boolean().optional().default(false) });

export const renderSchema = z.object({
  code: z.string().max(MUSIC_CODE_MAX).refine((code) => code.trim().length > 0, 'code is required'),
  durationSec: z.number().int().min(SUPERCOLLIDER_RENDER.minDurationSec).max(SUPERCOLLIDER_RENDER.maxDurationSec),
  mixParts: z.boolean().optional(),
  tempoBpm: z.number().min(SUPERCOLLIDER_RENDER.minTempoBpm).max(SUPERCOLLIDER_RENDER.maxTempoBpm).default(SUPERCOLLIDER_RENDER.tempoBpm),
  seed: z.number().int().min(0).max(SUPERCOLLIDER_RENDER.maxSeed).optional(),
}).strict().refine(({ mixParts, durationSec }) => !mixParts || superColliderPartsFit(durationSec, 2), {
  path: ['durationSec'], message: 'This part preview is too large. Try a shorter render length.',
});

const partSchema = z.object({
  index: z.number().int().min(0).max(SUPERCOLLIDER_RENDER.maxMixParts - 1),
  gain: z.number().min(0).max(2),
  muted: z.boolean(),
}).strict();

export const partMixSchema = z.array(partSchema).min(2).max(SUPERCOLLIDER_RENDER.maxMixParts)
  .refine((parts) => new Set(parts.map(({ index }) => index)).size === parts.length, 'Part indices must be unique');

export const bounceSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('mix'),
    parts: partMixSchema,
    trackId: z.string().trim().min(1).max(128).optional(),
    prompt: z.string().trim().max(PROMPT_MAX).optional(),
    title: z.string().trim().max(TITLE_MAX).optional(),
  }).strict(),
  z.object({ mode: z.literal('stems') }).strict(),
]);
