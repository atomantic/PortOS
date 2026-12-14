/** Chief of Staff and delegated agent Socket.IO contracts. */

import { input } from './shared.js';
import { errorRecoverSchema } from '../socketValidation.js';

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
  'error:recover': input(errorRecoverSchema, 'Request a bounded recovery task for a reported error.'),
};
