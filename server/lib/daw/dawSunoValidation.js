/** Validate DAW-to-Suno ingredient records and submissions before any audio is read or sent. */
import { z } from '../schema/index.js';
import { DAW_SUNO_CHIP_IDS, DAW_SUNO_INGREDIENT_MAX_SEC, DAW_SUNO_INGREDIENT_MIN_SEC, DAW_SUNO_STYLE_MAX } from './dawSunoPrompt.js';

const id = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const uuid = z.string().uuid();
const second = z.number().min(0).max(6 * 3600);
// Only a DAW bounce's own output (`daw-<uuid>.<format>`) can become an ingredient.
const bouncedAudio = z.string().regex(/^daw-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:wav|mp3)$/);

export const dawIngredientPrepareSchema = z.strictObject({
  audioFilename: bouncedAudio,
  range: z.strictObject({ startSec: second, endSec: second }).refine(({ startSec, endSec }) => {
    const length = endSec - startSec;
    return length >= DAW_SUNO_INGREDIENT_MIN_SEC && length <= DAW_SUNO_INGREDIENT_MAX_SEC;
  }, `An ingredient spans ${DAW_SUNO_INGREDIENT_MIN_SEC} to ${DAW_SUNO_INGREDIENT_MAX_SEC} seconds`),
  laneIds: z.array(id).min(1).max(32).refine((ids) => new Set(ids).size === ids.length, 'Lane IDs must be unique'),
});

export const DAW_SUNO_MODES = Object.freeze(['browser-upload', 'mcp-create', 'mcp-cover', 'mcp-extend']);

export const dawSunoSubmitSchema = z.strictObject({
  mode: z.enum(DAW_SUNO_MODES),
  // Reused unchanged on an explicit retry so Suno and PortOS can recognize the repeat.
  submissionId: uuid,
  ingredientId: id.optional(),
  stylePrompt: z.string().max(DAW_SUNO_STYLE_MAX).default(''),
  chipIds: z.array(z.enum(DAW_SUNO_CHIP_IDS)).max(DAW_SUNO_CHIP_IDS.length).default([]),
  lyrics: z.string().max(5000).optional(),
  title: z.string().trim().max(200).optional(),
  sourceSunoSongId: uuid.optional(),
  continueAt: z.number().finite().min(0.4).optional(),
}).refine((value) => (value.mode === 'browser-upload') === Boolean(value.ingredientId), {
  path: ['ingredientId'], message: 'An audio upload sends one bounced ingredient; Suno MCP sends none',
}).refine((value) => value.mode !== 'browser-upload' || Boolean(value.title), {
  path: ['title'], message: 'Give the uploaded song a title so its drafts can be recognized',
}).refine((value) => !['mcp-cover', 'mcp-extend'].includes(value.mode) || Boolean(value.sourceSunoSongId), {
  path: ['sourceSunoSongId'], message: 'Choose the Suno song to cover or extend',
}).refine((value) => value.mode !== 'mcp-extend' || value.continueAt !== undefined, {
  path: ['continueAt'], message: 'Choose where the extension continues',
});
