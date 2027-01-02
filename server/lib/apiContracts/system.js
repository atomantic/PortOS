/** Auth, system health, settings, notifications, logs, review queue, API docs and agent-context HTTP operation contracts. */

import { fileDescriptorPressureDetailsSchema } from '../fileDescriptorPressureValidation.js';
import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { agentContextMcpInboundSchema } from '../agent/agentContextValidation.js';
import { reviewQueueQuerySchema } from '../reviewValidation.js';
import { settingsSlicePatchSchema } from '../settingsSlices.js';
import { logsQuerySchema, pm2ProcessNameSchema } from '../sharedSchemas.js';
import {
  agentKeyStatusResponse, authSessionsResponse, authStatusResponse, buildIdentityResponse, dismissedWarningResponse,
  healthThresholdsResponse, instanceFeaturesResponse, loginResponse, notificationChangeResponse, notificationCountResponse,
  notificationListResponse, notificationsClearedResponse, notificationsReadAllResponse, okFlag, passwordRiskResponse,
  passwordStateResponse, revokedSessionsResponse, settingsResponse, shellBootstrapResponse, successFlag,
  systemHealthResponse, whoamiResponse,
} from './responseSchemas.js';
import { jsonBody, jsonResponse, notFound, queryParameters, summarized, validationFailure } from './shared.js';

const unauthorized = { 401: { description: 'Not signed in', 'x-portos-error-codes': ['AUTH_REQUIRED'] } };
const notificationNotFound = notFound('Notification not found');

export const SYSTEM_API_CONTRACTS = {
  '/api/auth/status': {
    get: summarized('Read whether the instance password is set', 'Whether the password gate is enabled; reachable without credentials', { schema: authStatusResponse }),
  },
  '/api/auth/password-risk': {
    get: summarized('Read the password posture', 'Whether a password is set and the revision that invalidates earlier acknowledgements', {
      schema: passwordRiskResponse,
      errors: { 503: { description: 'Security settings could not be read', 'x-portos-error-codes': ['AUTH_SETTINGS_UNREADABLE'] } },
    }),
  },
  '/api/auth/whoami': {
    get: summarized('Confirm the current credential', 'Whether the caller is authenticated and whether authentication is required; reachable without credentials', { schema: whoamiResponse }),
  },
  '/api/auth/login': {
    post: summarized('Sign in with the instance password', 'Authenticated flag; the session cookie is set on the response', {
      schema: loginResponse,
      errors: {
        400: { description: 'Invalid body, or authentication is not enabled', 'x-portos-error-codes': ['VALIDATION_ERROR', 'AUTH_NOT_ENABLED'] },
        401: { description: 'Wrong password', 'x-portos-error-codes': ['AUTH_BAD_PASSWORD'] },
        429: { description: 'Too many failed attempts from this source', 'x-portos-error-codes': ['AUTH_RATE_LIMITED'] },
      },
    }),
  },
  '/api/auth/logout': {
    post: summarized('Sign out', 'Acknowledgement; every live token on the request is revoked and the cookie cleared', { schema: okFlag }),
  },
  '/api/auth/password': {
    post: summarized('Set or rotate the instance password', 'Enabled flag; the caller stays signed in and every other session is revoked', {
      schema: passwordStateResponse,
      errors: { ...validationFailure('Invalid password'), ...unauthorized, 403: { description: 'Caller lacks host authority', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] } },
    }),
    delete: summarized('Turn the instance password off', 'Enabled flag (false); every session is revoked', {
      schema: passwordStateResponse,
      errors: { ...validationFailure('Invalid current password'), ...unauthorized, 403: { description: 'Caller lacks host authority', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] } },
    }),
  },
  '/api/auth/sessions': {
    get: summarized('List live sessions', 'Session ids, labels, start and expiry times, and which one new agents get; never the tokens', { schema: authSessionsResponse }),
    delete: summarized('Revoke every session with a label', 'Acknowledgement and how many sessions were revoked', { schema: revokedSessionsResponse, errors: validationFailure('Invalid label') }),
  },
  '/api/auth/sessions/:id': {
    delete: summarized('Revoke one session', 'Acknowledgement', { schema: okFlag, errors: { 404: { description: 'No such session', 'x-portos-error-codes': ['AUTH_SESSION_NOT_FOUND'] } } }),
  },
  '/api/auth/agent-key': {
    get: summarized('Read the local agent API key state', 'Whether the key is enabled and active, where it lives and when it expires; never the token', { schema: agentKeyStatusResponse }),
    put: summarized('Enable or disable the local agent API key', 'The resulting key state', { schema: agentKeyStatusResponse, errors: validationFailure('Invalid body') }),
  },
  '/api/auth/agent-key/rotate': {
    post: summarized('Rotate the local agent API key', 'The resulting key state', {
      schema: agentKeyStatusResponse,
      errors: { 409: { description: 'The key or the password is off', 'x-portos-error-codes': ['AGENT_KEY_INACTIVE'] } },
    }),
  },
  '/api/system/health': {
    get: summarized('Read instance identity and liveness', 'Status, uptime, version, host and instance identity, and whether a password is required; reachable without credentials', { schema: systemHealthResponse }),
  },
  '/api/system/health/file-descriptors': {
    get: summarized('Read local file-table pressure diagnostics', 'Bounded aggregate history and last count-only process census; operator only, never federated', { schema: fileDescriptorPressureDetailsSchema }),
  },
  '/api/system/build': {
    get: summarized('Read the running build identity', 'Commit, branch and dirty flag of the checkout this process started from; local-only and never part of a sync payload', { schema: buildIdentityResponse }),
  },
  '/api/system/health/thresholds': {
    put: summarized('Set the memory and disk warning thresholds', 'The clamped thresholds that were saved', {
      schema: healthThresholdsResponse,
      errors: { 400: { description: 'Invalid or inverted thresholds', 'x-portos-error-codes': ['VALIDATION_ERROR'] }, 503: { description: 'Settings are unavailable' } },
    }),
  },
  '/api/system/health/warnings/:type/dismiss': {
    post: summarized('Dismiss the current instance of a health warning', 'The recorded message and dismissal time', {
      schema: dismissedWarningResponse,
      errors: { 400: { description: 'Invalid or non-dismissible warning type', 'x-portos-error-codes': ['VALIDATION_ERROR'] }, 503: { description: 'Settings are unavailable' } },
    }),
    delete: summarized('Undo a health warning dismissal', 'Success flag', {
      schema: successFlag,
      errors: { 400: { description: 'Invalid or non-dismissible warning type', 'x-portos-error-codes': ['VALIDATION_ERROR'] }, 503: { description: 'Settings are unavailable' } },
    }),
  },
  '/api/shell/bootstrap': {
    get: summarized('Read everything the app shell needs to start', 'Theme, instance name, features, voice, maintenance, password posture, update, setup and build slices; a slice that failed to read is absent', { schema: shellBootstrapResponse }),
  },
  '/api/settings': {
    get: summarized('Read settings', 'Settings with secrets removed; host-only details are omitted for a caller without host control', { schema: settingsResponse }),
    put: summarized('Merge settings', 'Saved settings with protected values redacted', { schema: settingsResponse, errors: validationFailure('Invalid or unknown settings key') }),
  },
  '/api/settings/features': {
    get: summarized('Read instance features and groups', 'Resolved feature states with setup status, and the feature groups', { schema: instanceFeaturesResponse }),
  },
  '/api/notifications': {
    get: summarized('List notifications', 'A notification array, or an object with the array and the unread count when includeCount is set', { schema: notificationListResponse, errors: validationFailure('Invalid query') }),
    delete: summarized('Clear all notifications', 'Success flag and how many were cleared', { schema: notificationsClearedResponse }),
  },
  '/api/notifications/count': {
    get: summarized('Read the unread notification count', 'The count', { schema: notificationCountResponse }),
  },
  '/api/notifications/read-all': {
    post: summarized('Mark every notification read', 'Success flag and how many changed', { schema: notificationsReadAllResponse }),
  },
  '/api/notifications/:id/read': {
    post: summarized('Mark one notification read', 'Success flag and the notification', { schema: notificationChangeResponse, errors: notificationNotFound }),
  },
  '/api/notifications/:id': {
    delete: summarized('Remove one notification', 'Success flag and the removed notification', { schema: notificationChangeResponse, errors: notificationNotFound }),
  },
  '/api/settings/slice': {
    patch: {
      summary: 'Atomically merge a partial settings slice',
      description: 'Shallow merge at the allowlisted slice against the freshest persisted settings. Explicit values replace keys and null clears a key per the slice schema. PUT /api/settings merges object slices the same way. Executable and execution-policy changes require operator authority.',
      requestBody: jsonBody(settingsSlicePatchSchema, { io: 'input' }),
      responses: {
        200: jsonResponse('Saved settings with protected values redacted', settingsResponse),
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
    get: { summary: 'Read complete internal OpenAPI document', responses: { 200: { description: 'OpenAPI 3.0.3 document for every mounted HTTP operation, or only those the path, prefix, tag and method queries select' }, 404: { description: 'No operation matches; the message names the closest paths' } } },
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
