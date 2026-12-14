/** Federation, sharing, and peer connectivity Socket.IO contracts. */

import { SOCKET_EVENT_ROOMS } from './rooms.js';

const syncProgressPhase = (phase, fields = {}) => ({
  type: 'object',
  required: ['phase', 'peerId', ...Object.keys(fields)],
  properties: { phase: { const: phase }, peerId: { type: 'string' }, ...fields },
});

export const SYNC_SOCKET_CONTRACTS = {
  'sync:progress': Object.freeze({
    direction: 'server-to-client',
    summary: 'Peer sync lifecycle in the operator-only instances room. Completion reports persisted cursor metadata, or a null cursor if persistence failed.',
    payloadSchema: {
      oneOf: [
        syncProgressPhase('start'),
        syncProgressPhase('applied', { category: { type: 'string' }, applied: { type: 'integer' } }),
        syncProgressPhase('complete', {
          totalApplied: { type: 'integer' },
          error: { type: ['string', 'null'] },
          cursor: {
            type: ['object', 'null'],
            required: ['lastSyncAt', 'lastSyncError', 'lastSyncSucceeded'],
            additionalProperties: false,
            properties: {
              lastSyncAt: { type: ['string', 'null'], format: 'date-time' },
              lastSyncError: { type: ['string', 'null'] },
              lastSyncSucceeded: { type: 'boolean' },
              brainSeq: { type: 'integer' },
              brainChecksum: { type: 'string' },
              brainChecksumTypes: { type: 'string' },
              memorySeq: { type: 'string' },
              memoryIncludesDeletions: { type: 'boolean' },
              catalogSeqs: { type: 'object', additionalProperties: { type: 'string' } },
              checksums: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
            },
          },
        }),
      ],
    },
  }),
  'sharing:watcher:changed': {
    direction: 'server-to-client',
    summary: 'Watch health for a registered share bucket, including the next retry when scheduled.',
    payloadSchema: {
      type: 'object',
      required: ['bucketId', 'watch'],
      additionalProperties: false,
      properties: {
        bucketId: { type: 'string' },
        watch: {
          type: 'object',
          required: ['status', 'code', 'failedAt', 'nextRetryAt'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['attached', 'failed', 'detached'] },
            code: { type: ['string', 'null'] },
            failedAt: { type: ['string', 'null'], format: 'date-time' },
            nextRetryAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
      },
    },
  },
  'peer-execution:changed': Object.freeze({ direction: 'server-to-client', summary: 'Invalidate authenticated peer execution setup and status; no credentials or operation data.', payloadSchema: { type: 'null' } }),
  'fleet-host:subscribe': {
    direction: 'client-to-server', summary: 'Observe local fleet host readiness while this operator socket is subscribed.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:unsubscribe': {
    direction: 'client-to-server', summary: 'Release this operator socket; stop external probes after the last subscriber leaves.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:changed': {
    room: SOCKET_EVENT_ROOMS['fleet-host:changed'],
    direction: 'server-to-client', summary: 'Local host readiness or setup changed; no credentials or records.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:usage:changed': {
    room: SOCKET_EVENT_ROOMS['fleet-host:usage:changed'],
    direction: 'server-to-client', summary: 'Local queue or usage ledger changed; read the authenticated usage report.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'tailcat:serve:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate machine-local Tailcat serve status after persistence or process lifecycle changes; no address or diagnostics.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
};
