/** Chief of Staff and Persistent Mind HTTP operation contracts; request schemas come from the routes' own validation. */

import { notFound, summarized, validationFailure } from './shared.js';

const jobNotFound = notFound('Job not found');
const mindRefused = { 409: { description: 'The persistent mind refused the request in its current state', 'x-portos-error-codes': ['INVALID_STATE'] } };

export const COS_API_CONTRACTS = {
  '/api/cos/jobs': {
    get: summarized('List autonomous jobs', 'Jobs with schedule projection, gate flags and any open incident, plus stats; the full view adds registered gates and the data-input catalog', {
      description: 'view=summary omits prompt text, open-incident investigations, registered gates and the data-input catalog for list-only readers. Read one job through GET /api/cos/jobs/{id} for its prompt.',
      errors: validationFailure('Invalid list query'),
    }),
    post: summarized('Create an autonomous job', 'Success flag and the created job', { errors: validationFailure('Invalid job') }),
  },
  '/api/cos/jobs/:id': {
    get: summarized('Read an autonomous job', 'The job with its prompt-override state and effective prompt', { errors: jobNotFound }),
    put: summarized('Update an autonomous job', 'Success flag and the updated job', { errors: { ...validationFailure('Invalid job update'), ...jobNotFound } }),
  },
  '/api/cos/jobs/:id/trigger': {
    post: summarized('Run an autonomous job now', 'The queued agent task, or the shell or script run outcome', {
      errors: { ...validationFailure('Invalid form values'), ...jobNotFound, 409: { description: 'The task could not be queued now' } },
    }),
  },
  '/api/cos/tasks': {
    get: summarized('Read the CoS task queues', 'User and CoS task sources; view selects the bounded queue, completed page or full form, and limit/offset page each source', {
      errors: validationFailure('Invalid task query'),
    }),
    post: summarized('Add a CoS task', 'The created task', {
      errors: { ...validationFailure('Invalid task'), 409: { description: 'A matching task is already queued or running', 'x-portos-error-codes': ['DUPLICATE_TASK'] } },
    }),
  },
  '/api/cos/agents': {
    get: summarized('List CoS agents', 'Running and recently completed agents without output arrays; active=1 also follows delivery-held owners'),
  },
  '/api/cos/agents/:id': {
    get: summarized('Read a CoS agent', 'The agent with a capped transcript tail', { errors: notFound('Agent not found') }),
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
