/** Validate saved-draft identity and chapter scope for a Film timeline handoff. */
import { z } from '../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';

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

export const FILM_PREVIEW_MAX_FRAMES = 12;

// Preview of some shots with their effects. Each `.describe()` is published to agents by the API description.
export const filmPreviewSchema = z.object({
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i)
    .describe('The version to look at. It does not have to be the active one.'),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/)
    .describe('That version\'s contentHash, from its shot list.'),
  finishingRevision: z.string().max(128).nullable()
    .describe('That version\'s finishingRevision, from its shot list or the last finishing save; null when it has none.'),
  startShotId: z.string().regex(FILM_SHOT_ID_PATTERN)
    .describe('The shot to look at, e.g. "kite".'),
  endShotId: z.string().regex(FILM_SHOT_ID_PATTERN).optional()
    .describe('The last shot, to look at several together (at most 20 s of film); absent is the start shot alone.'),
  atSec: z.array(z.number().min(-20).max(40)).min(1).max(FILM_PREVIEW_MAX_FRAMES).optional()
    .describe('The moments on the contact sheet, in seconds from the start shot\'s start, e.g. [0, 1.5]. Negative is before its cut. One moment gives one large picture; absent picks them from the effects.'),
}).strict();

// Update cut: the row's own target is reused, so the body carries only the saved identity and the row's `updatedAt`.
export const filmCutUpdateSchema = z.object({
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  soundtrackRevision: z.string().max(128).nullable(),
  finishingRevision: z.string().max(128).nullable().optional(),
  expectedUpdatedAt: z.string().min(1).max(64),
}).strict();
