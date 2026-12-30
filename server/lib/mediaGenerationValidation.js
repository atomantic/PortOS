/**
 * Zod schemas for the image/video generation routes: cancel, model downloads, hosted providers, delete, primary and extend bodies.
 *
 * Moved out of the retired catch-all validation.js (#16828); the route family that consumes these schemas imports this module directly.
 */

import { z } from './schema/index.js';
import { mediaFilenameSchema } from './sharedSchemas.js';
import { FILM_SHOT_ID_PATTERN } from './film/filmPrevizVocabulary.js';

// Media cancellation bodies (#9932). An OMITTED jobId keeps the legacy
// "newest/running job" selection; a SUPPLIED jobId must be a usable id — a
// malformed one (array, object, null, blank) is a 400, never silently treated
// as absent, because absent selects a different live render to cancel.
const mediaCancelJobIdSchema = z.string().trim().min(1).max(200);
export const imageCancelBodySchema = z.object({
  jobId: mediaCancelJobIdSchema.optional(),
  jobIds: z.array(mediaCancelJobIdSchema).max(100).optional(),
  all: z.boolean().optional(),
});
export const videoCancelBodySchema = z.object({
  jobId: mediaCancelJobIdSchema.optional(),
});

// Provider whose delete is being run for a finished render (services/hostedRenderRemoteDelete.js).
export const hostedProviderParamSchema = z.enum(['runway', 'fal', 'higgsfield']);

// Video downloader (#1946) — paste a YouTube/x.com URL, download the full
// video. The host allowlist is enforced in the service (assertSupportedVideoUrl)
// so the error names the supported hosts; the schema just guards the shape.
export const videoDownloadSchema = z.object({
  url: z.string().url().max(2048)
});

// POST /api/devtools/video-download/downloads/:id/analysis — resolves the asset
// strictly by downloader ID and accepts no caller-supplied path or URL.
export const videoDownloadIdParamSchema = z.string().trim().min(1).max(200);
export const videoDownloadAnalysisBodySchema = z.object({}).strict();

export const imageVisibilityBodySchema = z.object({ hidden: z.boolean().default(false) });

export const modelDownloadParamsSchema = z.object({ modelId: z.string().min(1).max(256) });
export const icLoraDownloadParamsSchema = z.object({ mode: z.string().min(1).max(256) });
export const textEncoderDownloadParamsSchema = z.object({ id: z.string().min(1).max(256) });

// DELETE /api/image-gen/:filename, /api/video-gen/history/:id — `force=1` deletes
// a file records still use (services/mediaUsage.js); without it a used file is refused.
export const mediaDeleteQuerySchema = z.object({ force: z.enum(['0', '1']).optional() }).passthrough();

// POST /api/media/holders/primary — keep one holder's copy, release the others.
export const mediaMakePrimarySchema = z.object({
  kind: z.enum(['video', 'image']),
  filename: mediaFilenameSchema,
  instanceId: z.string().min(1).max(128),
}).strict();

// POST /api/media/{usages,holders}/lookup — metadata for just the visible cards.
const MEDIA_KEY_LOOKUP_MAX = 500;
export const mediaKeyLookupSchema = z.object({
  keys: z.array(z.string().min(1).max(512)).max(MEDIA_KEY_LOOKUP_MAX),
}).strict();

// `<source>:<id>` of a usage record (services/mediaUsage.js), such as `music-video:<id>`.
export const mediaProjectSchema = z.string().regex(/^[a-z0-9-]{1,40}:[A-Za-z0-9_.:-]{1,200}$/);

// GET /api/media/unused and POST /api/media/unused/delete. The client sends a large cleanup in batches of this size.
export const UNUSED_MEDIA_DELETE_MAX = 50;
export const unusedMediaQuerySchema = z.object({ project: mediaProjectSchema.optional() });
export const unusedMediaDeleteSchema = z.object({
  keys: z.array(z.string().regex(/^(?:image|video):[^/]{1,500}$/)).min(1).max(UNUSED_MEDIA_DELETE_MAX),
}).strict();

// #16150: extend a hosted clip. A Music Video caller names the take it extends, a Film caller (`filmShot`, never both) the shot whose take it is;
// the owner's house rules follow the prompt unless `houseRules` is false.
export const videoExtendBodySchema = z.object({
  direction: z.enum(['after', 'before']).optional(),
  reviewedPlan: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  prompt: z.string().min(1).max(20000),
  dryRun: z.boolean().optional(),
  musicVideo: z.object({
    projectId: z.string().min(1).max(200),
    sceneId: z.string().min(1).max(200),
    takeId: z.string().min(1).max(128),
    houseRules: z.boolean().optional(),
  }).strict().optional(),
  filmShot: z.object({
    workId: z.string().min(1).max(200),
    draftId: z.string().min(1).max(200),
    shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
    houseRules: z.boolean().optional(),
  }).strict().optional(),
}).strict().refine((body) => !(body.musicVideo && body.filmShot), { message: 'Name a Music Video take or a Film shot, not both', path: ['filmShot'] });
