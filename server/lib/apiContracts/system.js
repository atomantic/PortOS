/** Settings, logs, review queue, API docs and agent-context HTTP operation contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { agentContextMcpInboundSchema } from '../agent/agentContextValidation.js';
import { reviewQueueQuerySchema } from '../reviewValidation.js';
import { settingsSlicePatchSchema } from '../settingsSlices.js';
import { logsQuerySchema, pm2ProcessNameSchema } from '../sharedSchemas.js';
import { jsonBody, queryParameters } from './shared.js';

export const SYSTEM_API_CONTRACTS = {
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
  '/api/logs/:processName': {
    get: {
      summary: 'Read or follow one PM2 process log',
      parameters: [
        { name: 'processName', in: 'path', required: true, schema: zodToOpenApiSchema(pm2ProcessNameSchema) },
        ...queryParameters(logsQuerySchema),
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
  '/api/review/queue': {
    get: {
      summary: 'Read the cross-domain review action queue',
      description: 'Returns the canonical action projection. Passing limit opts into a short-lived snapshot; echo nextCursor unchanged for the next page. A null total means one or more sources are unavailable or bounded.',
      parameters: queryParameters(reviewQueueQuerySchema),
      responses: {
        200: { description: 'Canonical action rows, per-source health, totals, and an optional snapshot cursor' },
        400: { description: 'Invalid query or cursor', 'x-portos-error-codes': ['VALIDATION_ERROR', 'INVALID_CURSOR', 'CURSOR_QUERY_MISMATCH'] },
        409: { description: 'The short-lived snapshot expired and pagination must restart', 'x-portos-error-codes': ['CURSOR_EXPIRED'] },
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
};
