/** Operator inputs for the separately billed Runway Creative MCP lane. */
import { z } from './schema/index.js';

export const RUNWAY_SEED_AUDIO_MODELS = ['seed-audio-1.0', 'seed-audio-1.5'];
export const RUNWAY_VIDEO_REFERENCE_MAX_BYTES = 128 * 1024 * 1024;
export const RUNWAY_VIDEO_AUDIO_SECONDS = { min: 4, max: 360 };
const id = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);
const kind = z.enum(['image', 'video', 'audio']);
export const runwayCreativeModelIdSchema = z.string().max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const text = max => z.string().trim().min(1).max(max).refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid prompt text');
const prompt = text(1000);
const audioPrompt = text(8000);
const origin = z.string().max(253).url();
export const runwayCreativeStartSchema = z.object({ origin }).strict();
export const runwayCreativeCallbackSchema = z.object({ origin, state: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().min(1).max(4096) }).strict();
export const runwayCreativeGenerateSchema = z.union([
  z.object({ kind: z.enum(['image', 'video']), model: runwayCreativeModelIdSchema, prompt }).strict(),
  z.object({ kind: z.literal('audio'), model: z.enum(RUNWAY_SEED_AUDIO_MODELS), prompt: audioPrompt, referenceTaskId: id.optional() }).strict(),
]);
export const runwayCreativeUploadGenerateSchema = z.object({
  kind: z.literal('audio'), model: z.literal('seed-audio-1.5'), prompt: audioPrompt,
}).strict();
const task = { kind, id };
export const runwayCreativeTaskSchema = z.object(task).strict();
export const runwayCreativeImportSchema = z.union([
  z.object({ kind: z.enum(['image', 'video']), id, prompt: prompt.optional() }).strict(),
  z.object({
    kind: z.literal('audio'), id, model: z.enum(RUNWAY_SEED_AUDIO_MODELS), prompt: audioPrompt,
    referenceTaskId: id.optional(), uploadedReference: z.boolean().optional(), outputIndex: z.number().int().min(0).max(31).default(0),
  }).strict(),
]);
