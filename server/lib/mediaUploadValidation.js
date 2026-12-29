/**
 * Request schema for the optional `origin` and `target` fields of the gallery image and video upload routes.
 *
 * Multipart bodies carry each as a JSON string; a JSON body carries the object itself.
 */

import { z } from './schema/index.js';
import { isValidKey, REF_MAX_LENGTH } from './mediaItemKey.js';
import { FILM_SHOT_ID_PATTERN } from './film/filmPrevizVocabulary.js';

const id = z.string().min(1).max(128);

// A media key (`image:<file>` / `video:<id>`) or a bare video history id / image filename.
const sourceId = z.string().min(1).max(REF_MAX_LENGTH)
  .refine((value) => isValidKey(value) || /^[A-Za-z0-9._-]+$/.test(value), 'must be a media id or image filename');

const originSchema = z.object({
  prompt: z.string().max(8000).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  provider: z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/i, 'provider must be a short slug').optional(),
  sourceIds: z.array(sourceId).max(32).optional(),
  note: z.string().max(2000).optional(),
}).strict();

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('music-video'), projectId: id, sceneId: id, use: z.boolean().optional() }).strict(),
  z.object({
    kind: z.literal('film'), workId: id, draftId: id, use: z.boolean().optional(),
    shotId: z.string().regex(FILM_SHOT_ID_PATTERN, 'must be a shot id'),
  }).strict(),
]);

// An unparseable string is left as a string, so the object schema refuses it.
const jsonField = (schema) => z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}, schema.optional());

export const mediaUploadFields = { origin: jsonField(originSchema), target: jsonField(targetSchema) };

/** The text fields of a multipart upload; unrelated fields stay ignored. */
export const mediaUploadFieldsSchema = z.object(mediaUploadFields);

// Image uploads only: store an animated GIF as it is instead of its first frame as a PNG.
export const imageUploadFields = { ...mediaUploadFields, keepAnimation: jsonField(z.boolean()) };
export const imageUploadFieldsSchema = z.object(imageUploadFields);
