/** Creative catalog and ingredient Socket.IO contracts. */

export const CATALOG_SOCKET_CONTRACTS = {
  'catalog:idea-review-changed': {
    direction: 'server-to-client', summary: 'A Creative Catalog idea assessment was queued or finished; refetch the authenticated review.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'reference-sheet:changed': {
    direction: 'server-to-client',
    summary: 'Correlated sheet publication outcome after the image copy and character pointer write finish.',
    payloadSchema: {
      type: 'object', required: ['universeId', 'entryId', 'jobId', 'variant', 'status'],
      properties: {
        universeId: { type: 'string' }, entryId: { type: 'string' },
        jobId: { type: 'string' }, variant: { type: 'string' },
        status: { type: 'string', enum: ['ready', 'failed', 'superseded'] },
      },
      additionalProperties: false,
    },
  },
  'catalog:identity-changed': {
    direction: 'server-to-client',
    summary: 'Invalidate matching catalog identity receipt and detail views after a durable local change.',
    payloadSchema: { type: 'object', properties: { operationId: { type: 'string' }, sourceId: { type: 'string' }, survivorId: { type: 'string' } },
      required: ['operationId', 'sourceId', 'survivorId'], additionalProperties: false },
  },
  'catalog:photoreal': {
    direction: 'server-to-client',
    summary: 'An Environments photoreal (Blender) render for a place started or settled; carries the job state.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' }, job: { type: 'object' } }, required: ['ingredientId', 'job'], additionalProperties: false },
  },
  'catalog:previz-jobs': {
    direction: 'server-to-client',
    summary: 'Previz work (greybox drafts, AI previz proposals) started or settled; carries every running and recently finished job.',
    payloadSchema: { type: 'object', properties: { jobs: { type: 'array', items: { type: 'object' } } }, required: ['jobs'], additionalProperties: false },
  },
  'catalog:photoreal-scene': {
    direction: 'server-to-client',
    summary: 'A photoreal scene build started or settled; refresh the matching place status.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'catalog:primitive-changed': {
    direction: 'server-to-client',
    summary: 'Refresh creative primitive ownership, membership and usage views after a durable change.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'catalog:local-depth': {
    direction: 'server-to-client',
    summary: 'Local Depth Anything estimation for a catalog record’s image started, completed, or failed.',
    payloadSchema: {
      type: 'object',
      required: ['ingredientId', 'mediaKey', 'status', 'serverEpoch', 'runId', 'revision'],
      properties: {
        serverEpoch: { type: 'string' },
        runId: { type: 'string' },
        revision: { type: 'number' },
        ingredientId: { type: 'string' },
        mediaKey: { type: 'string' },
        status: { type: 'string', enum: ['running', 'completed', 'failed'] },
        startedAt: { type: 'number' },
        filename: { type: 'string' },
        check: {
          type: ['object', 'null'],
          properties: {
            ok: { type: 'boolean' },
            reasons: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        error: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  'catalog:assets-changed': {
    direction: 'server-to-client',
    summary: 'A catalog record’s media or references changed after the owning write committed.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'catalog:refs-changed': {
    direction: 'server-to-client',
    summary: 'An ingredient was linked to or unlinked from a host record (refKind, refId); refetch that record’s cast.',
    payloadSchema: {
      type: 'object', required: ['refKind', 'refId'],
      properties: { refKind: { type: 'string' }, refId: { type: 'string' } }, additionalProperties: false,
    },
  },
  'catalog:metahuman-build-changed': {
    direction: 'server-to-client',
    summary: 'A Cast MetaHuman build reservation was acquired or released; refresh the matching Cast active build status.',
    payloadSchema: {
      type: 'object',
      required: ['ingredientId', 'runId', 'phase'],
      properties: {
        ingredientId: { type: 'string' },
        runId: { type: 'string' },
        phase: { type: 'string', enum: ['staging', 'queued', 'released'] },
      },
      additionalProperties: false,
    },
  },
};
