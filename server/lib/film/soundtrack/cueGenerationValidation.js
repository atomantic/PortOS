/** Validate Film's Runway audio preview, candidate actions and bound picture provenance. */
import { z } from '../../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from '../filmPrevizVocabulary.js';

const shotId = z.string().regex(FILM_SHOT_ID_PATTERN);
const id = z.string().uuid();
const prompt = z.string().trim().min(1).max(8000).refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid prompt');
const revision = z.string().max(128).nullable();
const snapshot = {
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), finishingRevision: revision, soundtrackRevision: revision,
};
export const filmCuePreviewSchema = z.object({
  ...snapshot, startShotId: shotId, endShotId: shotId, role: z.enum(['score', 'effects']),
  model: z.literal('seed-audio-1.5'), prompt, includeSoundNotes: z.boolean(),
}).strict();
export const filmCueActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('generate'), id }).strict(),
  z.object({ action: z.literal('refresh'), id }).strict(),
  z.object({ action: z.literal('import'), id, outputIndex: z.number().int().min(0).max(31) }).strict(),
  z.object({ action: z.literal('discard'), id }).strict(),
  z.object({ action: z.literal('attach'), id, ...snapshot, label: z.string().trim().min(1).max(200), gain: z.number().min(0).max(1) }).strict(),
]);
export const filmCueSourceSchema = z.object({
  model: z.literal('seed-audio-1.5'), prompt, durationSec: z.number().positive().max(360),
  picture: z.array(z.object({ shotId, take: z.string().max(512), durationSec: z.number().positive(),
    clipStartSec: z.number().min(0), holdLastFrame: z.boolean(), mirror: z.boolean() }).strict()).min(1).max(3600),
  taskId: z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/),
}).strict();
