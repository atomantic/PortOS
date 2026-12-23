/** Request schemas for a Film take made from a rehearsal's motion plus identity stills through Runway Creative. */
import { z } from '../../schema/index.js';
import { runwayCreativeModelIdSchema, runwayCreativeRatioSchema, RUNWAY_IMAGE_REFERENCE_MAX_COUNT } from '../../runwayCreativeValidation.js';
import { REFERENCE_ROLES } from './referenceTake.js';

const takeFile = z.string().min(1).max(256).regex(/^[^/\\]+\.(mp4|mov|m4v|webm)$/i, 'must be a saved clip take file name');
const image = z.object({
  filename: z.string().min(1).max(256).regex(/^[^/\\]+\.[a-z0-9]+$/i, 'must be an image file name'),
  // Absent for a linked guide: the server names it from the cast, place or fact it belongs to.
  role: z.enum(REFERENCE_ROLES).optional(),
  name: z.string().trim().min(1).max(120).optional(),
}).strict();

const requestFields = {
  source: takeFile,
  model: runwayCreativeModelIdSchema,
  prompt: z.string().trim().min(1).max(8000).refine((text) => !text.includes('\0') && text.isWellFormed(), 'Invalid prompt text'),
  images: z.array(image).max(RUNWAY_IMAGE_REFERENCE_MAX_COUNT)
    .refine((items) => new Set(items.map((item) => item.filename)).size === items.length, 'Choose each reference image once').default([]),
  duration: z.number().int().min(1).max(30),
  ratio: runwayCreativeRatioSchema.optional(),
  resolution: z.string().regex(/^[1-9]\d{2,3}p$/).optional(),
  audio: z.boolean().default(false),
  // false leaves the owner's house rules out of this take (#25770).
  houseRules: z.boolean().optional(),
};
const approval = { expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), expectedCredits: z.number().min(0).finite() };
const draft = {
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
};

export const filmReferenceTakeQuerySchema = z.object({ source: takeFile }).strict();
/** The dry run. The approval fields are accepted and ignored so one body serves both calls. */
export const filmReferenceTakePreviewSchema = z.object({
  ...draft, ...requestFields, expectedRevision: approval.expectedRevision.optional(), expectedCredits: approval.expectedCredits.optional(),
}).strict();
/** The paid submit: the previewed revision and credits are what the operator approved. */
export const filmReferenceTakeSchema = z.object({ ...draft, ...requestFields, ...approval }).strict();
/** The same request inside a shot test, whose own body already names the draft and shot. */
export const shotTestReferenceSchema = z.object({
  ...requestFields, expectedRevision: approval.expectedRevision.optional(), expectedCredits: approval.expectedCredits.optional(),
}).strict();
export const filmReferenceRunIdSchema = z.string().regex(/^frt-[0-9a-f-]{36}$/);
export const filmReferenceRunActionSchema = z.object({ action: z.enum(['check', 'dismiss']) }).strict();
