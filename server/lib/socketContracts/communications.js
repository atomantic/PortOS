/** Messages, social feeds, and GitHub notification Socket.IO contracts. */

export const COMMUNICATIONS_SOCKET_CONTRACTS = {
  'x:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the X account list and resources for the affected account, or all accounts if omitted.',
    payloadSchema: {
      type: 'object', additionalProperties: false,
      properties: { accountId: { type: 'string' } },
    },
  },
  'x:saved:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the saved X posts panel for the affected account, or all accounts if omitted.',
    payloadSchema: {
      type: 'object', additionalProperties: false,
      properties: { accountId: { type: 'string' } },
    },
  },
  'stacker-news:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the Stacker News account list and resources for the affected account, or all accounts if omitted.',
    payloadSchema: {
      type: 'object', additionalProperties: false,
      properties: { accountId: { type: 'string' } },
    },
  },
  'messages:sync:completed': {
    direction: 'server-to-client',
    summary: 'Account cache persisted after sync; visible inbox consumers reconcile a bounded summary page. No message bodies.',
    payloadSchema: {
      type: 'object', required: ['accountId', 'newMessages', 'pruned', 'status'], additionalProperties: false,
      properties: {
        accountId: { type: 'string' }, newMessages: { type: 'integer', minimum: 0 },
        pruned: { type: 'integer', minimum: 0 }, status: { type: 'string' }, reason: { type: 'string' },
        livePath: { type: 'string', description: 'Live view of the tab where the user can sign in.' },
      },
    },
  },
  'messages:bridge:status': {
    direction: 'server-to-client',
    summary: 'A chat bridge account changed connection state (pairing, installing, connecting, connected, error, disconnected, unpaired). No session material.',
    payloadSchema: {
      type: 'object', required: ['accountId', 'status'], additionalProperties: false,
      properties: {
        accountId: { type: 'string' },
        status: { type: 'string', enum: ['pairing', 'installing', 'connecting', 'connected', 'error', 'disconnected', 'unpaired'] },
        error: { type: 'string' },
      },
    },
  },
  'github:notifications:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the GitHub notifications inbox, thread drawer and Automations tab after a sync, triage or action changed stored rows.',
    payloadSchema: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'], additionalProperties: false },
  },
};
