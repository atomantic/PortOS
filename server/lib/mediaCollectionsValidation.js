// Zod request schemas for the media collections routes.

import { z } from './schema/index.js';
import * as limits from './mediaCollectionConstraints.js';
import { isValidKey } from './mediaItemKey.js';
import { listViewQuerySchema, paginationQuerySchema } from './queryValidation.js';

const nameSchema = z.string().trim().min(1).max(limits.NAME_MAX_LENGTH);

const descriptionSchema = z.string().trim().max(limits.DESCRIPTION_MAX_LENGTH);

// `:` is the API key separator (`<kind>:<ref>` is split on first `:`), so a
// ref containing one would be unaddressable for DELETE/coverKey lookups.
const refSchema = z.string().trim().min(1).max(limits.REF_MAX_LENGTH).refine((s) => !s.includes(':'), { message: 'ref may not contain ":"' });

const kindSchema = z.enum(['image', 'video']);

export const createSchema = z.object({
  name: nameSchema,
  description: descriptionSchema.optional().default(''),
});

export const patchSchema = z.object({
  name: nameSchema.optional(),
  description: descriptionSchema.optional(),
  // coverKey: null clears it (auto = newest); a string pins a specific item.
  coverKey: z.union([z.string().trim().min(1).max(limits.REF_MAX_LENGTH + 8), z.null()]).optional(),
  // Provenance override (#3311) — lets the user correct a collection the
  // migration's marker classification stamped wrong. Deliberately absent from
  // `createSchema`: a POST is a person creating a collection, which the service
  // stamps 'user' on its own, so accepting the field there would only let a
  // client mislabel its own new collection.
  source: z.enum(limits.COLLECTION_SOURCES).optional(),
}).refine((p) => Object.keys(p).length > 0, { message: 'patch must include at least one field' });

export const itemSchema = z.object({
  kind: kindSchema,
  ref: refSchema,
});

export const localizeSchema = z.object({ keys: z.array(z.string().min(1).max(limits.REF_MAX_LENGTH + 8)).max(limits.ITEMS_MAX).optional() });

// The id Photos gives an album, passed back to it as one literal argument.
export const applePhotosImportSchema = z.object({ albumId: z.string().min(1).max(256).refine((s) => !s.includes('\0')) });

// GET /api/media/collections. Rows omit each collection's `items` unless `view=full`; `member=<kind>:<ref>`
// (summary only) adds a per-row `hasMember` so a picker needn't download every item list.
export const listQuerySchema = paginationQuerySchema.extend({
  ...listViewQuerySchema.shape,
  member: z.string().refine(isValidKey, 'member must be a valid `<kind>:<ref>` media key').optional(),
}).refine((q) => q.member === undefined || q.view === 'summary', { message: 'member requires view=summary', path: ['member'] });

// A user-triggered analysis uses exactly the chosen provider/model.
export const collectionPromptAnalysisSchema = z.strictObject({
  providerId: z.string().trim().min(1).max(200),
  model: z.string().trim().max(256).optional(),
  effort: z.string().trim().max(64).optional(),
});
