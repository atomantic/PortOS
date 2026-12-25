/** Validate adding or editing a Film credits shot, with optional gallery artwork. */
import { z } from '../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';
import { creditsOutroSchema } from '../musicVideo/creditsOutroValidation.js';

export const filmCreditsShotSchema = z.object({
  baseDraft: z.object({
    id: z.string().min(1).max(128),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN).optional(),
  credits: creditsOutroSchema,
  artworkImageId: z.string().max(255).regex(/^[\w-][\w.-]*\.(?:png|jpe?g|webp)$/i).nullable().optional(),
}).strict();
