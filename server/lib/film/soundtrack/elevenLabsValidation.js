/** Validate a direct ElevenLabs read, and estimate its credits from the model's published per-character rate. */
import { z } from '../../schema/index.js';

/** Longest line PortOS sends. A model can accept less; the server checks that before it submits. */
export const ELEVENLABS_TEXT_MAX = 5000;
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

export const elevenLabsReadSchema = z.object({
  text: z.string().min(1).max(ELEVENLABS_TEXT_MAX)
    .refine((value) => value.trim() && !value.includes('\0') && value.isWellFormed(), 'Invalid text'),
  voiceId: identifier, modelId: identifier,
}).strict();

/** Credits one read should use, or null when ElevenLabs publishes no rate for the model. */
export const elevenLabsCredits = (text, model) => (typeof model?.creditsPerCharacter === 'number'
  ? Math.ceil(text.length * model.creditsPerCharacter) : null);
