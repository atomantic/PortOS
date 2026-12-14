/** Eidoverse projection, travel, and world evaluation Socket.IO contracts. */

export const EIDOVERSE_SOCKET_CONTRACTS = {
  'eidoverse:projection': {
    direction: 'server-to-client',
    summary: 'Payload-free invalidation after persisted Eidoverse world changes; clients read projection progress through the authenticated API.',
    payloadSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'eidoverse:controllers': {
    direction: 'server-to-client',
    summary: 'Payload-free invalidation after persisted Eidoverse controller changes.',
    payloadSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'jev:status': {
    direction: 'server-to-client',
    summary: 'JEV install or sidecar lifecycle changed; reread status without loading a model.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:stats': {
    direction: 'server-to-client',
    summary: 'JEV decision counters persisted; reread aggregate statistics.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:heads': {
    direction: 'server-to-client',
    summary: 'JEV head artifacts or training state changed; reread head metadata.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:examples': {
    direction: 'server-to-client',
    summary: 'Collected decision examples were written or deleted; reread the per-decision counts. No premise or label.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:policy': {
    direction: 'server-to-client',
    summary: 'Invalidate Jev integration policy after settings persistence or restore invalidation; no settings content.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'guard-candidate:status': {
    direction: 'server-to-client',
    summary: 'The shadow guard candidate was installed, removed, loaded or unloaded; reread its status without loading the model.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'guard-candidate:agreement': {
    direction: 'server-to-client',
    summary: 'A shadow agreement counter was persisted; reread the aggregate counts. No content, source or verdict.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'laya:status': {
    direction: 'server-to-client',
    summary: 'Invalidate Laya runtime status after install progress, completion, failure or scoring transitions; no scoring content.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'eidoverse-travel:subscribe': {
    direction: 'client-to-server',
    summary: 'Watch guest destinations while an operator travel panel is visible.',
    payloadSchema: { type: 'null' },
  },
  'eidoverse-travel:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Stop watching guest destinations; the last subscriber stops external probes.',
    payloadSchema: { type: 'null' },
  },
  'eidoverse-travel:destinations': {
    direction: 'server-to-client',
    summary: 'Changed guest destination snapshot for subscribed operator panels only.',
    payloadSchema: {
      type: 'object', required: ['destinations'], additionalProperties: false,
      properties: {
        destinations: {
          type: 'array',
          items: {
            type: 'object', required: ['peerId', 'label'], additionalProperties: false,
            properties: { peerId: { type: 'string' }, label: { type: 'string' } },
          },
        },
      },
    },
  },
};
