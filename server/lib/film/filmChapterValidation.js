/** Validate saved-draft identity and chapter scope for a Film timeline handoff. */
import { z } from '../schema/index.js';

export const filmCopyQuerySchema = z.object({ independent: z.literal('true').optional() }).strict();

const cutShape = {
  target: z.enum(['film', 'chapter']),
  chapterId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).nullable().optional(),
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  soundtrackRevision: z.string().max(128).nullable(),
  // Optional so API callers that predate finishing revisions still work; the client always sends it.
  finishingRevision: z.string().max(128).nullable().optional(),
};
const chapterMatchesTarget = value => value.target === 'chapter' ? value.chapterId !== undefined : value.chapterId === undefined;
const CHAPTER_ONLY = { path: ['chapterId'], message: 'Choose a chapter only for a chapter cut' };

export const filmChapterCutSchema = z.object(cutShape).strict().refine(chapterMatchesTarget, CHAPTER_ONLY);

// The editable timeline can also be cut from chosen shots. A render or OTIO export cannot, so they keep the schema above.
export const filmEditableCutSchema = z.object({
  ...cutShape,
  target: z.enum(['film', 'chapter', 'shots'])
    .describe('film = every shot; chapter = the shots of chapterId; shots = a teaser of the shotIds, which also needs ?independent=true.'),
  shotIds: z.array(z.string().min(1).max(128)).min(1).max(100).optional()
    .describe('For target shots: 1 to 100 shot ids in the order they play, each once. The order may differ from the film.'),
}).strict()
  .refine(chapterMatchesTarget, CHAPTER_ONLY)
  .refine(value => (value.target === 'shots') === (value.shotIds !== undefined), {
    path: ['shotIds'], message: 'Send shotIds with target "shots", and only then',
  });

// Update cut: the row's own target is reused, so the body carries only the saved identity and the row's `updatedAt`.
export const filmCutUpdateSchema = z.object({
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  soundtrackRevision: z.string().max(128).nullable(),
  finishingRevision: z.string().max(128).nullable().optional(),
  expectedUpdatedAt: z.string().min(1).max(64),
}).strict();
