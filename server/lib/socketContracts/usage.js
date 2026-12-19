/** Provider model scanning and usage accounting Socket.IO contracts. */

export const USAGE_SOCKET_CONTRACTS = {
  'usage-backfill:updated': {
    direction: 'server-to-client',
    summary: 'Invalidate historical usage backfill status after progress or a durable terminal transition.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'modelScan:updated': {
    direction: 'server-to-client',
    summary: 'A security scan of a Hugging Face model finished; the payload is the stored scan record.',
    payloadSchema: { type: 'object', required: ['key', 'scan'], properties: { key: { type: 'string' }, scan: { type: 'object' } } },
  },
  'provider-quota:updated': {
    direction: 'server-to-client',
    summary: 'Invalidate quota cards after a background scrape settles, including failures; no account or quota data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'quota-burn:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the Quota Burn page after a run-log row or a run-once completion changed; no run data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'usage:fleet-billing-updated': {
    direction: 'server-to-client',
    summary: 'Invalidate subscription quota selection after the fleet billing setting changes; no billing or quota data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'usage:native-history-updated': {
    direction: 'server-to-client',
    summary: 'Invalidate the usage report after a provider app usage history refresh changed it; no usage data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
};
