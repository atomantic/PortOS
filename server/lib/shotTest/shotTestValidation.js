/** Request schemas for "Test this shot first": one body for preview and submit, plus the recorded observations. */
import { z } from '../schema/index.js';
import { FILM_CLIP_LANES } from '../film/filmClipLanes.js';
import { IMAGE_GEN_MODES } from '../generationModes.js';
import { shotTestReferenceSchema } from '../film/reference/referenceTakeValidation.js';
import { FILM_SHOT_ID_PATTERN } from '../film/filmPrevizVocabulary.js';
import { MUSIC_VIDEO_RENDER_TIERS } from '../musicVideo/musicVideoRenderTier.js';
import { COVERAGE, OBSERVATION_RESULTS, REQUIREMENT_KINDS, ROUTES, SHOT_TEST_LIMITS } from './shotTest.js';

const requirement = z.object({
  id: z.string().trim().min(1).max(40).regex(/^[\w-]+$/),
  kind: z.enum(REQUIREMENT_KINDS),
  text: z.string().trim().min(1).max(SHOT_TEST_LIMITS.condition),
}).strict();

const testFields = {
  condition: z.string().trim().min(1).max(SHOT_TEST_LIMITS.condition),
  window: z.object({ startSec: z.number().min(0).max(36000), endSec: z.number().min(0).max(36000) }).strict().nullable().optional(),
  constraints: z.array(z.string().trim().min(1).max(SHOT_TEST_LIMITS.constraint)).max(SHOT_TEST_LIMITS.constraints).optional(),
  requirements: z.array(requirement).min(1).max(SHOT_TEST_LIMITS.requirements).optional(),
  route: z.enum(ROUTES).optional(),
  productionModel: z.string().trim().min(1).max(128).nullable().optional(),
};

/** Preview and submit share one body, so what the director previewed is exactly what is queued. */
export const filmShotTestSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
  ...testFields,
  lane: z.enum(FILM_CLIP_LANES).optional(),
  mode: z.enum(IMAGE_GEN_MODES).nullable().optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  batchShotIds: z.array(z.string().regex(FILM_SHOT_ID_PATTERN)).max(500).optional(),
  acceptUnpriced: z.boolean().default(false),
  rerun: z.boolean().default(false),
  // The finishing the preview was priced at: a changed one refuses the clip test (writersRoomFilmClipsSchema).
  expectedFinishingRevision: z.string().max(128).nullable().optional(),
  // A rehearsal's motion plus identity stills through Runway Creative, in place of a batch lane.
  reference: shotTestReferenceSchema.optional(),
}).strict().refine((body) => !body.reference || (!body.lane && !body.model && !body.mode && body.route !== 'still'), 'A motion reference names its own renderer and always makes a clip');

export const filmShotTestSuggestSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  shotIds: z.array(z.string().regex(FILM_SHOT_ID_PATTERN)).min(1).max(500).optional(),
}).strict();

export const shotTestRecordSchema = z.object({
  coverage: z.enum(COVERAGE),
  media: z.string().trim().min(1).max(300).nullable().optional(),
  refused: z.boolean().default(false),
  observations: z.array(z.object({
    requirementId: z.string().trim().min(1).max(40),
    result: z.enum(OBSERVATION_RESULTS),
    note: z.string().trim().max(SHOT_TEST_LIMITS.note).optional(),
  }).strict()).max(SHOT_TEST_LIMITS.requirements).default([]),
}).strict();

const sceneId = z.string().trim().min(1).max(64);

/** Music Video: one body for preview and submit, keyed by the scene the test renders. */
export const musicVideoShotTestSchema = z.object({
  sceneId,
  ...testFields,
  tier: z.enum(MUSIC_VIDEO_RENDER_TIERS).optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  batchSceneIds: z.array(sceneId).max(500).optional(),
  rerun: z.boolean().default(false),
}).strict();

export const musicVideoShotTestSuggestSchema = z.object({
  sceneIds: z.array(sceneId).min(1).max(500).optional(),
}).strict();
