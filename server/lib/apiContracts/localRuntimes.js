/**
 * Local LLM runtime HTTP operation contracts (`server/routes/localLlmRuntimes.js`).
 *
 * The runtime routes share factory handlers, so the route graph cannot see which
 * schema each one validates; the request bodies are declared here from the same
 * schema objects the factories pass to `validateRequest`.
 */

import {
  localLlmLlamaServerStartSchema, localLlmMtplxStartSchema, localLlmOmlxModelSchema, localLlmSlotstreamStartSchema,
  managedInklingActionSchema, managedInklingCancelSchema, mkserveInstallSchema,
} from '../mediaValidation.js';
import { localRuntimeStatusResponse } from './responseSchemas.js';
import { jsonBody, summarized, validationFailure } from './shared.js';

const optionalBody = (schema) => ({ ...jsonBody(schema, { io: 'input' }), required: false });
const conflict = (description) => ({ 409: { description } });

const statusOperation = (label) => ({
  get: summarized(`Read ${label} runtime status`, `Install, process and endpoint state for ${label}; log tails only for operator callers`, { schema: localRuntimeStatusResponse }),
});

// Foreground runtimes: start/stop answer once the process changed; install streams `localLlm:progress`.
const processRuntime = (prefix, label, startSchema, { uninstall = true } = {}) => ({
  [`${prefix}/status`]: statusOperation(label),
  [`${prefix}/start`]: {
    post: {
      ...summarized(`Start ${label}`, 'Launch result with the serving endpoint and whether it is already online', { errors: validationFailure('Invalid launch options') }),
      requestBody: optionalBody(startSchema),
    },
  },
  [`${prefix}/stop`]: {
    post: summarized(`Stop ${label}`, 'Stop result', { errors: conflict('A process PortOS does not manage holds the port') }),
  },
  [`${prefix}/install`]: {
    post: summarized(`Install ${label}`, 'Install result; progress streams on the localLlm:progress event'),
  },
  ...(uninstall ? {
    [`${prefix}/uninstall`]: { post: summarized(`Uninstall ${label}`, 'Uninstall result') },
  } : {}),
});

// Managed bundles: every action returns 202 with an operation that progress events and Status follow.
const bundleAction = (label, action, schema = managedInklingActionSchema) => ({
  post: {
    ...summarized(`${action} ${label}`, 'Accepted operation; progress streams on localLlm:progress and Status', {
      status: 202,
      errors: { ...validationFailure('Invalid action options'), ...conflict(`${label} already has an operation in progress`) },
    }),
    requestBody: optionalBody(schema),
  },
});

// A companion shares the primary's installed release, so it has no upgrade or uninstall of its own.
const bundleRuntime = (prefix, label, { installSchema, upgrade = true, uninstall = true } = {}) => ({
  [`${prefix}/status`]: statusOperation(label),
  [`${prefix}/install`]: bundleAction(label, 'Install', installSchema),
  ...(upgrade ? { [`${prefix}/upgrade`]: bundleAction(label, 'Upgrade') } : {}),
  [`${prefix}/start`]: bundleAction(label, 'Start'),
  [`${prefix}/stop`]: bundleAction(label, 'Stop'),
  ...(uninstall ? { [`${prefix}/uninstall`]: bundleAction(label, 'Uninstall') } : {}),
  [`${prefix}/cancel`]: {
    post: {
      ...summarized(`Cancel the active ${label} install or upgrade`, 'Whether a matching download was cancelled, with its operation'),
      requestBody: optionalBody(managedInklingCancelSchema),
    },
  },
});

export const LOCAL_RUNTIME_API_CONTRACTS = {
  ...processRuntime('/api/local-llm/llama-server', 'llama.cpp server', localLlmLlamaServerStartSchema, { uninstall: false }),
  ...processRuntime('/api/local-llm/mtplx', 'MTPLX', localLlmMtplxStartSchema),
  ...processRuntime('/api/local-llm/slotstream', 'Slotstream', localLlmSlotstreamStartSchema),
  ...bundleRuntime('/api/local-llm/splash', 'Splash'),
  ...bundleRuntime('/api/local-llm/splash-companion', 'Splash Glimmer companion', { upgrade: false, uninstall: false }),
  ...bundleRuntime('/api/local-llm/omlx', 'oMLX'),
  '/api/local-llm/omlx/models/download': {
    post: {
      ...summarized('Download a reviewed oMLX model', 'Result once the model is ready or cancelled; progress streams on omlx:download', {
        errors: { ...validationFailure('Unknown model'), ...conflict('A model download or removal is already running') },
      }),
      requestBody: jsonBody(localLlmOmlxModelSchema, { io: 'input' }),
    },
  },
  '/api/local-llm/omlx/models/download/cancel': {
    post: {
      ...summarized('Cancel an oMLX model download', 'Whether that download was running; its partial files are kept', { errors: validationFailure('Unknown model') }),
      requestBody: jsonBody(localLlmOmlxModelSchema, { io: 'input' }),
    },
  },
  '/api/local-llm/omlx/models/remove': {
    post: {
      ...summarized('Remove a downloaded oMLX model', 'Removal result', {
        errors: { ...validationFailure('Unknown model'), ...conflict('oMLX is running or the model is downloading') },
      }),
      requestBody: jsonBody(localLlmOmlxModelSchema, { io: 'input' }),
    },
  },
  ...bundleRuntime('/api/local-llm/mkserve', 'mkserve', { installSchema: mkserveInstallSchema }),
};
