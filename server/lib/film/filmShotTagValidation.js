/**
 * `filmShot` media-job tag (#24562): the Film shot an Image Gen or Video Gen render is made for.
 *
 * The completion hook (services/film/filmTakeHook.js) files the finished render under
 * that shot as a TAKE note in the tagged draft version.
 */
import { z } from '../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';

export const filmShotTagSchema = z.object({
  workId: z.string().min(1).max(200),
  draftId: z.string().min(1).max(200),
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
});

/** The optional request field; a multipart form sends the tag as one JSON string. */
export const filmShotTagFieldSchema = z.preprocess((value) => {
  if (value === '') return undefined;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}, filmShotTagSchema.optional());
