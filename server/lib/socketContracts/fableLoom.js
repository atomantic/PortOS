/** FableLoom run, export, and video job Socket.IO contracts. */

const loomRunSnapshot = (production) => Object.freeze({
  direction: 'server-to-client',
  summary: 'Revisioned public FableLoom run snapshot after an authoritative transition; no runtime handles.',
  payloadSchema: {
    type: 'object',
    required: ['id', 'loomId', 'status', 'revision', 'createdAt', 'updatedAt', ...(production ? ['episodeId', 'attempt', 'assets', 'summary'] : [])],
    properties: {
      id: { type: 'string' },
      loomId: { type: 'string' },
      ...(production ? { episodeId: { type: 'string' }, attempt: { type: 'integer' }, assets: { type: 'array', items: { type: 'object' } }, summary: { type: 'object' } } : {}),
      status: { type: 'string', enum: production ? ['in_progress', 'completed', 'failed', 'canceled'] : ['running', 'canceling', 'completed', 'paused', 'failed', 'canceled'] },
      revision: { type: 'integer' },
      createdAt: { type: 'string' },
      updatedAt: { type: 'string' },
    },
  },
});

export const FABLE_LOOM_SOCKET_CONTRACTS = {
  'fableloom:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A loom was created, changed, deleted or synced after persistence; refetch the loom list.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'fableloom:export:job': Object.freeze({
    direction: 'server-to-client',
    summary: 'Persisted export job snapshot scoped to its loom and job identifier.',
    payloadSchema: { type: 'object', required: ['loomId', 'jobId', 'status', 'revision', 'progress', 'findings'],
      properties: { loomId: { type: 'string' }, jobId: { type: 'string' }, status: { type: 'string' },
        revision: { type: 'integer' }, progress: { type: 'object' }, findings: { type: 'array', items: { type: 'object' } } } },
  }),
  'fableloom:editorial:run': loomRunSnapshot(false),
  'fableloom:production:run': loomRunSnapshot(true),
  'fableloom:shots:run': loomRunSnapshot(false),
  'fableloom:fal-video:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Public browser video job snapshot on queue, progress and terminal transitions; completion follows durable gallery and scene attachment.',
    payloadSchema: {
      type: 'object',
      required: ['id', 'source', 'loomId', 'episodeId', 'nodeId', 'status', 'statusMsg', 'progress',
        'createdAt', 'startedAt', 'completedAt', 'error', 'videoHistoryId', 'filename'],
      properties: {
        id: { type: 'string' },
        source: { type: 'string', enum: ['fal-browser'] },
        loomId: { type: 'string' },
        episodeId: { type: 'string' },
        nodeId: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed', 'canceled'] },
        statusMsg: { type: 'string' },
        progress: { type: 'number', minimum: 0, maximum: 1 },
        createdAt: { type: 'string' },
        startedAt: { type: ['string', 'null'] },
        completedAt: { type: ['string', 'null'] },
        error: { type: ['string', 'null'] },
        videoHistoryId: { type: ['string', 'null'] },
        filename: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  }),
};
