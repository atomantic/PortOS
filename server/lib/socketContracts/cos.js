/** Chief of Staff and delegated agent Socket.IO contracts. */

import { input } from './shared.js';
import { errorRecoverSchema } from '../socketValidation.js';

// The bounded list projection of an agent record (`toAgentListItem`): no transcript.
// `cos:agent:updated` may also carry only `{ id, deliveryActivity }`.
const agentRowSchema = {
  type: 'object', required: ['id'],
  properties: {
    id: { type: 'string' }, taskId: { type: ['string', 'null'] }, status: { type: 'string' },
    startedAt: { type: 'string' }, completedAt: { type: 'string' }, metadata: { type: 'object' }, result: { type: ['object', 'null'] },
    deliveryActivity: {},
  },
};

export const COS_SOCKET_CONTRACTS = {
  'cos:reviewer-verdict:recorded': {
    direction: 'server-to-client',
    summary: 'A CLI reviewer verdict was recorded on its running agent; the Learning tab re-reads its verdict stats. CoS subscribers only.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'reviewer', 'verdict'], additionalProperties: false,
      properties: {
        agentId: { type: 'string' },
        reviewer: { type: 'string' },
        verdict: { type: 'string', enum: ['clean', 'findings'] },
      },
    },
  },
  'cos:agent:feedback': {
    direction: 'server-to-client',
    summary: 'Persisted agent feedback after the pending-feedback index has been updated; CoS subscribers only.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'feedback'],
      properties: {
        agentId: { type: 'string' },
        feedback: {
          type: 'object', required: ['rating', 'comment', 'submittedAt'],
          properties: {
            rating: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
            comment: { type: ['string', 'null'] },
            submittedAt: { type: 'string' },
          },
        },
      },
    },
  },
  'cos:day:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate UTC-day aggregates when the current activity-calendar day expires.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:decisions:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the decision summary after an appended or collapsed decision.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:insights:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate actionable insights after leftover-branch findings change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:jobs:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the autonomous jobs list after a job changes or its execution is recorded.',
    payloadSchema: {
      type: 'object',
      required: ['jobId', 'reason'],
      additionalProperties: false,
      properties: {
        jobId: { type: 'string' },
        reason: { enum: ['created', 'updated', 'deleted', 'toggled', 'ran'] },
        origin: { type: 'string' },
      },
    },
  },
  'cos:jobs:incidents-changed': {
    direction: 'server-to-client',
    summary: 'A failure incident for an autonomous job was opened, resolved or acknowledged; refetch the Jobs list.',
    payloadSchema: { type: 'object', required: ['jobId'], additionalProperties: false, properties: { jobId: { type: 'string' } } },
  },
  'cos:automation-optimizer:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the automation optimizer settings and change log after a settings save or a submitted, applied or reverted plan.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:schedule:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate upcoming tasks after schedule persistence.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:scheduler:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate upcoming tasks after scheduler registration, cancellation or execution.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:storage:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate CoS recording maintenance progress and policy.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:agents:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate agent aggregates after deletion or cleanup.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:briefing:changed': {
    direction: 'server-to-client',
    summary: 'A daily briefing was saved for a date; reload the Briefing tab.',
    payloadSchema: {
      type: 'object',
      properties: { date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } },
      required: ['date'],
      additionalProperties: false,
    },
  },
  'cos:learning:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate learning aggregates and upcoming estimates after persistence.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'agent-processes:subscribe': {
    direction: 'client-to-server',
    summary: 'Subscribe to shared agent process snapshots while the page is mounted.',
    payloadSchema: { type: 'null' },
  },
  'agent-processes:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release agent process snapshots; the last subscriber stops host scans.',
    payloadSchema: { type: 'null' },
  },
  'agent-processes:changed': {
    direction: 'server-to-client',
    summary: 'Agent process snapshot after process or resource usage changes.',
    payloadSchema: {
      type: 'object', required: ['agents'],
      properties: { agents: { type: 'array', items: { type: 'object' } } },
    },
  },
  'cos:mind:visibility': {
    direction: 'server-to-client',
    summary: 'Coalesced environment visibility invalidation for subscribed CoS views; no private records.',
    payloadSchema: { type: 'object', required: ['invalidated'], properties: { invalidated: { type: 'boolean', enum: [true] } }, additionalProperties: false },
  },
  'cos:mind:signals': {
    direction: 'server-to-client',
    summary: 'Coalesced invalidation of the Persistent Mind wake-signal queues for subscribed CoS views; no records.',
    payloadSchema: { type: 'object', required: ['invalidated'], properties: { invalidated: { type: 'boolean', enum: [true] } }, additionalProperties: false },
  },
  'cos:goals:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate operational goal progress after learning statistics persist.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:subscribe': Object.freeze({
    'client-to-server': Object.freeze({
      direction: 'client-to-server',
      summary: 'Join the CoS room. `taskLists: "invalidate"` sends compact task-change frames for pages that refetch their own lists; the default `full` sends whole task records.',
      payloadSchema: {
        type: ['object', 'null'], additionalProperties: false,
        properties: { taskLists: { type: 'string', enum: ['invalidate', 'full'] } },
      },
    }),
    'server-to-client': Object.freeze({
      direction: 'server-to-client',
      summary: 'A federated peer relay (this server acting as a socket client) joins a remote install\'s peer CoS stream; it receives only federatable agent events.',
      payloadSchema: { type: 'null' },
    }),
  }),
  'cos:subscribed': {
    direction: 'server-to-client',
    summary: 'Acknowledges `cos:subscribe`; the socket now receives CoS events.',
    payloadSchema: { type: 'null' },
  },
  'cos:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Leave the CoS room.',
    payloadSchema: { type: 'null' },
  },
  'cos:unsubscribed': {
    direction: 'server-to-client',
    summary: 'Acknowledges `cos:unsubscribe`; the socket no longer receives CoS events.',
    payloadSchema: { type: 'null' },
  },
  'cos:status': {
    direction: 'server-to-client',
    summary: 'The CoS daemon started or stopped.',
    payloadSchema: { type: 'object', required: ['running'], additionalProperties: false, properties: { running: { type: 'boolean' } } },
  },
  'cos:status:paused': {
    direction: 'server-to-client',
    summary: 'The CoS daemon was paused, with when and why.',
    payloadSchema: {
      type: 'object', required: ['paused'],
      properties: { paused: { type: 'boolean', enum: [true] }, pausedAt: { type: 'string' }, reason: { type: ['string', 'null'] } },
    },
  },
  'cos:status:resumed': {
    direction: 'server-to-client',
    summary: 'The CoS daemon resumed from a pause.',
    payloadSchema: { type: 'object', required: ['paused'], properties: { paused: { type: 'boolean', enum: [false] } } },
  },
  'cos:config:changed': {
    direction: 'server-to-client',
    summary: 'The persisted CoS configuration changed; carries the full config record.',
    payloadSchema: { type: 'object' },
  },
  'cos:log': {
    direction: 'server-to-client',
    summary: 'One CoS log entry for the live activity log; extra context fields ride along.',
    payloadSchema: {
      type: 'object', required: ['timestamp', 'level', 'message'],
      properties: { timestamp: { type: 'string' }, level: { type: 'string' }, message: { type: 'string' } },
    },
  },
  'cos:tasks:changed': {
    direction: 'server-to-client',
    summary: 'A task was added, updated, approved, deleted, reordered or merged from a peer. Subscribers in `invalidate` mode get a compact frame (`invalidated: true`, plus a `completedChanged` hint or a preflight activity patch) instead of the task record.',
    payloadSchema: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        action: { type: 'string' },
        task: { type: 'object' },
        taskId: { type: 'string' },
        previousStatus: { type: 'string' },
        activityOnly: { type: 'string', enum: ['preflight'] },
        invalidated: { type: 'boolean', enum: [true] },
        completedChanged: { type: 'boolean', enum: [true] },
        suppressDequeue: { type: 'boolean' },
        suppressCompletionWake: { type: 'boolean' },
      },
    },
  },
  'cos:maintenance:updated': {
    direction: 'server-to-client',
    summary: 'A maintenance run was created or changed; `historyOnly` marks a change that only touches the run history.',
    payloadSchema: {
      type: 'object', required: ['id'],
      properties: { id: { type: 'string' }, status: { type: 'string' }, updatedAt: { type: 'string' }, historyOnly: { type: 'boolean', enum: [true] } },
    },
  },
  'cos:agent:spawned': {
    direction: 'server-to-client',
    summary: 'An agent was registered; carries the bounded list projection of its record (no transcript).',
    payloadSchema: agentRowSchema,
  },
  'cos:agent:updated': {
    direction: 'server-to-client',
    summary: 'An agent record changed. Usually the list projection; a delivery-activity change carries only `id` and `deliveryActivity`.',
    payloadSchema: agentRowSchema,
  },
  'cos:agent:completed': {
    direction: 'server-to-client',
    summary: 'An agent finished; carries the bounded list projection of its final record.',
    payloadSchema: agentRowSchema,
  },
  'cos:agent:output': {
    direction: 'server-to-client',
    summary: 'One output line appended to a running agent; reconcile from the agent record when a line is missed.',
    payloadSchema: { type: 'object', required: ['agentId', 'line'], properties: { agentId: { type: 'string' }, line: { type: 'string' } } },
  },
  'cos:memory:created': {
    direction: 'server-to-client',
    summary: 'A memory was stored; identity, type and a short summary only.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, type: { type: 'string' }, summary: { type: 'string' } } },
  },
  'cos:memory:updated': {
    direction: 'server-to-client',
    summary: 'A memory changed, or was approved or rejected; reread the record by `id`.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, updates: { type: 'object' } } },
  },
  'cos:memory:deleted': {
    direction: 'server-to-client',
    summary: 'A memory was archived (`hard: false`) or permanently purged (`hard: true`).',
    payloadSchema: { type: 'object', required: ['id', 'hard'], properties: { id: { type: 'string' }, hard: { type: 'boolean' } } },
  },
  'cos:memory:extracted': {
    direction: 'server-to-client',
    summary: 'Memory extraction for a finished agent completed; counts only.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'count'],
      properties: {
        agentId: { type: 'string' }, taskId: { type: ['string', 'null'] },
        count: { type: 'integer' }, pendingApproval: { type: 'integer' }, skippedDuplicates: { type: 'integer' },
      },
    },
  },
  'cos:memory:approval-needed': {
    direction: 'server-to-client',
    summary: 'Extracted memories below the auto-approve confidence wait for review; content is clipped to 500 characters.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'memories'],
      properties: {
        agentId: { type: 'string' }, taskId: { type: ['string', 'null'] },
        memories: {
          type: 'array',
          items: {
            type: 'object', required: ['id'],
            properties: { id: { type: 'string' }, type: { type: 'string' }, content: { type: 'string' }, confidence: { type: 'number' } },
          },
        },
      },
    },
  },
  'cos:health:check': {
    direction: 'server-to-client',
    summary: 'A health check finished with its metrics and the issues it found.',
    payloadSchema: {
      type: 'object', required: ['metrics', 'issues'],
      properties: { metrics: { type: 'object' }, issues: { type: 'array', items: { type: 'object' } } },
    },
  },
  'cos:feature-agent:status': {
    direction: 'server-to-client',
    summary: 'A feature agent was created, updated, activated, paused, stopped or deleted.',
    payloadSchema: {
      type: 'object', required: ['id', 'status'],
      properties: { id: { type: 'string' }, status: { type: 'string' }, name: { type: 'string' } },
    },
  },
  'cos:feature-agent:run-complete': {
    direction: 'server-to-client',
    summary: 'A feature agent run was recorded in its history.',
    payloadSchema: {
      type: 'object', required: ['id', 'runId'],
      properties: { id: { type: 'string' }, runId: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' } },
    },
  },
  'cos:schedule:on-demand-handled': {
    direction: 'server-to-client',
    summary: 'An explicit on-demand Run finished work PortOS did itself (no agent task was needed).',
    payloadSchema: {
      type: 'object', required: ['requestId', 'taskType', 'dispatched'],
      properties: {
        requestId: { type: 'string' }, taskType: { type: 'string' }, dispatched: { type: 'boolean' },
        summary: { type: ['string', 'null'] }, reason: { type: ['string', 'null'] },
      },
    },
  },
  'cos:schedule:on-demand-empty': {
    direction: 'server-to-client',
    summary: 'An explicit on-demand Run produced no agent task; says why (parked, transient, nothing to do) and when it will be rechecked.',
    payloadSchema: {
      type: 'object', required: ['requestId', 'taskType'],
      properties: {
        requestId: { type: 'string' }, taskType: { type: 'string' },
        appId: { type: ['string', 'null'] }, appName: { type: ['string', 'null'] },
        outcome: { type: 'string' }, reason: { type: ['string', 'null'] }, forge: {}, note: { type: 'string' },
        parkReason: { type: ['string', 'null'] }, parkedUntil: { type: ['string', 'null'] },
        nextAutoRecheckAt: { type: ['string', 'null'] }, actionableCount: { type: ['integer', 'null'] },
        counts: { type: ['object', 'null'] }, skipCauses: { type: ['object', 'null'] },
      },
    },
  },
  'cos:mind:event': {
    direction: 'server-to-client',
    summary: 'One persistent-mind trajectory event, as the machine-local run-event envelope with redacted data.',
    payloadSchema: {
      type: 'object', required: ['schemaVersion', 'eventId', 'kind', 'at', 'data'],
      properties: {
        schemaVersion: { type: 'integer' }, eventId: { type: 'string' }, kind: { type: 'string' },
        runId: { type: ['string', 'null'] }, agentId: { type: ['string', 'null'] }, taskId: { type: ['string', 'null'] },
        mindId: { type: 'string' }, turnId: { type: ['string', 'null'] }, sequence: { type: 'integer', minimum: 0 },
        at: { type: 'string' }, data: { type: 'object' },
      },
    },
  },
  'cos:mind:status': {
    direction: 'server-to-client',
    summary: 'The persistent mind\'s public lifecycle state; queued message bodies and wake payloads never leave the server.',
    payloadSchema: {
      type: 'object', required: ['enabled', 'started', 'status'],
      properties: {
        enabled: { type: 'boolean' }, started: { type: 'boolean' }, status: { type: 'string' },
        pauseReason: { type: ['string', 'null'] }, usageLimited: { type: 'boolean' }, contextBudgetBlocked: { type: 'boolean' },
        localRuntimeWait: { type: ['object', 'null'] },
        queuedMessageCount: { type: 'integer' }, queuedTemporaryMessageCount: { type: 'integer' },
        activeTurnId: { type: ['string', 'null'] }, activeRoute: { type: ['object', 'null'] }, activeThinkingSession: { type: ['object', 'null'] },
        lastCompletedTurnId: { type: ['string', 'null'] }, lastCompletedAt: { type: ['string', 'null'] },
        nextEligibleWakeAt: { type: ['string', 'null'] }, nextWakeAt: { type: ['string', 'null'] },
        failureCount: { type: 'integer' }, lastError: { type: ['string', 'null'] },
      },
    },
  },
  'error:recover': input(errorRecoverSchema, 'Request a bounded recovery task for a reported error.'),
};
