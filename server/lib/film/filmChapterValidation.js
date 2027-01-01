/** Validate saved-draft identity and chapter scope for a Film timeline handoff. */
import { z } from '../schema/index.js';

export const filmCopyQuerySchema = z.object({ independent: z.literal('true').optional() }).strict();

export const filmChapterCutSchema = z.object({
  target: z.enum(['film', 'chapter']),
  chapterId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).nullable().optional(),
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  soundtrackRevision: z.string().max(128).nullable(),
  // Optional so API callers that predate finishing revisions still work; the client always sends it.
  finishingRevision: z.string().max(128).nullable().optional(),
}).strict().refine(value => value.target === 'film' ? value.chapterId === undefined : value.chapterId !== undefined, {
  path: ['chapterId'], message: 'Choose a chapter only for a chapter cut',
});

// Update cut: the row's own target is reused, so the body carries only the saved identity and the row's `updatedAt`.
export const filmCutUpdateSchema = z.object({
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  soundtrackRevision: z.string().max(128).nullable(),
  finishingRevision: z.string().max(128).nullable().optional(),
  expectedUpdatedAt: z.string().min(1).max(64),
}).strict();
