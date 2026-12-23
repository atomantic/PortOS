/** Brain record, watch, link, and memory model Socket.IO contracts. */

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
  'brain:links:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one link including clone progress and scan-report completion.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
};
