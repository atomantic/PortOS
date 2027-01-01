// Request and stored metadata contracts for non-destructive Voice Studio edits.

import { z } from '../schema/index.js';
import { MAX_SAMPLE_FRAMES, MIN_SAMPLE_FRAMES, SAMPLE_CONTROLS, MAX_SAMPLE_OUTPUTS } from './sampleControls.js';

const text = z.string().min(1).max(1000).refine(value => Boolean(value.trim()), 'Enter a line to speak.');
const performanceFields = {
  text, instructions: z.string().max(2000), direction: z.string().max(2000).optional(),
  seed: z.number().int().min(0).max(2147483647),
};
export const performanceSchema = z.union([
  z.object({ ...performanceFields, engine: z.enum(['auk', 'qwen-design']) }).strict(),
  z.object({ ...performanceFields, engine: z.literal('zonos-small'),
    referenceId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/).optional(),
    rightsConfirmed: z.literal(true).optional(),
  }).strict().refine(v => !v.referenceId || v.rightsConfirmed, 'Confirm permission to use this voice.'),
]).refine(v => v.instructions.trim() || v.direction?.trim() || v.referenceId, 'Describe the voice or select a reference.');
export const zonosActionSchema = z.object({ size: z.enum(['mini', 'small']), action: z.enum(['install', 'remove', 'cancel']) }).strict();
export const studioRenderSchema = z.union([
  performanceSchema,
  z.object({ engine: z.enum(['piper', 'qwen3-tts', 'zonos-mini']), text, voice: z.string().trim().min(1).max(160) }).strict(),
]);

// Defaulting each control to its neutral initial value keeps saved sample profiles
// from earlier revisions readable when new modulation controls are introduced.
const settings = z.object(Object.fromEntries(Object.entries(SAMPLE_CONTROLS).map(([key, { min, max, initial }]) =>
  [key, z.number().min(min).max(max).default(initial ?? 0)]))).strict();
const label = z.string().trim().min(1).max(160);
const frames = z.number().int().min(MIN_SAMPLE_FRAMES).max(MAX_SAMPLE_FRAMES);
const outputFrames = Math.round(MAX_SAMPLE_FRAMES / SAMPLE_CONTROLS.pace.min);
const encoded = limit => z.string().min(1).max(4 * Math.ceil((44 + limit * 2) / 3));
const edit = {
  label, settings, start: z.number().int().min(0).max(MAX_SAMPLE_FRAMES - MIN_SAMPLE_FRAMES), end: frames,
};
export const sampleOutputSchema = z.object({ ...edit, audioBase64: encoded(outputFrames) }).strict();
export const sampleOutputPatchSchema = z.object({ label }).strict();
export const sampleCreateSchema = z.object({ label, baseBase64: encoded(MAX_SAMPLE_FRAMES), output: sampleOutputSchema,
  generator: studioRenderSchema.optional(), from: z.string().uuid().optional() }).strict();
export const sampleOutputParamsSchema = z.object({
  id: z.string().uuid(), outputId: z.string().uuid(),
}).strict();

export const storedSampleSchema = z.object({
  frames, generator: studioRenderSchema.optional(),
  outputs: z.array(z.object({
    ...edit, id: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    frames: z.number().int().positive().max(outputFrames), createdAt: z.string().max(64),
  }).strict()).max(MAX_SAMPLE_OUTPUTS),
}).strict();
