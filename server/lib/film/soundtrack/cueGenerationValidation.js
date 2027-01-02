/** Validate Film's Runway audio preview, candidate actions, spoken reads and the provenance a bound take keeps. */
import { z } from '../../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from '../filmPrevizVocabulary.js';
import { FRAME_ASPECTS } from '../filmFrame.js';
import { cropFields } from '../shotEffectsValidation.js';
import { runwayCreativeModelIdSchema } from '../../runwayCreativeValidation.js';
import { performanceSchema } from '../../voice/sampleValidation.js';
import { voiceOverLineSchema } from '../../projectVoiceOver.js';
import { CLIP_SPEED_FPS_RANGE } from '../../musicVideo/musicVideoLayers.js';

const shotId = z.string().regex(FILM_SHOT_ID_PATTERN);
const id = z.string().uuid();
const prompt = z.string().trim().min(1).max(8000).refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid prompt');
const revision = z.string().max(128).nullable();
const snapshot = {
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), finishingRevision: revision, soundtrackRevision: revision,
};
/** `seed` keeps the picture-synced Seed Audio pass; `effects` and `music` are the dedicated Creative tools; `voice` speaks the prompt. */
const FILM_CUE_SOURCES = ['seed', 'effects', 'music', 'voice'];
const FILM_CUE_TOOLS = ['generate_speech', 'generate_sound_effect', 'generate_music'];
export const filmCuePreviewSchema = z.object({
  ...snapshot, startShotId: shotId, endShotId: shotId, role: z.enum(['score', 'effects', 'voiceover']),
  model: runwayCreativeModelIdSchema, prompt, includeSoundNotes: z.boolean(),
  source: z.enum(FILM_CUE_SOURCES).default('seed'), syncPicture: z.boolean().default(true),
}).strict().refine(value => value.source !== 'effects' || value.role === 'effects', 'Sound effects generate an effects cue')
  .refine(value => value.source !== 'music' || value.role === 'score', 'Instrumental music generates a score cue')
  .refine(value => (value.source === 'voice') === (value.role === 'voiceover'), 'A spoken line generates a voiceover cue')
  .refine(value => value.source !== 'voice' || !value.includeSoundNotes, 'A spoken line is sent exactly as written');
export const filmCueActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('generate'), id }).strict(),
  z.object({ action: z.literal('refresh'), id }).strict(),
  z.object({ action: z.literal('import'), id, outputIndex: z.number().int().min(0).max(31) }).strict(),
  z.object({ action: z.literal('discard'), id }).strict(),
  z.object({ action: z.literal('attach'), id, ...snapshot, label: z.string().trim().min(1).max(200), gain: z.number().min(0).max(1),
    // An existing track (a cue's id, else its role) takes the audio as an alternative; `keep` leaves its current take playing.
    trackKey: z.string().min(1).max(80).optional(), keep: z.boolean().optional() }).strict(),
]);
export const filmCueSourceSchema = z.object({
  model: runwayCreativeModelIdSchema, prompt, durationSec: z.number().positive().max(360),
  tool: z.enum(FILM_CUE_TOOLS).optional(), pictureDependent: z.boolean().optional(), generatedSeconds: z.number().int().positive().max(360).optional(),
  picture: z.array(z.object({ shotId, take: z.string().max(512).nullable(), durationSec: z.number().positive(),
    clipStartSec: z.number().min(0), holdLastFrame: z.boolean(), mirror: z.boolean(),
    crop: z.object({ aspect: z.enum(FRAME_ASPECTS), ...cropFields }).strict().optional(),
    speedFps: z.number().int().min(CLIP_SPEED_FPS_RANGE.min).max(CLIP_SPEED_FPS_RANGE.max).optional(), reverse: z.boolean().optional() }).strict()).min(1).max(3600),
  taskId: z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/),
}).strict();
/** What made a generated take: who rendered it, with which model or voice, from exactly which input. Never a credential. */
export const filmTakeGenerationSchema = z.object({
  provider: z.string().trim().min(1).max(200), model: z.string().trim().min(1).max(200), input: z.string().min(1).max(8000),
}).strict();
/** One line spoken by a local voice into the audio library. */
export const filmVoiceReadSchema = z.union([voiceOverLineSchema.pick({ text: true, voice: true }).extend({ again: z.boolean().optional() }).strict(), performanceSchema]);
