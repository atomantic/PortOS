/** Validate Music Designer inputs before reaching the official Suno tools. */
import { z } from './schema/index.js';

const origin = z.string().max(253).url();
const id = z.string().uuid();
export const sunoStartSchema = z.object({ origin }).strict();
export const sunoCallbackSchema = z.object({ origin, state: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().min(1).max(4096) }).strict();
export const sunoLibrarySchema = z.object({ query: z.string().trim().min(1).max(200).optional(), cursor: z.string().min(1).max(2048).optional() }).strict();
export const sunoSongSchema = z.object({ id }).strict();

const style = z.string().max(1000).refine((value) => value.trim().length > 0);
const lyrics = z.string().max(5000).refine((value) => value.trim().length > 0);
const title = z.string().max(200).optional();
const submission = { submissionId: id, lyrics: lyrics.optional(), title };
export const sunoGenerateSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), ...submission, instrumental: z.literal(true).optional(), prompt: z.string().max(3000).refine((value) => value.trim().length > 0) }).strict(),
  z.object({ operation: z.literal('cover'), ...submission, id, style }).strict(),
  z.object({ operation: z.literal('extend'), ...submission, id, style, continueAt: z.number().finite().min(0.4) }).strict(),
]).refine((value) => !(value.instrumental && value.lyrics), {
  path: ['instrumental'], message: 'An instrumental Suno request cannot carry lyrics',
}).refine((value) => value.operation !== 'create' || !(value.lyrics || value.instrumental) || value.prompt.length <= 1000, {
  path: ['prompt'], message: 'Suno style must be at most 1000 characters for custom lyrics or an instrumental',
});
