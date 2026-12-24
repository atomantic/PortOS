/** Image, video and media library HTTP operation contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { footageSearchSchema } from '../footageArchive/validation.js';
import { galleryLookupSchema, galleryQuerySchema } from '../image/imageGalleryReadValidation.js';
import { generateSchema as imageGenerateSchema, imageUpscaleBodySchema } from '../image/imageGenValidation.js';
import { videoDownloadAnalysisBodySchema, videoDownloadIdParamSchema } from '../mediaGenerationValidation.js';
import { videoCanvasSchema } from '../mediaModels/videoCanvas.js';
import {
  RUNWAY_VIDEO_REFERENCE_MAX_BYTES, runwayCreativeGenerateSchema, runwayCreativePreviewResponseSchema, runwayCreativePreviewSchema, runwayCreativeUploadGenerateSchema,
} from '../runwayCreativeValidation.js';
import { promptPreviewBodySchema } from '../video/videoGenValidation.js';
import { cancelOperation, jsonBody, queryParameters, summarized, validationFailure } from './shared.js';

const imageGenerateBody = { schema: zodToOpenApiSchema(imageGenerateSchema, { io: 'input' }) };
const runwayUploadFields = zodToOpenApiSchema(runwayCreativeUploadGenerateSchema, { io: 'input' });
const queued = 'Media queue job ID, queue position and status; progress follows on the job event stream';

export const MEDIA_API_CONTRACTS = {
  '/api/image-gen/:filename/upscale-plan': {
    get: {
      summary: 'Plan a 2× gallery image upscale',
      description: 'Read the local still’s measured dimensions, expected 2× dimensions and pinned Real-ESRGAN runtime readiness. Requires no runtime execution or installation.',
      responses: {
        200: { description: 'Upscale plan with dimensions and runtime readiness' },
        400: { description: 'Invalid or oversized still', 'x-portos-error-codes': ['VALIDATION_ERROR', 'IMAGE_UPSCALE_SOURCE_INVALID', 'IMAGE_UPSCALE_SOURCE_TOO_LARGE'] },
        404: { description: 'Image bytes are unavailable locally', 'x-portos-error-codes': ['IMAGE_UPSCALE_SOURCE_MISSING'] },
      },
    },
  },
  '/api/image-gen/:filename/upscale': {
    post: {
      summary: 'Queue a 2× gallery image upscale',
      description: 'Recheck the local still and the pinned runtime, then queue a local GPU job that saves a separate gallery variant.',
      requestBody: { ...jsonBody(imageUpscaleBodySchema), required: false },
      responses: {
        202: { description: 'Media queue job ID, position and status' },
        400: { description: 'Invalid or oversized still, or runtime unavailable', 'x-portos-error-codes': ['VALIDATION_ERROR', 'IMAGE_UPSCALE_SOURCE_INVALID', 'IMAGE_UPSCALE_SOURCE_TOO_LARGE', 'REALESRGAN_NOT_READY'] },
        404: { description: 'Image bytes are unavailable locally', 'x-portos-error-codes': ['IMAGE_UPSCALE_SOURCE_MISSING'] },
      },
    },
  },
  '/api/video-gen/runway-creative/generate': {
    post: {
      summary: 'Submit one credit-bearing Runway Creative generation',
      description: 'Submit JSON for image, video, audio, or audio with a finished Runway video task ID. Multipart uploads a selected MP4 to Runway and uses it to condition one audio generation. No automatic retry or provider fallback.',
      requestBody: {
        required: true,
        content: {
          'application/json': { schema: zodToOpenApiSchema(runwayCreativeGenerateSchema, { io: 'input' }) },
          'multipart/form-data': {
            schema: {
              ...runwayUploadFields,
              required: [...runwayUploadFields.required, 'video'],
              properties: { ...runwayUploadFields.properties, video: {
                type: 'string', format: 'binary',
                description: `MP4 reference clip, at most ${RUNWAY_VIDEO_REFERENCE_MAX_BYTES} bytes.`,
              } },
            },
            encoding: { video: { contentType: 'video/mp4' } },
          },
        },
      },
      responses: {
        202: { description: 'Runway task ID and output kind' },
        400: { description: 'Unsupported model, reference clip, or input' },
      },
    },
  },
  '/api/video-gen/runway-creative/preview': {
    post: {
      summary: 'Preview one Runway Creative generation request and credit estimate',
      description: 'Verify image, video, or audio generation inputs against the live Runway Creative catalog and return the exact sent prompt, settings, and credit estimate without uploading or starting a generation.',
      requestBody: jsonBody(runwayCreativePreviewSchema, { io: 'input' }),
      responses: {
        200: {
          description: 'Exact sent prompt, model, settings, and optional credit estimate',
          content: { 'application/json': { schema: zodToOpenApiSchema(runwayCreativePreviewResponseSchema) } },
        },
        400: { description: 'Unsupported model, reference, or input' },
      },
    },
  },
  '/api/video-gen/prompt-preview': {
    post: {
      summary: 'Preview the video render prompt and local canvas',
      description: 'Build the prompt record without staging uploads or queueing a render. A Music Video shot whose prompt is sent as typed (`musicVideo.promptAsTyped`), from its card or from Video Gen, is previewed on every renderer through the submission composer and request builder. For a direct, single-chunk local text-to-video request, canvas reports the requested and effective dimensions on the selected model’s grid.',
      requestBody: jsonBody(promptPreviewBodySchema, { io: 'input' }),
      responses: {
        200: {
          description: 'Video prompt preview with optional local canvas',
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['backend'],
            properties: {
              backend: { type: 'string' },
              sentPrompt: { type: 'string' },
              sentNegativePrompt: { type: 'string' },
              promptAdditions: { type: 'array', items: { type: 'object' } },
              segmentPrompts: { type: 'array', items: { type: 'string' }, description: 'The exact prompt of every clip, when a Grok length takes more than one' },
              canvas: zodToOpenApiSchema(videoCanvasSchema),
              remote: { type: 'boolean' },
              referenceImages: { type: 'array', items: { type: 'object' }, description: 'A Music Video shot\'s clip references in send order, named by label' },
              shotPreviewUnavailable: { type: 'boolean' },
            },
          } } },
        },
      },
    },
  },
  '/api/media/collections/:id/primary/cancel': cancelOperation(
    'Cancel media collection consolidation',
    'The current file finishes verification and release before the batch stops. Pass the run ID from collection primary status to target a specific run.',
  ),
  '/api/media/archive': {
    get: {
      summary: 'Search the local archival footage index',
      description: 'Find Public Footage by subject, visual notes, collection, duration, rights, and local availability. Returns a bounded page with source credits and local playback links when available. Does not contact the upstream website.',
      parameters: queryParameters(footageSearchSchema),
      responses: {
        200: { description: 'Matching local catalog entries, total count and paging fields' },
        400: { description: 'Invalid search or filter', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      },
      'x-portos-tool': { name: 'media.search-footage', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
    },
  },
  '/api/devtools/video-download/downloads/:id/analysis': {
    post: {
      summary: 'Analyze a downloaded video locally',
      description: 'Inspect a downloaded video by downloader ID on demand without invoking a model, altering the download, or publishing media. Returns video geometry, authenticated artifact handles for timestamped stills, scene-cut candidates, offline audio measurements, and audioPreviews with up to two authenticated WAV handles and their source intervals. Audio preview status is ready, silent, unavailable, or failed.',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: zodToOpenApiSchema(videoDownloadIdParamSchema), description: 'Downloaded video ID from the video downloader library' },
      ],
      requestBody: { ...jsonBody(videoDownloadAnalysisBodySchema), required: false },
      responses: {
        200: { description: 'Local inspection metadata, authenticated still and listening sample handles, scene-cut status, and audio measurements' },
        400: { description: 'Invalid download ID or caller-supplied path/body fields', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
        403: { description: 'Operator authority required', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
        404: { description: 'Downloaded video ID not found or file missing on this machine', 'x-portos-error-codes': ['NOT_FOUND', 'VIDEO_FILE_MISSING'] },
        422: { description: 'Downloaded video file is unreadable or corrupt', 'x-portos-error-codes': ['VIDEO_UNREADABLE'] },
        503: { description: 'ffmpeg is required to analyze a downloaded video', 'x-portos-error-codes': ['FFMPEG_UNAVAILABLE'] },
      },
      'x-portos-tool': {
        name: 'devtools.video-download.analyze', version: 1,
        policy: { privacy: 'personal', sideEffect: 'local-compute', async: false },
      },
    },
  },
  '/api/image-gen/generate': {
    post: {
      ...summarized('Queue an image generation', queued, {
        description: 'Accepts JSON or multipart form fields (with optional reference image uploads); form fields are coerced to the same schema before validation.',
        errors: validationFailure('Invalid generation request'),
      }),
      requestBody: { required: true, content: { 'application/json': imageGenerateBody, 'multipart/form-data': imageGenerateBody } },
    },
  },
  // The factory handler hides its schema from the route graph, so the body is declared from the same object it validates.
  '/api/image-gen/gallery/lookup': {
    post: {
      ...summarized('Look up gallery images by filename', 'The gallery items for the requested filenames that exist', { errors: validationFailure('Invalid or oversized filename list') }),
      requestBody: jsonBody(galleryLookupSchema, { io: 'input' }),
    },
  },
  '/api/image-gen/gallery': {
    get: {
      ...summarized('List gallery images', 'Legacy full array without paging keys, or a bounded page with items and total', {
        errors: validationFailure('Invalid gallery query'),
      }),
      parameters: queryParameters(galleryQuerySchema, { io: 'input' }),
    },
  },
  '/api/image-gen/models': { get: summarized('List local image models', 'Local image model catalog entries') },
  '/api/video-gen': {
    post: summarized('Queue a video generation', queued, {
      description: 'Accepts JSON or multipart form fields with optional frame image uploads.',
      errors: validationFailure('Invalid generation request'),
    }),
  },
  '/api/video-gen/history': {
    get: summarized('List video history', 'Legacy full array without list keys, or a bounded page'),
  },
  '/api/video-gen/models': { get: summarized('List video models', 'Video model catalog annotated with this machine\'s hardware fit') },
};
