/**
 *  Detailed OpenAPI contracts layered over the exhaustive generated inventory.
 *
 * Detailed operation metadata for intentionally public APIs. It consumes the canonical route Zod
 * contracts and feeds both public and internal OpenAPI documents.
 */

import {
  voiceSynthesizeBodySchema,
  zodToOpenApiSchema,
} from './apiContractSchemas.js';
import { imageUpscaleBodySchema } from './imageGenValidation.js';
import { videoCanvasSchema } from './mediaModels/videoCanvas.js';
import { promptPreviewBodySchema } from './videoGenValidation.js';
import { writersRoomWorksQuerySchema, writersRoomWorksResponseSchema } from './pipelineValidation.js';
import { reviewQueueQuerySchema } from './reviewValidation.js';
import { TTS_ENGINE_IDS } from './voiceEngines.js';
import { agentContextMcpInboundSchema } from './agent/agentContextValidation.js';
import { settingsSlicePatchSchema } from './settingsSlices.js';
import { signalBlocklistHandlesSchema } from './signalValidation.js';
import {
  gitBranchBodySchema, gitBranchComparisonBodySchema, gitCommitBodySchema,
  gitDeleteBranchBodySchema, gitDiffBodySchema, gitOptionalBranchBodySchema, gitPathBodySchema,
  gitCleanupMergedBodySchema, gitRemoteBranchesBodySchema, gitStageBodySchema
} from './gitValidation.js';
import { cancelOperationSchema, logsQuerySchema, pm2ProcessNameSchema } from './sharedSchemas.js';
import { videoDownloadAnalysisBodySchema, videoDownloadIdParamSchema } from './mediaGenerationValidation.js';

import { footageSearchSchema } from './footageArchive/validation.js';

const jsonBody = (schema, options) => ({
  required: true,
  content: { 'application/json': { schema: zodToOpenApiSchema(schema, options) } },
});

const gitWriteOperation = (summary, schema) => ({
  post: {
    summary,
    requestBody: jsonBody(schema),
    responses: {
      200: { description: 'Git operation result' },
      400: { description: 'Invalid request body', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
    },
  },
});

const operationStatus = (summary, description) => ({
  get: {
    summary,
    responses: {
      200: { description },
      400: { description: 'Invalid query or record ID', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
    },
  },
});

const cancelOperation = (summary, description, conflict) => ({
  post: {
    summary,
    description,
    requestBody: { ...jsonBody(cancelOperationSchema), required: false },
    responses: {
      202: { description: 'Cancellation requested for the matching run' },
      400: { description: 'Invalid body, query or record ID', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      403: { description: 'Operator authority required', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
      404: { description: 'No matching active run', 'x-portos-error-codes': ['NOT_FOUND'] },
      ...(conflict ? { 409: conflict } : {}),
    },
  },
});

export const API_OPERATION_CONTRACTS = Object.freeze({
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
  '/api/video-gen/prompt-preview': {
    post: {
      summary: 'Preview the video render prompt and local canvas',
      description: 'Build the prompt record without staging uploads or queueing a render. For a direct, single-chunk local text-to-video request, canvas reports the requested and effective dimensions on the selected model’s grid.',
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
              canvas: zodToOpenApiSchema(videoCanvasSchema),
              remote: { type: 'boolean' },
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
  '/api/decks/:id/generate-prompts/status': operationStatus(
    'Read active deck prompt generation status',
    'An active run with its ID and status, or a null run when idle.',
  ),
  '/api/decks/:id/generate-prompts/cancel': cancelOperation(
    'Cancel deck prompt generation',
    'Prompts already written remain on the deck. Pass the run ID from status or progress to target a specific run.',
  ),
  '/api/music-video/:id/research': operationStatus(
    'List active Music Video photo research runs',
    'Active runs with their IDs, scene or cameo targets, and status.',
  ),
  '/api/music-video/:id/research/cancel': cancelOperation(
    'Cancel Music Video photo research',
    'Pass a run ID when multiple project runs are active. Files already imported remain in the gallery.',
    { description: 'Choose a run or allow the current save to finish', 'x-portos-error-codes': ['RESEARCH_RUN_REQUIRED', 'ALREADY_TERMINAL'] },
  ),
  '/api/settings/slice': {
    patch: {
      summary: 'Atomically merge a partial settings slice',
      description: 'Shallow merge at the allowlisted slice against the freshest persisted settings. Explicit values replace keys and null clears a key per the slice schema. PUT /api/settings merges object slices the same way. Executable and execution-policy changes require operator authority.',
      requestBody: jsonBody(settingsSlicePatchSchema, { io: 'input' }),
      responses: {
        200: { description: 'Saved settings with protected values redacted' },
        400: { description: 'Invalid path, partial settings, or interpreter', 'x-portos-error-codes': ['VALIDATION_ERROR', 'INVALID_PYTHON_PATH'] },
        403: { description: 'Caller lacks host authority for a protected change', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
        500: { description: 'Persisted settings could not be read or written', 'x-portos-error-codes': ['INTERNAL_ERROR'] },
      },
    },
  },
  '/api/signal/blocklist/handles': {
    post: {
      summary: 'Block Signal handles and optionally purge imported activity',
      description: 'Add handles to the local blocklist. With purgeExisting, erase matching imported activity and the touchpoints and audit snapshots for conversations left empty.',
      requestBody: jsonBody(signalBlocklistHandlesSchema),
      responses: {
        200: { description: 'Saved blocklist, added handles, and purge counts' },
        400: { description: 'Invalid request body', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
        403: { description: 'Caller lacks operator access', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
        500: { description: 'Blocklist or activity update failed', 'x-portos-error-codes': ['UNREADABLE_STORE', 'INTERNAL_ERROR'] },
      },
    },
  },
  '/api/logs/:processName': {
    get: {
      summary: 'Read or follow one PM2 process log',
      parameters: [
        { name: 'processName', in: 'path', required: true, schema: zodToOpenApiSchema(pm2ProcessNameSchema) },
        ...Object.entries(logsQuerySchema.shape).map(([name, schema]) => ({
          name, in: 'query', required: false, schema: zodToOpenApiSchema(schema),
        })),
      ],
      responses: {
        200: { description: 'Process log tail or server-sent log stream' },
        400: { description: 'Invalid process name, unknown process, or invalid query', 'x-portos-error-codes': ['INVALID_PROCESS_NAME', 'UNKNOWN_PROCESS', 'VALIDATION_ERROR'] },
        403: { description: 'Caller lacks host authority', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
      },
    },
  },
  '/api/apps/:id/logs': {
    get: {
      summary: 'Read logs for a process owned by this app',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'process', in: 'query', required: false, schema: zodToOpenApiSchema(pm2ProcessNameSchema), description: 'Must belong to the app; defaults to its first PM2 process.' },
        { name: 'lines', in: 'query', required: false, schema: zodToOpenApiSchema(logsQuerySchema.shape.lines) },
      ],
      responses: {
        200: { description: 'App process log tail' },
        400: { description: 'Missing, invalid, or foreign process', 'x-portos-error-codes': ['MISSING_PROCESS', 'INVALID_PROCESS_NAME', 'VALIDATION_ERROR'] },
        404: { description: 'App not found' },
      },
    },
  },

  '/api/git/status': gitWriteOperation('Read git status for a path', gitPathBodySchema),
  '/api/git/diff': gitWriteOperation('Read the working-tree or staged diff', gitDiffBodySchema),
  '/api/git/stage': gitWriteOperation('Stage files', gitStageBodySchema),
  '/api/git/unstage': gitWriteOperation('Unstage files', gitStageBodySchema),
  '/api/git/commit': gitWriteOperation('Create a commit', gitCommitBodySchema),
  '/api/git/update-branches': gitWriteOperation('Fetch and merge the latest dev and main', gitPathBodySchema),
  '/api/git/branch-comparison': gitWriteOperation('Compare two branches', gitBranchComparisonBodySchema),
  '/api/git/push': gitWriteOperation('Push to origin', gitOptionalBranchBodySchema),
  '/api/git/push-all': gitWriteOperation('Push every branch with unpushed commits', gitPathBodySchema),
  '/api/git/info': gitWriteOperation('Read full git info for a path', gitPathBodySchema),
  '/api/git/branches': gitWriteOperation('List local branches', gitPathBodySchema),
  '/api/git/checkout': gitWriteOperation('Switch to a branch', gitBranchBodySchema),
  '/api/git/sync': gitWriteOperation('Pull then push a branch', gitOptionalBranchBodySchema),
  '/api/git/remote-branches': gitWriteOperation('List remote branches with merge status', gitRemoteBranchesBodySchema),
  '/api/git/merge': gitWriteOperation('Merge a branch into the current branch', gitBranchBodySchema),
  '/api/git/checkout-remote': gitWriteOperation('Check out a remote branch locally', gitBranchBodySchema),
  '/api/git/reset-to-default': gitWriteOperation("Discard local changes and match origin's default branch", gitPathBodySchema),
  '/api/git/cleanup-merged': gitWriteOperation('Delete merged branches and their worktrees', gitCleanupMergedBodySchema),
  '/api/git/delete-branch': {
    post: {
      summary: 'Delete a Git branch locally, remotely, or both',
      requestBody: jsonBody(gitDeleteBranchBodySchema),
      responses: {
        200: { description: 'Branch deletion result' },
        400: { description: 'Invalid branch deletion request', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      },
    },
  },
  '/api/api-docs/openapi.json': {
    get: { summary: 'Read exposed OpenAPI document', responses: { 200: { description: 'OpenAPI 3.0.3 document for currently exposed external APIs' } } },
  },
  '/api/api-docs/internal/openapi.json': {
    get: { summary: 'Read complete internal OpenAPI document', responses: { 200: { description: 'OpenAPI 3.0.3 document for every mounted HTTP operation' } } },
  },
  '/api/api-docs/catalog.json': {
    get: { summary: 'Read HTTP API catalog', responses: { 200: { description: 'Searchable generated HTTP operation metadata and coverage' } } },
  },
  '/api/api-docs/events.json': {
    get: { summary: 'Read Socket.IO event catalog', responses: { 200: { description: 'Searchable generated Socket.IO event metadata and coverage' } } },
  },
  '/api/api-docs/asyncapi.json': {
    get: { summary: 'Read AsyncAPI document', responses: { 200: { description: 'AsyncAPI 3 document for the Socket.IO transport' } } },
  },
  '/api/api-docs/tools.min.json': {
    get: { summary: 'Read minimized semantic tool resource', responses: { 200: { description: 'Schema-optimized provider-neutral tool resource' } } },
  },
  '/api/media/archive': {
    get: {
      summary: 'Search the local archival footage index',
      description: 'Find Public Footage by subject, visual notes, collection, duration, rights, and local availability. Returns a bounded page with source credits and local playback links when available. Does not contact the upstream website.',
      parameters: Object.entries(footageSearchSchema.shape).map(([name, schema]) => ({
        name, in: 'query', required: false, schema: zodToOpenApiSchema(schema),
      })),
      responses: {
        200: { description: 'Matching local catalog entries, total count and paging fields' },
        400: { description: 'Invalid search or filter', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      },
      'x-portos-tool': { name: 'media.search-footage', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
    },
  },
  '/api/writers-room/works': {
    get: {
      summary: 'List Writers Room works',
      description: 'No query returns the legacy array. Paging captures ordered membership for five minutes; echo nextCursor to continue. Deleted works are omitted; total describes original membership. Restart on CURSOR_EXPIRED.',
      parameters: Object.entries(writersRoomWorksQuerySchema.shape).map(([name, schema]) => ({
        name, in: 'query', required: false, schema: zodToOpenApiSchema(schema),
      })),
      responses: {
        200: { description: 'Legacy array or bounded snapshot page',
          content: { 'application/json': { schema: zodToOpenApiSchema(writersRoomWorksResponseSchema) } } },
        400: { description: 'Invalid paging query or cursor' },
        409: { description: 'Restart pagination', 'x-portos-error-codes': ['CURSOR_EXPIRED'] },
      },
    },
  },
  '/api/review/queue': {
    get: {
      summary: 'Read the cross-domain review action queue',
      description: 'Returns the canonical action projection. Passing limit opts into a short-lived snapshot; echo nextCursor unchanged for the next page. A null total means one or more sources are unavailable or bounded.',
      parameters: Object.entries(reviewQueueQuerySchema.shape).map(([name, schema]) => ({
        name, in: 'query', required: false, schema: zodToOpenApiSchema(schema),
      })),
      responses: {
        200: { description: 'Canonical action rows, per-source health, totals, and an optional snapshot cursor' },
        400: { description: 'Invalid query or cursor', 'x-portos-error-codes': ['VALIDATION_ERROR', 'INVALID_CURSOR', 'CURSOR_QUERY_MISMATCH'] },
        409: { description: 'The short-lived snapshot expired and pagination must restart', 'x-portos-error-codes': ['CURSOR_EXPIRED'] },
      },
    },
  },
  '/api/brain/youtube/ingests': {
    get: {
      summary: 'List YouTube ingest history',
      description: 'No query returns the legacy { ingests } array of every stored ingest. Passing limit opts into a page ordered by ingestedAt desc (videoId as a deterministic tie-breaker); echo nextCursor from the previous response to continue.',
      parameters: [
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
        { name: 'cursor', in: 'query', required: false, schema: { type: 'string', maxLength: 4096 } },
      ],
      responses: {
        200: { description: 'Legacy full ingest array, or a bounded page with an optional nextCursor' },
        400: { description: 'Invalid query or cursor', 'x-portos-error-codes': ['VALIDATION_ERROR', 'INVALID_CURSOR'] },
      },
    },
  },
  '/api/agent-context/manifest': {
    get: { summary: 'Read local Agent Tools MCP manifest', responses: { 200: { description: 'MCP transport, context scopes, semantic grants, schemas, and limits' } } },
  },
  '/api/agent-context/mcp': {
    post: {
      summary: 'Call local Agent Tools MCP',
      description: 'Loopback-only, opt-in stateless MCP Streamable HTTP transport.',
      requestBody: jsonBody(agentContextMcpInboundSchema),
      responses: { 200: { description: 'JSON-RPC result' }, 202: { description: 'Notification accepted' }, 403: { description: 'Transport disabled or caller not local' } },
    },
  },
  '/api/voice/public/synthesize': {
    post: {
      summary: 'Synthesize speech',
      description: 'Convert text to spoken audio (WAV) using the selected engine and voice.',
      requestBody: jsonBody(voiceSynthesizeBodySchema),
      responses: {
        200: { description: 'WAV audio', content: { 'audio/wav': { schema: { type: 'string', format: 'binary' } } } },
        400: { description: 'Invalid payload or unknown voice', 'x-portos-error-codes': ['VALIDATION_ERROR', 'UNKNOWN_VOICE'] },
        403: { description: 'Voice API is disabled and caller lacks host control', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
      },
      'x-portos-tool': {
        name: 'voice.synthesize', version: 1,
        policy: { privacy: 'personal', sideEffect: 'local-compute', async: false },
      },
    },
  },
  '/api/voice/public/voices': {
    get: {
      summary: 'List voices',
      description: 'Enumerate available voices for an engine. Defaults to the active engine.',
      parameters: [{ name: 'engine', in: 'query', required: false, schema: { type: 'string', enum: [...TTS_ENGINE_IDS] } }],
      responses: { 200: { description: 'Voice list', content: { 'application/json': { schema: { type: 'object' } } } } },
      'x-portos-tool': { name: 'voice.list-voices', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
    },
  },
  '/api/voice/public/engines': {
    get: {
      summary: 'List engines',
      description: 'Discover available TTS engines and the configured default voice per engine.',
      responses: { 200: { description: 'Engine list and defaults', content: { 'application/json': { schema: { type: 'object' } } } } },
      'x-portos-tool': { name: 'voice.list-engines', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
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
  '/api/cos/tools': {
    get: {
      summary: 'List semantic CoS tools',
      description: 'Return the provider-neutral tool catalog, optionally filtered and translated to OpenAI, Anthropic, or MCP syntax.',
      parameters: [
        { name: 'scope', in: 'query', schema: { type: 'string', enum: ['all', 'agent', 'mind', 'ui', 'voice'] } },
        { name: 'intent', in: 'query', schema: { type: 'string', maxLength: 500 } },
        { name: 'format', in: 'query', schema: { type: 'string', enum: ['portos', 'openai', 'anthropic', 'mcp'] } },
      ],
      responses: { 200: { description: 'Versioned semantic tool catalog' }, 304: { description: 'Catalog ETag is unchanged' } },
    },
  },
});

export const modeledApiOperationKeys = () => new Set(
  Object.entries(API_OPERATION_CONTRACTS).flatMap(([path, pathItem]) =>
    Object.keys(pathItem).map((method) => `${method.toUpperCase()} ${path}`)),
);
