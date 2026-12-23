/** Personal workspaces, onboarding, and data status Socket.IO contracts. */

export const PERSONAL_SOCKET_CONTRACTS = {
  'tribe:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Tribe people, touchpoints and care queue after a write; personId is present when one person changed.',
    payloadSchema: { type: 'object', properties: { personId: { type: 'string' } }, additionalProperties: false },
  },
  'timeline:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Timeline day views and search after activity events were recorded, deleted or erased.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'goals:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate goals after a local write or peer merge.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'backup:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate backup status and snapshots after lifecycle or configuration changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'data:overview:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the Data Manager overview after a background storage measurement completes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'games:changed': {
    direction: 'server-to-client',
    summary: 'A Game record was created, updated (including bindings and compile results) or deleted; Games pages re-read the list and the open game.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, change: { type: 'string', enum: ['created', 'updated', 'deleted'] } },
      required: ['id', 'change'],
      additionalProperties: false,
    },
  },
  'digital-twin:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Digital Twin status/settings after persistence or completed peer sync; contains no personal data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'production-rules:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate house rules after a rule, a project switch or a dismissal changed, here or by peer sync.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'production-rules:reasons': {
    direction: 'server-to-client',
    summary: 'A rejected or bad take got a reason, so the suggested house rules may have changed.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'meatspace:death-clock:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate death-clock projection after local or federated inputs change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'meatspace:changed': {
    direction: 'server-to-client',
    summary: 'Overview resource invalidation after persisted local or mirrored health changes.',
    payloadSchema: { type: 'object', required: ['resources'], additionalProperties: false,
      properties: { resources: { type: 'array', items: { type: 'string', enum: ['overview', 'alcohol', 'nicotine', 'body', 'healthBody', 'blood', 'epigenetic', 'eyes', 'calendar', 'bloodPressure', 'workouts'] } } } },
  },
  'onboarding:changed': {
    direction: 'server-to-client',
    summary: 'Refresh machine-local recipe choices after an operator decision.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' }, decision: { type: 'string' } }, required: ['id', 'decision'], additionalProperties: false },
  },
  'genome:clinvar-progress': {
    direction: 'server-to-client', summary: 'ClinVar download and indexing progress for an optional client request ID.',
    payloadSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, requestId: { type: 'string', format: 'uuid' } } },
  },
};
