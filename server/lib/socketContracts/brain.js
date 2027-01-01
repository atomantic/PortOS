/** Brain record, watch, link, and memory model Socket.IO contracts. */

import { RESEARCH_STATUSES } from '../brain/researchSpec.js';

export const BRAIN_SOCKET_CONTRACTS = {
  'memory:models:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate memory embedding and classifier availability after settings change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'brain:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Brain views after a persisted record or settings change.',
    payloadSchema: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        id: { type: 'string' },
      },
      required: ['type'],
      additionalProperties: false,
    },
  },
  'brain:watches:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one saved-source watch after a configuration or status change.',
    payloadSchema: { type: 'object', properties: { sourceType: { enum: ['link', 'feed'] }, sourceId: { type: 'string' } }, required: ['sourceType', 'sourceId'], additionalProperties: false },
  },
  'brain:research:changed': {
    direction: 'server-to-client',
    summary: 'A web research run started, got its run record, finished, had its sources checked, or its report was deleted; refetch the list, or the open report when `id` names it.',
    payloadSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: [...RESEARCH_STATUSES, 'deleted'] },
        seriesId: { type: 'string', description: 'The report this is a version of, for a page open on another version.' },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  },
  'brain:links:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one link including clone progress and scan-report completion.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
};
