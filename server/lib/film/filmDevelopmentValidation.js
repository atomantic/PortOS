/**
 * Film Development library: accepted kinds, file types and request schemas.
 *
 * A Film work's Development library keeps working materials (seating maps,
 * wardrobe references, continuity plans, comparison clips, offline
 * interactive viewers) beside the screenplay without occupying a take slot.
 */

import { z } from '../schema/index.js';
import { CURSOR_MAX_TOKEN_LENGTH } from '../http/keysetCursor.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';

export const FILM_DEVELOPMENT_KINDS = ['map', 'plan', 'diagram', 'reference', 'comparison', 'viewer', 'other'];
export const FILM_DEVELOPMENT_STATUSES = ['pending', 'approved', 'changes-requested'];
// Extension → served media type. SVG is only ever shown as an image (never inlined).
export const FILM_DEVELOPMENT_TYPES = Object.freeze({
  html: 'text/html',
  md: 'text/markdown',
  mp4: 'video/mp4',
  png: 'image/png',
  jpg: 'image/jpeg',
  svg: 'image/svg+xml',
  zip: 'application/zip',
});
export const FILM_DEVELOPMENT_ID_PATTERN = /^fdv-[0-9a-f-]{36}$/;
const FILM_DEVELOPMENT_MAX_SHOT_LINKS = 64;

const draftId = z.string().regex(/^wr-draft-[0-9a-f-]+$/i, 'Invalid draft id').max(80);
const shotId = z.string().regex(FILM_SHOT_ID_PATTERN, 'Invalid shot id');
const shotIds = z.array(shotId).max(FILM_DEVELOPMENT_MAX_SHOT_LINKS)
  .transform((ids) => [...new Set(ids)]);
const noteText = z.string().trim().min(1).max(2000);
const noteTarget = z.string().trim().max(120).nullable().optional();
// Multipart text fields arrive as strings; JSON arrays are accepted for the list fields.
const jsonField = (schema) => z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}, schema);

// The text fields of a multipart import (the file itself is the `file` part).
// `artifactId` adds a version to that artifact; otherwise kind (+ title, else
// the file name) creates one. Links apply to a new artifact only.
export const filmDevelopmentImportSchema = z.object({
  artifactId: z.string().regex(FILM_DEVELOPMENT_ID_PATTERN, 'Invalid development file id').optional(),
  kind: z.enum(FILM_DEVELOPMENT_KINDS).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  status: z.enum(FILM_DEVELOPMENT_STATUSES).optional(),
  draftId: draftId.optional(),
  shotIds: jsonField(shotIds).optional(),
  notes: jsonField(z.array(z.union([
    noteText,
    z.object({ text: noteText, target: noteTarget }).strict(),
  ])).max(50)).optional(),
}).strict()
  .refine((b) => b.artifactId || b.kind, { message: 'kind is required for a new development file', path: ['kind'] })
  .refine((b) => !b.artifactId || (b.draftId === undefined && b.shotIds === undefined), {
    message: 'Change links on an existing file with PATCH', path: ['artifactId'],
  });

// A request without a view retains the full library for existing clients.
export const filmDevelopmentResultSchema = z.strictObject({ view: z.literal('summary').optional() });
// Keep one object shape for OpenAPI while enforcing each view's own parameters.
export const filmDevelopmentQuerySchema = z.strictObject({
  view: z.enum(['summary', 'detail', 'page']).optional(),
  artifactId: z.string().min(1).max(100).optional(),
  cursor: z.string().min(1).max(CURSOR_MAX_TOKEN_LENGTH).optional(),
  q: z.string().trim().max(200).optional(),
  kind: z.enum(FILM_DEVELOPMENT_KINDS).optional(),
  status: z.enum(FILM_DEVELOPMENT_STATUSES).optional(),
  shotId: shotId.optional(),
  removed: z.literal('1').optional(),
  sort: z.enum(['recent', 'largest']).optional(),
}).refine(({ view, artifactId, ...filters }) => {
  if (view === 'page') return artifactId === undefined;
  if (Object.keys(filters).length) return false;
  return view === 'detail' ? artifactId !== undefined : artifactId === undefined;
}, { message: 'Invalid parameters for this development view' });

// Rename or relink. `draftId: null` / `shotIds: []` clear the link.
const editFile = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  draftId: draftId.nullable().optional(),
  shotIds: shotIds.optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'Nothing to update' });

export const filmDevelopmentUpdateSchema = z.union([editFile, z.strictObject({ deleted: z.literal(false) })]);

const versionNumber = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

// `version` addresses an earlier version; omitted = the current one.
export const filmDevelopmentNoteSchema = z.object({ text: noteText, target: noteTarget, version: versionNumber.optional() }).strict();

export const filmDevelopmentNoteUpdateSchema = z.object({ resolved: z.boolean() }).strict();

export const filmDevelopmentReviewSchema = z.object({
  status: z.enum(FILM_DEVELOPMENT_STATUSES),
  note: z.string().trim().max(2000).optional(),
  version: versionNumber.optional(),
}).strict();

// Make an earlier version current again, as a new version with the same bytes.
export const filmDevelopmentRestoreSchema = z.object({ version: versionNumber }).strict();

// `download=1` serves the original as an attachment.
export const filmDevelopmentFileQuerySchema = z.object({
  version: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  download: z.enum(['1']).optional(),
  size: z.enum(['thumb']).optional(),
}).strict();
