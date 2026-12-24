/** Chief of Staff and Persistent Mind HTTP operation contracts; request schemas come from the routes' own validation. */

import {
  cosAgentListResponse, cosAgentResponse, cosAgentStatsResponse, cosHealthResponse, cosJobListResponse, cosJobResponse,
  cosJobWriteResponse, cosLifecycleResponse, cosPauseResponse, cosStatusResponse, cosTask, cosTaskViewResponse,
} from './responseSchemas.js';
import { notFound, summarized, validationFailure } from './shared.js';

const jobNotFound = notFound('Job not found');
const mindRefused = { 409: { description: 'The persistent mind refused the request in its current state', 'x-portos-error-codes': ['INVALID_STATE'] } };

export const COS_API_CONTRACTS = {
  '/api/cos/jobs': {
    get: summarized('List autonomous jobs', 'Jobs with schedule projection, gate flags and any open incident, plus stats; the full view adds registered gates and the data-input catalog', {
      description: 'view=summary omits prompt text, open-incident investigations, registered gates and the data-input catalog for list-only readers. Read one job through GET /api/cos/jobs/{id} for its prompt.',
      errors: validationFailure('Invalid list query'),
      schema: cosJobListResponse,
    }),
    post: summarized('Create an autonomous job', 'Success flag and the created job', { errors: validationFailure('Invalid job'), schema: cosJobWriteResponse }),
  },
  '/api/cos/jobs/:id': {
    get: summarized('Read an autonomous job', 'The job with its prompt-override state and effective prompt', { errors: jobNotFound, schema: cosJobResponse }),
    put: summarized('Update an autonomous job', 'Success flag and the updated job', { errors: { ...validationFailure('Invalid job update'), ...jobNotFound }, schema: cosJobWriteResponse }),
  },
  '/api/cos/jobs/:id/trigger': {
    post: summarized('Run an autonomous job now', 'The queued agent task, or the shell or script run outcome', {
      errors: {
        ...validationFailure('Invalid form values'),
        ...jobNotFound,
        409: { description: 'The task could not be queued now or started', 'x-portos-error-codes': ['JOB_NOT_QUEUED', 'JOB_SPAWN_REFUSED'] },
        502: { description: 'The shell or script job failed to execute', 'x-portos-error-codes': ['JOB_EXECUTION_FAILED'] },
      },
    }),
  },
  '/api/cos/tasks/:id/spawn': {
    post: summarized('Run a CoS task now', 'Success flag and the task id; the task starts on the next dispatch', {
      errors: {
        ...validationFailure('Invalid spawn request'),
        ...notFound('Task not found'),
        409: {
          description: 'The task cannot run now; the message names why',
          'x-portos-error-codes': ['TASK_NOT_PENDING', 'TASK_OWNER_HELD', 'SPAWN_BUDGET_EXHAUSTED', 'COS_NOT_RUNNING', 'COS_PAUSED', 'RUNNER_UNREACHABLE', 'APPROVAL_REQUIRED', 'PREFLIGHT_NOT_SPAWNABLE', 'PROVIDER_UNRESOLVED', 'TASK_LEASE_LIVE', 'ORPHAN_RESET_REFUSED', 'TASK_CHANGED', 'HOST_SHUTTING_DOWN', 'SPAWN_REFUSED'],
        },
        429: { description: 'No agent slot is free', 'x-portos-error-codes': ['NO_CAPACITY'] },
      },
    }),
  },
  '/api/cos/tasks': {
    get: summarized('Read the CoS task queues', 'User and CoS task sources; view selects the bounded queue, completed page or full form, and limit/offset page each source', {
      errors: validationFailure('Invalid task query'),
      schema: cosTaskViewResponse,
    }),
    post: summarized('Add a CoS task', 'The created task', {
      schema: cosTask,
      errors: { ...validationFailure('Invalid task'), 409: { description: 'A matching task is already queued or running', 'x-portos-error-codes': ['DUPLICATE_TASK'] } },
    }),
  },
  '/api/cos/agents': {
    get: summarized('List CoS agents', 'Running and recently completed agents without output arrays; active=1 also follows delivery-held owners', { schema: cosAgentListResponse }),
  },
  '/api/cos/agents/:id': {
    get: summarized('Read a CoS agent', 'The agent with a capped transcript tail', { errors: notFound('Agent not found'), schema: cosAgentResponse }),
  },
  '/api/cos/agents/:id/stats': {
    get: summarized('Read process stats for a CoS agent', 'Whether the agent process is active and its pid; active=false when no process runs', { schema: cosAgentStatsResponse }),
  },
  '/api/cos': {
    get: summarized('Read the CoS daemon status', 'Running and paused state, configuration, stats, agent and task counts and the active provider', { schema: cosStatusResponse }),
  },
  '/api/cos/start': {
    post: summarized('Start the CoS daemon', 'Success flag', { schema: cosLifecycleResponse }),
  },
  '/api/cos/stop': {
    post: summarized('Stop the CoS daemon', 'Success flag; unchanged is true when it was already stopped', { schema: cosLifecycleResponse }),
  },
  '/api/cos/pause': {
    post: summarized('Pause the CoS daemon', 'Success flag and when it paused; the daemon stays running but skips evaluations', { schema: cosPauseResponse }),
  },
  '/api/cos/resume': {
    post: summarized('Resume the CoS daemon', 'Success flag; unchanged is true when it was not paused', { schema: cosLifecycleResponse }),
  },
  '/api/cos/health': {
    get: summarized('Read the CoS health status', 'Time of the last health check and its open issues', { schema: cosHealthResponse }),
  },
  '/api/cos/mind': {
    get: summarized('Read the persistent mind', 'Event history page, state, profile, limits and turn executions; an unauthenticated loopback monitor gets the status summary only'),
  },
  '/api/cos/mind/journal': {
    get: summarized('Read the persistent mind journal', 'Journal kinds, statuses, per-status counts and the requested page of events'),
  },
  '/api/cos/mind/messages': {
    post: summarized('Send the persistent mind a message', 'The queued message', { status: 202, errors: { ...validationFailure('Invalid message'), ...mindRefused } }),
  },
  '/api/cos/mind/wake': {
    post: summarized('Wake the persistent mind now', 'The wake result', { errors: mindRefused }),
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
};
